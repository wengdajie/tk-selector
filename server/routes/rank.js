'use strict';
/**
 * TikTok 视频榜单（Kalodata）：
 *   GET  /api/rank/videos              读取缓存（?region=US，缺缓存时后台预热）
 *   GET  /api/settings/kalodata        读取配置（Key 打码）
 *   PUT  /api/settings/kalodata        保存配置
 *   POST /api/settings/kalodata/test   测试连接
 *   POST /api/rank/categories/resolve  自动识别类目 ID
 */
const express = require('express');
const settings = require('../lib/settings');
const kalodata = require('../lib/kalodata');
const tiktokdl = require('../lib/tiktokdl');
const { ingest } = require('../lib/store');
const { ymd } = require('../lib/util');
const { requireUser, requireAdmin } = require('../middleware');

const r = express.Router();

const mask = key => {
  const k = String(key || '');
  if (!k) return '';
  if (k.length <= 8) return '••••';
  return `${k.slice(0, 3)}••••${k.slice(-4)}`;
};

const downloadState = cfg => {
  const ytdlp = !!tiktokdl.ytdlpBin();
  const kalodata = !!cfg.apiKey;
  return {
    kalodata,                       // 默认通道：Kalodata 视频 CDN，境内可直连
    resolver: !!cfg.resolverUrl,
    ytdlp,
    proxy: !!cfg.downloadProxy,
    ready: kalodata || !!cfg.resolverUrl || ytdlp,
  };
};

const keyOf = cfg => {
  const { apiKey, resolverKey, ...rest } = cfg;
  return {
    ...rest,
    apiKey: undefined,
    apiKeyMasked: mask(apiKey),
    resolverKey: undefined,
    resolverKeyMasked: mask(resolverKey),
    hasResolverKey: !!resolverKey,
    download: downloadState(cfg),
    canEdit: false,
    sources: Object.fromEntries(
      Object.entries(settings.kalodataOverlay()).map(([k, v]) => [k, v === null ? 'env' : 'db'])
    ),
  };
};

/** 站点参数：?region=US / body.region；非法值回退默认站点 */
const regionOf = req => {
  const raw = String(req.query?.region || req.body?.region || '').toUpperCase();
  return kalodata.REGIONS.includes(raw) ? raw : '';
};

/** 榜单快照附上下载通道状态：前端据此决定用服务端代理播放还是 TikTok 官方播放器 */
const snapshotWithDownload = region => ({
  ...kalodata.getSnapshot(region),
  download: downloadState(settings.getKalodata()),
});

/** 榜单读取：只读缓存；该站点没缓存时后台预热一次（没有手动刷新入口，避免刷额度） */
r.get('/rank/videos', requireUser, async (req, res) => {
  const region = regionOf(req);
  const snap = snapshotWithDownload(region);
  // 没有缓存，或已超过设置的刷新间隔：后台按站点预热（页面上没有手动刷新入口）
  if (snap.configured && !snap.refreshing && (!snap.ready || snap.stale)) {
    kalodata.refreshAll({ reason: 'region-view', region: snap.region })
      .catch(e => console.warn('[kalodata] 站点预热失败:', e.message));
  }
  res.json(snap);
});

/* ---------------- 设置 ---------------- */
r.get('/settings/kalodata', requireUser, (req, res) => {
  const cfg = settings.getKalodata();
  const snap = kalodata.getSnapshot();
  res.json({
    ...keyOf(cfg),
    canEdit: req.user.role === 'admin',
    regions: kalodata.REGIONS,
    currencies: kalodata.CURRENCIES,
    lastRunAt: snap.lastRunAt,
    lastError: snap.lastError,
    categoriesState: snap.categories.map(c => ({ name: c.name, id: c.id, count: c.items.length, fetchedAt: c.fetchedAt, error: c.error })),
  });
});

const CAT_NAME_MAX = 20;

function normalizeCategories(raw) {
  if (!Array.isArray(raw)) return null;
  const out = [];
  for (const item of raw.slice(0, 8)) {
    const name = String(item?.name || '').trim().slice(0, CAT_NAME_MAX);
    const id = String(item?.id || '').replace(/\D/g, '').slice(0, 24);
    if (!name) continue;
    out.push({ name, id });
  }
  return out;
}

