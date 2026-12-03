'use strict';
/**
 * Kalodata OpenAPI 客户端 + 榜单缓存 + 定时刷新
 *
 * 接口：POST https://www.kalodata.com/openapi/v1/tiktok/video/rank
 * 认证：请求头 secret-key: <API Key>
 * 限制：date_range 跨度 ≤ 30 天；速率 10 请求 / 10 秒
 *
 * 设计：
 *  - 一个类目一行缓存（rank_cache），首页只读缓存，不直连 Kalodata
 *  - 定时任务按「刷新间隔」串行拉取，失败保留上一次成功数据，只记录错误
 *  - 所有配置每次现读 settings，管理员改完立即生效
 */
const db = require('../db');
const config = require('../config');
const settings = require('./settings');

const REGIONS = [
  'US', 'GB', 'ID', 'TH', 'VN', 'MY', 'PH', 'SG', 'JP',
  'BR', 'MX', 'DE', 'ES', 'FR', 'IT', 'PL', 'NL', 'BE', 'CZ', 'AT', 'GR', 'PT', 'HU', 'IE',
];
const CURRENCIES = ['USD', 'CNY', 'GBP', 'IDR', 'THB', 'VND', 'MYR', 'JPY', 'PHP', 'SGD', 'MXN', 'EUR', 'BRL', 'PLN', 'CZK', 'HUF'];
/** 手机与数码：用来枚举手机配件下的子类目 */
const PHONE_PARENT_ID = '601739';

const state = { lastRunAt: null, lastError: null, lastOkAt: null, lastResult: null };
/** 按站点加锁：不同站点可以各自预热，互不阻塞 */
const runningRegions = new Set();
// 保存设置后置 true：下一次读榜单视为过期并预热（不立刻刷，省积分）
let configDirty = false;

/** 单页 100（API 上限）；每个类目最多 10 页 = 1000 条，避免无上限翻页把额度打光 */
const PAGE_SIZE = Math.min(100, Math.max(1, Number(process.env.KALODATA_PAGE_SIZE || 100)));
const MAX_PAGES = Math.min(20, Math.max(1, Number(process.env.KALODATA_MAX_PAGES || 10)));

const normRegion = r => {
  const up = String(r || '').toUpperCase();
  return REGIONS.includes(up) ? up : '';
};

const ymd = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** 过去 N 天（含今天）：15 天 = 今天往前推 14 天 ~ 今天 */
function dateRange(days) {
  const n = Math.min(30, Math.max(1, Math.floor(Number(days) || 15)));
  const end = new Date();
  const start = new Date(end.getTime() - (n - 1) * 86400000);
  return { from: ymd(start), to: ymd(end), text: `${ymd(start)}~${ymd(end)}` };
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

/** 统一 POST：把网络错误 / HTTP 错误 / success:false 都翻译成人能看懂的话 */
async function post(pathname, body, { timeoutMs = 20000, cfg } = {}) {
  const c = cfg || settings.getKalodata();
  if (!c.apiKey) {
    const e = new Error('未配置 Kalodata API Key（系统设置 → TikTok 榜单）');
    e.status = 400;
    throw e;
  }
  const url = config.kalodata.baseUrl + pathname;
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'secret-key': c.apiKey,
        'content-type': 'application/json;charset=UTF-8',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    const msg = e?.name === 'TimeoutError'
      ? `Kalodata 请求超时（${Math.round(timeoutMs / 1000)} 秒）`
      : `连不上 Kalodata：${e?.message || e}`;
    throw Object.assign(new Error(msg), { status: 502 });
  }

  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 下面统一报错 */ }
  if (!json) {
    throw Object.assign(new Error(`Kalodata 返回了非 JSON（HTTP ${res.status}）`), { status: 502 });
  }
  if (!res.ok) {
    // 401/403 多半是 Key 无效或没买对应接口
    const hint = res.status === 401 || res.status === 403 ? 'API Key 无效或没有该接口权限' : '';
    throw Object.assign(
      new Error(`Kalodata HTTP ${res.status}${hint ? '：' + hint : ''}${json.message ? '（' + json.message + '）' : ''}`),
      { status: 502, code: json.code },
    );
  }
  if (json.success !== true) {
    throw Object.assign(
      new Error(json.message || `Kalodata 返回失败（code=${json.code ?? 'unknown'}）`),
      { status: 502, code: json.code },
    );
  }
  return json;
}

/** 视频榜单：单个类目、单页，按成交金额降序 */
async function rankVideos({ categoryId, region, page = 1, pageSize = PAGE_SIZE, days, cfg } = {}) {
  const base = cfg || settings.getKalodata();
  const c = { ...base, region: normRegion(region) || base.region };
  const range = dateRange(days ?? c.days);
  const body = {
    region: c.region,
    language: c.language,
    currency: c.currency,
    date_range: range.text,
    sort_field: { field: 'revenue', type: 'DESC' },
    page_size: Math.min(100, Math.max(1, Number(pageSize) || PAGE_SIZE)),
    page_number: Math.max(1, Number(page) || 1),
  };
  if (categoryId) body.category_ids = [String(categoryId)];
  const json = await post('/openapi/v1/tiktok/video/rank', body, { cfg: c });
  return Array.isArray(json.data) ? json.data : [];
}

/* ---------------- 缓存 ---------------- */
const getCacheStmt = db.prepare('SELECT * FROM rank_cache WHERE cache_key = ?');
const putCacheStmt = db.prepare(`
  INSERT INTO rank_cache (cache_key, payload, fetched_at, error) VALUES (?,?,?,NULL)
  ON CONFLICT(cache_key) DO UPDATE SET payload=excluded.payload, fetched_at=excluded.fetched_at, error=NULL
`);
const markErrorStmt = db.prepare('UPDATE rank_cache SET error = ? WHERE cache_key = ?');
const insertEmptyStmt = db.prepare(`
  INSERT INTO rank_cache (cache_key, payload, fetched_at, error) VALUES (?, '{"items":[]}', ?, ?)
  ON CONFLICT(cache_key) DO NOTHING
`);

const cacheKey = (c, cat) => `video:${c.region}:${cat.id}:${c.days}:${c.currency}`;

function latestFetchedAt(region) {
  const row = region
    ? db.prepare('SELECT MAX(fetched_at) t FROM rank_cache WHERE cache_key LIKE ?').get(`video:${region}:%`)
    : db.prepare('SELECT MAX(fetched_at) t FROM rank_cache').get();
  return row?.t || 0;
}

/** 拉取指定站点的所有已配置类目：每类目翻页到上限 */
async function refreshAll({ reason = 'manual', region } = {}) {
  const cfg = settings.getKalodata();
  const reg = normRegion(region) || cfg.region;
  if (!cfg.apiKey) return { ok: false, skipped: true, region: reg, error: '未配置 Kalodata API Key' };
  const cats = cfg.categories.filter(c => c.id);
  if (!cats.length) return { ok: false, skipped: true, region: reg, error: '还没有配置类目 ID（可在设置里点「自动识别」）' };
  if (runningRegions.has(reg)) return { ok: false, skipped: true, region: reg, error: '该站点正在刷新中', running: true };

  runningRegions.add(reg);
  const c = { ...cfg, region: reg };
  const started = Date.now();
  const result = { ok: true, reason, region: reg, at: started, items: [], errors: [] };
  try {
    for (const cat of cats) {
      const key = cacheKey(c, cat);
      try {
        let all = [];
        let pages = 0;
        for (let page = 1; page <= MAX_PAGES; page++) {
          const items = await rankVideos({
            categoryId: cat.id, region: reg, page, pageSize: PAGE_SIZE, days: cfg.days, cfg: c,
          });
          pages = page;
          all = all.concat(items);
          if (items.length < PAGE_SIZE) break;   // 最后一页
          await sleep(150);
        }
        const seen = new Set();
        const uniq = all.filter(it => {
          const id = String(it.video_id || '');
          if (!id || seen.has(id)) return false;
          seen.add(id);
          return true;
        });
        putCacheStmt.run(key, JSON.stringify({ items: uniq, at: Date.now(), pages }), Date.now());
        result.items.push({ name: cat.name, id: cat.id, count: uniq.length, pages });
      } catch (e) {
        // 保留上一次成功数据，只把错误挂在这一行上
        insertEmptyStmt.run(key, Date.now(), e.message);
        markErrorStmt.run(e.message, key);
        result.errors.push(`${cat.name}: ${e.message}`);
        result.ok = false;
      }
      await sleep(250);
    }
    state.lastError = result.errors.length ? result.errors.join('；') : null;
    if (result.ok) state.lastOkAt = Date.now();
    state.lastRunAt = Date.now();
    state.lastResult = result;
    configDirty = false;   // 已按新配置尝试过一次，别让每次打开页面都重刷
    console.log(`[kalodata] ${reg} 刷新完成（${reason}）：${result.items.map(i => `${i.name} ${i.count} 条 / ${i.pages} 页`).join(' / ') || '无数据'}${state.lastError ? '；错误：' + state.lastError : ''}`);
    return result;
  } finally {
    runningRegions.delete(reg);
    if (!state.lastRunAt) state.lastRunAt = Date.now();
  }
}