r.put('/settings/kalodata', requireUser, requireAdmin, (req, res) => {
  const body = req.body || {};
  const errors = [];
  const toSave = {};

  if ('kalodata_api_key' in body) {
    const v = String(body.kalodata_api_key ?? '').trim();
    if (v && (v.length > 200 || /\s/.test(v))) errors.push('API Key：不能含空格，且长度不超过 200');
    else toSave.kalodata_api_key = v;   // '' = 明确清除，不回退环境变量
  }
  if ('kalodata_region' in body) {
    const v = String(body.kalodata_region || '').toUpperCase();
    if (!kalodata.REGIONS.includes(v)) errors.push('市场：不支持的 country code');
    else toSave.kalodata_region = v;
  }
  if ('kalodata_currency' in body) {
    const v = String(body.kalodata_currency || '').toUpperCase();
    if (!kalodata.CURRENCIES.includes(v)) errors.push('币种：不支持');
    else toSave.kalodata_currency = v;
  }
  if ('kalodata_language' in body) {
    const v = String(body.kalodata_language || '').trim();
    if (!/^[a-z]{2}-[A-Z]{2}$/.test(v)) errors.push('语言：格式如 zh-CN / en-US');
    else toSave.kalodata_language = v;
  }
  if ('kalodata_days' in body) {
    const v = Number(body.kalodata_days);
    if (!Number.isInteger(v) || v < 1 || v > 30) errors.push('统计天数：1 - 30 的整数');
    else toSave.kalodata_days = String(v);
  }
  if ('kalodata_refresh_minutes' in body) {
    const v = Number(body.kalodata_refresh_minutes);
    if (!Number.isFinite(v) || v < 15 || v > 1440) errors.push('刷新间隔：15 - 1440 分钟');
    else toSave.kalodata_refresh_minutes = String(Math.round(v));
  }
  if ('kalodata_categories' in body) {
    const cats = normalizeCategories(body.kalodata_categories);
    if (!cats) errors.push('类目：格式不正确');
    else if (!cats.length) errors.push('类目：至少保留一个');
    else toSave.kalodata_categories = JSON.stringify(cats);
  }
  if ('kalodata_resolver_url' in body) {
    const v = String(body.kalodata_resolver_url ?? '').trim();
    if (v && (!/^https?:\/\/.+/.test(v) || v.length > 300)) errors.push('解析接口：要以 http(s):// 开头，且不超过 300 字符');
    else toSave.kalodata_resolver_url = v;
  }
  if ('kalodata_resolver_key' in body) {
    const v = String(body.kalodata_resolver_key ?? '').trim();
    if (v.length > 200) errors.push('解析接口 Key：太长了');
    else toSave.kalodata_resolver_key = v;
  }
  if ('kalodata_download_proxy' in body) {
    const v = String(body.kalodata_download_proxy ?? '').trim();
    if (v && (!/^https?:\/\/.+/.test(v) || v.length > 200)) errors.push('下载代理：格式如 http://192.168.1.10:7890');
    else toSave.kalodata_download_proxy = v;
  }

  if (errors.length) return res.status(400).json({ error: errors.join('；') });
  if (!Object.keys(toSave).length) return res.status(400).json({ error: '没有要保存的项' });

  for (const [key, value] of Object.entries(toSave)) settings.set(key, value, req.user.id);
  console.log(`[settings] ${req.user.name} 更新 Kalodata 榜单配置: ${Object.keys(toSave).join(', ')}`);

  // 不在这里主动刷新（省积分）：标记缓存过期，下一次打开榜单或定时任务到达时按新配置预热
  const affectsRanking = Object.keys(toSave).some(k =>
    ['kalodata_api_key', 'kalodata_region', 'kalodata_currency', 'kalodata_language', 'kalodata_days', 'kalodata_categories'].includes(k));
  if (affectsRanking) kalodata.invalidateConfig();
  const cfg = settings.getKalodata();
  const snap = kalodata.getSnapshot();
  res.json({
    ok: true,
    saved: Object.keys(toSave),
    ...keyOf(cfg),
    canEdit: true,
    regions: kalodata.REGIONS,
    currencies: kalodata.CURRENCIES,
    lastRunAt: snap.lastRunAt,
    lastError: snap.lastError,
    categoriesState: snap.categories.map(c => ({ name: c.name, id: c.id, count: c.items.length, fetchedAt: c.fetchedAt, error: c.error })),
  });
});