/** 读取指定站点缓存，永不阻塞在外部 API 上 */
function getSnapshot(region) {
  const cfg = settings.getKalodata();
  const reg = normRegion(region) || cfg.region;
  const c = { ...cfg, region: reg };
  const range = dateRange(cfg.days);
  const categories = cfg.categories.map(cat => {
    const row = cat.id ? getCacheStmt.get(cacheKey(c, cat)) : null;
    let items = [];
    try { items = row ? (JSON.parse(row.payload).items || []) : []; } catch { items = []; }
    return {
      name: cat.name,
      id: cat.id,
      items,
      fetchedAt: row?.fetched_at || null,
      error: row?.error || null,
    };
  });
  const lastRunAt = latestFetchedAt(reg) || state.lastRunAt || null;
  // 配置刚改过（Key / 天数 / 币种 / 类目等）时视为过期，下一次打开榜单会自动预热
  const stale = configDirty || !lastRunAt || (Date.now() - lastRunAt > cfg.refreshMinutes * 60000);
  return {
    configured: !!cfg.apiKey,
    ready: categories.some(x => x.items.length > 0),
    stale,
    region: reg,
    defaultRegion: cfg.region,
    regions: REGIONS,
    language: cfg.language,
    currency: cfg.currency,
    days: cfg.days,
    pageSize: PAGE_SIZE,
    maxPages: MAX_PAGES,
    from: range.from,
    to: range.to,
    refreshMinutes: cfg.refreshMinutes,
    categories,
    lastRunAt,
    lastError: state.lastError,
    refreshing: runningRegions.has(reg),
  };
}

/**
 * 取视频直链：Kalodata 官方 CDN（openapi-video.kalodata.com）签名地址。
 * 该接口未出现在公开文档里，但用同一个 secret-key 可用；实测境内可直连，
 * 因此作为下载/播放/封面的首选通道，解析接口与 yt-dlp 只作兜底。
 */
async function videoUrl(videoId, region) {
  const base = settings.getKalodata();
  if (!base.apiKey) {
    const e = new Error('未配置 Kalodata API Key');
    e.status = 400;
    throw e;
  }
  const cfg = { ...base, region: normRegion(region) || base.region };
  const json = await post('/openapi/v1/tiktok/video/url', {
    region: cfg.region,
    language: cfg.language,
    currency: cfg.currency,
    video_id: String(videoId),
  }, { cfg });
  const url = json?.data?.video_url;
  if (!url || !/^https?:\/\//.test(String(url))) {
    throw Object.assign(new Error('Kalodata 没有返回可用的视频地址'), { status: 502 });
  }
  return { url: String(url), expiresAt: Number(json?.data?.expires_at) || 0 };
}

/** 从缓存里按 video_id 找一条视频（下载/转存用；标题等元数据以缓存为准，不信任前端） */
function findCachedVideo(videoId, region) {
  const id = String(videoId || '');
  if (!id) return null;
  const reg = normRegion(region);
  const rows = reg
    ? db.prepare('SELECT payload FROM rank_cache WHERE cache_key LIKE ?').all(`video:${reg}:%`)
    : db.prepare('SELECT payload FROM rank_cache').all();
  for (const row of rows) {
    try {
      const hit = (JSON.parse(row.payload).items || []).find(it => String(it.video_id) === id);
      if (hit) return hit;
    } catch { /* 坏行跳过 */ }
  }
  return null;
}

/* ---------------- 视频详情（销量 / GPM / 逐日趋势） ---------------- */
const DETAIL_TTL_MS = 6 * 3600 * 1000;
const getDetailStmt = db.prepare('SELECT payload, fetched_at FROM rank_detail WHERE video_id = ?');
const putDetailStmt = db.prepare(`
  INSERT INTO rank_detail (video_id, payload, fetched_at) VALUES (?,?,?)
  ON CONFLICT(video_id) DO UPDATE SET payload=excluded.payload, fetched_at=excluded.fetched_at
`);

async function videoDetail(videoId, { force = false, region } = {}) {
  const id = String(videoId);
  const base = settings.getKalodata();
  const cfg = { ...base, region: normRegion(region) || base.region };
  const key = `${cfg.region}:${id}`;
  if (!force) {
    const row = getDetailStmt.get(key);
    if (row && Date.now() - row.fetched_at < DETAIL_TTL_MS) {
      try { return JSON.parse(row.payload); } catch { /* 重新拉 */ }
    }
  }
  const json = await post('/openapi/v1/tiktok/video/detail', {
    region: cfg.region,
    language: cfg.language,
    currency: cfg.currency,
    date_range: dateRange(cfg.days).text,
    video_id: id,
    need_extra: true,
  }, { cfg });
  const data = json.data && typeof json.data === 'object' ? json.data : {};
  putDetailStmt.run(key, JSON.stringify(data), Date.now());
  return data;
}

/**
 * 批量取详情：只允许榜单缓存里存在的 video_id（防止被拿来刷接口额度），
 * 4 路并发，单个失败只影响自己。
 */
async function getDetails(videoIds = [], region) {
  const list = [...new Set((Array.isArray(videoIds) ? videoIds : []).map(String))].slice(0, 40);
  if (!list.length) return {};

  const reg = normRegion(region) || settings.getKalodata().region;
  const known = new Set();
  for (const row of db.prepare('SELECT payload FROM rank_cache WHERE cache_key LIKE ?').all(`video:${reg}:%`)) {
    try {
      for (const it of JSON.parse(row.payload).items || []) known.add(String(it.video_id));
    } catch { /* ignore */ }
  }
  const ids = list.filter(id => known.has(id));
  const out = {};
  let cursor = 0;
  const worker = async () => {
    while (cursor < ids.length) {
      const id = ids[cursor++];
      try { out[id] = await videoDetail(id, { region: reg }); }
      catch (e) { out[id] = { error: e.message }; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, ids.length) }, worker));
  return out;
}

/** 连通性测试：不依赖类目 ID，先确认 Key 能用 */
async function testConnection() {
  const cfg = settings.getKalodata();
  if (!cfg.apiKey) return { ok: false, error: '未配置 API Key' };
  const t = Date.now();
  try {
    const items = await rankVideos({ categoryId: cfg.categories.find(c => c.id)?.id, pageSize: 1, days: cfg.days, cfg });
    return { ok: true, ms: Date.now() - t, count: items.length, sample: items[0]?.video_title || '' };
  } catch (e) {
    return { ok: false, ms: Date.now() - t, error: e.message };
  }
}

/** 名称别名：Kalodata 类目名可能是中文也可能是英文 */
const ALIASES = [
  { key: '保护壳', words: ['保护壳', '保护套', '手机壳', 'case', 'cover', 'phone case', 'cases & covers'] },
  { key: '屏幕保护膜', words: ['屏幕保护膜', '保护膜', '钢化膜', '贴膜', 'screen protector', 'protector'] },
  { key: '皮肤', words: ['皮肤', '贴纸', '背膜', '贴皮', 'skin', 'sticker', 'skins'] },
];