r.post('/settings/kalodata/test', requireUser, requireAdmin, async (req, res) => {
  try {
    res.json(await kalodata.testConnection());
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message || '测试失败' });
  }
});

r.post('/rank/categories/resolve', requireUser, requireAdmin, async (req, res) => {
  try {
    res.json(await kalodata.resolveCategories());
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message || '识别失败' });
  }
});

/* ---------------- 视频详情 / 封面 / 在线播放 ---------------- */

/** 批量补详情（销量 / GPM / 单次成交 / 逐日趋势）；只在打开榜单时按需调用，6 小时缓存 */
r.post('/rank/details', requireUser, async (req, res) => {
  try {
    const items = await kalodata.getDetails(req.body?.ids, regionOf(req));
    res.json({ items });
  } catch (e) {
    res.status(e.status || 502).json({ error: e.message || '详情拉取失败' });
  }
});

/** 封面：解析接口返回 cover 时落盘缓存；没有解析接口则 404，前端用占位图 */
r.get('/rank/videos/:videoId/cover', requireUser, async (req, res) => {
  const region = regionOf(req);
  const v = kalodata.findCachedVideo(req.params.videoId, region);
  if (!v) return res.status(404).json({ error: '榜单里找不到这条视频' });
  try {
    const file = await tiktokdl.ensureCover(v, { region });
    res.setHeader('Cache-Control', 'private, max-age=86400');
    res.sendFile(file);
  } catch (e) {
    res.status(e.status || 404).json({ error: e.message || '没有封面' });
  }
});

/** 在线播放：服务端缓存成片后用 Range 流式返回，不依赖浏览器直连 TikTok */
r.get('/rank/videos/:videoId/play', requireUser, async (req, res) => {
  const region = regionOf(req);
  const v = kalodata.findCachedVideo(req.params.videoId, region);
  if (!v) return res.status(404).json({ error: '榜单里找不到这条视频' });
  try {
    const file = await tiktokdl.ensureCachedVideo(v, { region });
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.sendFile(file);
  } catch (e) {
    if (res.headersSent) return res.destroy();
    res.status(e.status || 502).json({ error: e.message || '播放失败' });
  }
});

/* ---------------- 视频下载 / 转存素材库 ---------------- */

/** 一键下载：服务端取流后以附件形式回给浏览器（GET 便于 <a download> 与令牌鉴权） */
r.get('/rank/videos/:videoId/download', requireUser, async (req, res) => {
  const region = regionOf(req);
  const v = kalodata.findCachedVideo(req.params.videoId, region);
  if (!v) return res.status(404).json({ error: '榜单里找不到这条视频' });
  let file = '';
  try {
    const out = await tiktokdl.downloadVideo(v, { region });
    file = out.file;
    res.setHeader('X-Download-Via', out.via);
    res.download(file, tiktokdl.fileNameOf(v), err => {
      tiktokdl.cleanup(file);
      if (err) console.warn('[rank] 下载中断:', err.message);
    });
  } catch (e) {
    if (file) tiktokdl.cleanup(file);
    if (res.headersSent) return res.destroy();
    res.status(e.status || 502).json({ error: e.message });
  }
});

/** 转存素材库：下载后直接入库（space=library，source=rank） */
r.post('/rank/videos/:videoId/save', requireUser, async (req, res) => {
  const region = regionOf(req);
  const v = kalodata.findCachedVideo(req.params.videoId, region);
  if (!v) return res.status(404).json({ error: '榜单里找不到这条视频' });
  let file = '';
  try {
    const out = await tiktokdl.downloadVideo(v, { region });
    file = out.file;
    const { video, duplicate } = await ingest({
      srcPath: file,
      origName: tiktokdl.fileNameOf(v),
      space: 'library',
      shootDate: ymd(),
      uploaderId: req.user.id,
      source: 'rank',
      removeSource: true,
      title: String(v.video_title || '').slice(0, 120) || null,
    });
    file = '';   // ingest 已把临时文件移走/删除
    res.json({ ok: true, duplicate, video });
  } catch (e) {
    if (file) tiktokdl.cleanup(file);
    res.status(e.status || 500).json({ error: e.message });
  }
});

module.exports = r;