const norm = s => String(s || '').toLowerCase().replace(/[\s\-_&/·，,。.]/g, '');

/**
 * 自动识别类目 ID：枚举「手机与数码」下的二/三级类目，按名称别名打分取最优。
 * 返回候选列表，前端用 datalist 让管理员还能手动改。
 */
async function resolveCategories() {
  const cfg = settings.getKalodata();
  if (!cfg.apiKey) {
    const e = new Error('先填 API Key 再自动识别类目');
    e.status = 400;
    throw e;
  }
  const buckets = [];
  for (const level of [3, 2]) {
    try {
      const json = await post('/openapi/v1/tiktok/category/rank', {
        region: cfg.region,
        language: cfg.language,
        currency: cfg.currency,
        date_range: 'last30Day',
        sort_field: { field: 'revenue', type: 'DESC' },
        page_size: 100,
        page_number: 1,
        category_ids: [PHONE_PARENT_ID],
        category_level: level,
      }, { cfg });
      for (const it of json.data || []) {
        if (it?.category_id && it?.category_name) {
          buckets.push({ id: String(it.category_id), name: String(it.category_name), level });
        }
      }
    } catch (e) {
      // 单层失败不致命，至少另一层还能用
      console.warn('[kalodata] 拉取类目失败（level=' + level + '）:', e.message);
    }
    await sleep(300);
  }

  const seen = new Set();
  const candidates = buckets.filter(c => (seen.has(c.id) ? false : seen.add(c.id)));
  if (!candidates.length) {
    throw Object.assign(new Error('没拿到类目列表，请检查 API Key / 市场 / 接口权限'), { status: 502 });
  }

  const matches = cfg.categories.map(cat => {
    const alias = ALIASES.find(a => a.key === cat.name || cat.name.includes(a.key) || a.key.includes(cat.name));
    const words = [...new Set([cat.name, ...(alias?.words || [])].map(norm).filter(Boolean))];
    let best = null;
    for (const c of candidates) {
      const n = norm(c.name);
      if (!n) continue;
      for (const w of words) {
        let score = 0;
        if (n === w) score = 100;
        else if (n.includes(w)) score = 60 + Math.min(20, w.length);
        else if (w.includes(n)) score = 30 + Math.min(10, n.length);
        if (score && (!best || score > best.score)) best = { ...c, score, matchedWord: w };
      }
    }
    return {
      name: cat.name,
      id: best?.id || cat.id || '',
      matchedName: best?.name || '',
      confidence: best ? (best.score >= 100 ? 'high' : best.score >= 60 ? 'mid' : 'low') : 'none',
    };
  });

  return {
    parentId: PHONE_PARENT_ID,
    matches,
    candidates: candidates.map(c => ({ id: c.id, name: c.name, level: c.level })),
  };
}

/** 定时刷新：每 60 秒检查一次是否到点；重启后按缓存时间续上 */
function startScheduler() {
  const tick = async () => {
    try {
      const cfg = settings.getKalodata();
      if (!cfg.apiKey || !cfg.categories.some(c => c.id)) return;
      // 定时任务只维护「默认站点」；其他站点在用户切换时按需预热，避免额度翻倍
      const last = latestFetchedAt(cfg.region) || state.lastRunAt || 0;
      if (last && Date.now() - last < cfg.refreshMinutes * 60000) return;
      await refreshAll({ reason: 'cron', region: cfg.region });
    } catch (e) {
      console.warn('[kalodata] 定时刷新失败:', e.message);
    }
  };
  setTimeout(tick, 8000);
  setInterval(tick, 60 * 1000);
}

module.exports = {
  REGIONS, CURRENCIES, PHONE_PARENT_ID,
  dateRange, rankVideos, refreshAll, getSnapshot, testConnection, resolveCategories, findCachedVideo,
  videoDetail, getDetails, videoUrl,
  startScheduler, state, invalidateConfig: () => { configDirty = true; },
};
