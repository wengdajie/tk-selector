'use strict';
const asyncRoute = require('../lib/asyncRoute');
/**
 * AI 视频：参考素材上传 + 任务（单条队列）+ 设置
 *   POST /api/aivideo/upload?kind=image|video|audio   上传首帧/尾帧/参考素材
 *   POST /api/aivideo/jobs                            提交生成任务（单条队列）
 *   GET  /api/aivideo/jobs                            任务列表 + 队列状态
 *   POST /api/aivideo/jobs/:id/cancel                 取消
 *   GET  /api/aivideo/jobs/:id/file|cover             成片 / 封面（支持 Range）
 *   GET  /api/aivideo/models                          模型能力表
 *   GET/PUT /api/settings/aivideo                     设置（管理员）
 *   POST /api/settings/aivideo/test                   连通性测试
 */
const express = require('express');
const fs = require('fs');
const path = require('path');
const ffspawn = require('../lib/ffspawn');
const { execFile } = require('child_process');
const multer = require('multer');
const db = require('../db');
const config = require('../config');
const settings = require('../lib/settings');
const media = require('../lib/media');
const aivideo = require('../lib/aivideo');
const { requireUser, requireAdmin } = require('../middleware');
const { uuid } = require('../lib/util');

const r = express.Router();

const tmpDir = path.join(config.dataDir, 'tmp');
fs.mkdirSync(tmpDir, { recursive: true });
const refsDir = path.join(config.dataDir, 'aivideo', 'refs');
fs.mkdirSync(refsDir, { recursive: true });

const KINDS = {
  image: { exts: ['.png', '.jpg', '.jpeg', '.webp', '.bmp'], maxMb: 10 },
  // 服务商只支持 mp4；base64 会膨胀 1/3，所以单段限 25MB
  video: { exts: ['.mp4'], maxMb: 25 },
  audio: { exts: ['.mp3', '.wav', '.m4a', '.aac', '.ogg'], maxMb: 15 },
};
const REF_VIDEO_MAX_SEC = 15;   // 文档：参考视频总时长 ≤15s

const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, tmpDir),
    filename: (req, file, cb) => cb(null, `ref-${uuid()}${path.extname(file.originalname).toLowerCase()}`),
  }),
  limits: { fileSize: 45 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => {
    const kind = KINDS[String(req.query.kind || '')];
    const ext = path.extname(file.originalname).toLowerCase();
    if (!kind) return cb(Object.assign(new Error('kind 必须是 image / video / audio'), { status: 400 }));
    if (!kind.exts.includes(ext)) {
      return cb(Object.assign(new Error(kind === KINDS.video
        ? '参考视频仅支持 mp4（服务商限制），请先转成 mp4 再上传'
        : `该类型不支持 ${ext}`), { status: 400 }));
    }
    cb(null, true);
  },
});

const mimeOf = ext => ({
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.bmp': 'image/bmp',
  '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.ogg': 'audio/ogg',
}[ext] || 'application/octet-stream');

/* ---------------- 参考素材 ---------------- */
r.post('/aivideo/upload', requireUser, upload.single('file'), asyncRoute(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: '没有收到文件' });
  const kind = String(req.query.kind || '');
  const cap = KINDS[kind];
  if (req.file.size > cap.maxMb * 1024 * 1024) {
    try { fs.unlinkSync(req.file.path); } catch { /* ignore */ }
    return res.status(400).json({ error: `文件超过 ${cap.maxMb}MB（${kind}）` });
  }
  const name = path.basename(req.file.path);
  const dest = path.join(refsDir, name);
  try {
    fs.renameSync(req.file.path, dest);
  } catch {
    try { fs.unlinkSync(req.file.path); } catch { /* ignore */ }
    return res.status(500).json({ error: '保存参考素材失败' });
  }

  // 参考视频再校验时长：超过 15s 服务商会拒绝（或按更长时长计费）。
  // 注意要在 rename 之后探测：/data/tmp 上的临时文件偶发读不到（ffprobe 报 Command failed）
  if (kind === 'video') {
    const info = await media.probe(dest);
    const dur = Number(info?.duration) || 0;
    if (dur > REF_VIDEO_MAX_SEC + 0.5) {
      try { fs.unlinkSync(dest); } catch { /* ignore */ }
      return res.status(400).json({ error: `参考视频时长 ${dur.toFixed(1)}s 超过 ${REF_VIDEO_MAX_SEC}s 限制，请先裁剪` });
    }
  }

  res.json({ ok: true, kind, name, size: req.file.size, url: `/api/aivideo/refs/${encodeURIComponent(name)}` });
}));

r.get('/aivideo/refs/:name', requireUser, (req, res) => {
  const safe = path.basename(String(req.params.name || ''));
  const abs = path.join(refsDir, safe);
  if (!fs.existsSync(abs)) return res.status(404).json({ error: '参考素材不存在' });
  res.setHeader('Content-Type', mimeOf(path.extname(safe).toLowerCase()));
  res.setHeader('Cache-Control', 'private, max-age=86400');
  res.sendFile(abs);
});

/* ---------------- 模型能力 ---------------- */
r.get('/aivideo/models', requireUser, (req, res) => {
  const cfg = settings.getAiVideo();
  res.json({
    models: aivideo.MODELS,
    configured: !!cfg.apiKey,
    enabled: cfg.enabled,
    defaultModel: cfg.defaultModel,
  });
});


/* ---------------- 脚本库 / 素材库 → AI 视频（预填，不扣费） ---------------- */
/* ---------------- 预填（脚本 / 素材 → AI 视频表单） ---------------- */
/** 解析预填来源；返回 { error } 表示参数有问题 */
function prefillContext(b) {
  if (b.scriptId) {
    const script = db.prepare('SELECT * FROM scripts WHERE id = ?').get(String(b.scriptId));
    if (!script) return { status: 404, error: '脚本不存在' };
    const video = db.prepare('SELECT * FROM videos WHERE id = ?').get(script.video_id);
    return {
      video,
      sourceType: 'script',
      sourceId: script.id,
      prompt: String(script.replicate_prompt || script.script_text || script.summary || script.hook || '').trim()
        || `参考素材「${video?.title || '原片'}」的节奏与画面，生成一条竖屏带货短视频。`,
    };
  }
  if (b.videoId) {
    const video = db.prepare('SELECT * FROM videos WHERE id = ?').get(String(b.videoId));
    if (!video) return { status: 404, error: '素材不存在' };
    return {
      video,
      sourceType: 'video',
      sourceId: video.id,
      prompt: String(b.prompt || '').trim()
        || `参考素材「${video.title || video.orig_name || ''}」的画面风格与卖点，生成一条竖屏带货短视频，镜头稳定、有产品特写。`,
    };
  }
  return { status: 400, error: '需要 scriptId 或 videoId' };
}

/** 从原素材抽首帧当起始画面 */
async function firstFrameOf(video) {
  if (!video?.file_path) return null;
  const srcAbs = path.join(config.mediaDir, video.file_path);
  if (!fs.existsSync(srcAbs)) return null;
  const name = `pf-${uuid()}.jpg`;
  const outAbs = path.join(refsDir, name);
  const okFrame = await media.thumbnail(srcAbs, outAbs, Number(video.duration) || 0);
  return okFrame ? { name, url: `/api/aivideo/refs/${encodeURIComponent(name)}` } : null;
}

/** 截取前 N 秒（-c copy 不重编码，秒级以内完成） */
function ffmpegClip(srcAbs, outAbs, seconds) {
  return ffspawn.withSlot(() => new Promise(resolve => {
    const { file, args } = ffspawn.ffmpegCmd(['-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
      '-t', String(seconds), '-i', srcAbs, '-c', 'copy', outAbs], { withThreads: false });
    execFile(file, args,
      { timeout: 60000, windowsHide: true }, err => {
        if (err) return resolve(false);
        fs.stat(outAbs, (error, stat) => resolve(!error && stat.size > 0));
      });
  }));
}

/**
 * 把原素材准备成参考视频
 * - 超过当前模型时长上限（agnes 12s / 其他 15s）→ 自动截前 N 秒，别让用户白等一轮再被拒
 * - 超过 40MB → 不带（避免请求体过大）
 */
async function refVideosOf(video, includeVideo, maxSec) {
  if (!includeVideo || !video?.file_path) return { list: [], note: '' };
  const srcAbs = path.join(config.mediaDir, video.file_path);
  let st;
  try { st = fs.statSync(srcAbs); } catch { return { list: [], note: '' }; }

  const cap = Number(maxSec) || 15;
  const dur = Number(video.duration) || 0;
  const name = `pv-${uuid()}${path.extname(video.file_path) || '.mp4'}`;
  const title = video.title || video.orig_name || '原素材';

  if (dur > cap + 0.5) {
    const ok = await ffmpegClip(srcAbs, path.join(refsDir, name), Math.max(2, cap - 0.5));
    if (!ok) return { list: [], note: `原素材 ${dur.toFixed(1)}s 超过该模型 ${cap}s 上限，自动裁剪失败，未作为参考视频` };
    return {
      list: [{ path: name, name: `${title}（前 ${cap}s）` }],
      note: `原素材 ${dur.toFixed(1)}s 超过该模型 ${cap}s 上限，已自动截取前 ${cap}s 当参考视频`,
    };
  }
  if (st.size > 40 * 1024 * 1024) {
    return { list: [], note: `原素材 ${(st.size / 1048576).toFixed(0)}MB 超过 40MB，未作为参考视频` };
  }
  try { fs.copyFileSync(srcAbs, path.join(refsDir, name)); } catch { return { list: [], note: '' }; }
  return { list: [{ path: name, name: title }], note: '' };
}

/**
 * 预填第一步：**纯 DB 查询，毫秒级**
 * 首帧要跑 ffmpeg、参考视频可能要裁剪/复制，都可能花几秒；同步等会让「点按钮」看起来毫无反应。
 * 前端拿到提示词后立刻跳转填表，再用 /aivideo/prefill/media 异步补首帧与参考视频。
 */
r.post('/aivideo/prefill', requireUser, (req, res) => {
  const b = req.body || {};
  const ctx = prefillContext(b);
  if (ctx.error) return res.status(ctx.status).json({ error: ctx.error });

  res.json({
    ok: true,
    prompt: ctx.prompt.slice(0, 20000),
    source: { type: ctx.sourceType, id: ctx.sourceId, title: ctx.video?.title || ctx.video?.orig_name || '' },
    // 两项都可能需要跑 ffmpeg，交给前端异步补
    framePending: !!ctx.video?.file_path,
    videoPending: !!b.includeVideo && !!ctx.video?.file_path,
  });
});

/** 预填第二步：抽首帧 + 准备参考视频（可以慢，前端已有占位） */
r.post('/aivideo/prefill/media', requireUser, asyncRoute(async (req, res) => {
  const b = req.body || {};
  const ctx = prefillContext(b);
  if (ctx.error) return res.status(ctx.status).json({ error: ctx.error });

  // 裁剪上限取「所有支持参考视频的模型里最小的那个」：
  // 用户预填后可能再切模型（agnes 12s / wan 15s），按最小值裁一次就到处能用
  const caps = Object.values(aivideo.MODELS)
    .filter(m => m.supports?.videos && m.videoMaxSec)
    .map(m => m.videoMaxSec);
  const maxSec = caps.length ? Math.min(...caps) : 15;
  const [firstFrame, refs] = await Promise.all([
    firstFrameOf(ctx.video),
    refVideosOf(ctx.video, b.includeVideo, maxSec),
  ]);
  res.json({ ok: true, firstFrame, refVideos: refs.list, videoNote: refs.note });
}));

/** 异步补首帧（前端跳转后再调） */
/** 只补首帧（兼容旧调用；新前端用 /prefill/media 一次拿全） */
r.post('/aivideo/prefill/frame', requireUser, asyncRoute(async (req, res) => {
  const ctx = prefillContext(req.body || {});
  if (ctx.error) return res.status(ctx.status).json({ error: ctx.error });
  res.json({ ok: true, firstFrame: await firstFrameOf(ctx.video) });
}));

/* ---------------- 任务 ---------------- */
function normRefs(v, kind, capOverride) {
  const cap = Number(capOverride) || (kind === 'video' ? 5 : kind === 'image' ? 10 : 3);
  if (v == null) return [];
  if (!Array.isArray(v)) throw Object.assign(new Error('参考素材格式不正确'), { status: 400 });
  const out = [];
  const bad = [];
  for (const item of v.slice(0, cap)) {
    if (!item) continue;
    // 前端可能传：服务端文件名 / 预填的 path / /api/aivideo/refs/xxx / 公网 URL
    const raw = typeof item === 'string'
      ? item
      : (item.path || item.file || item.url || item.name || '');
    if (!raw) { bad.push('(空)'); continue; }
    const s = String(raw);
    // 参考视频的「必须带音轨」标记要原样带到出站请求体（buildBody 会转成布尔值）
    const flag = typeof item === 'object' && item && item.requireAudio ? { requireAudio: item.requireAudio } : {};
    if (/^https?:\/\//i.test(s)) {
      out.push({ url: s, name: String((typeof item === 'object' && item.name) || s).slice(0, 120), ...flag });
      continue;
    }
    const name = path.basename(s.split('?')[0]);
    if (!fs.existsSync(path.join(refsDir, name))) { bad.push(s.slice(0, 60)); continue; }
    out.push({ path: name, name: String((typeof item === 'object' && item.name) || name).slice(0, 120), ...flag });
  }
  // 以前这里会把解析不到的素材静默丢掉，导致「参考视频没生效」却毫无提示；现在直接报错
  if (bad.length) {
    throw Object.assign(new Error(`参考素材不存在或已被清理：${bad.join('、')}，请重新上传后再提交`), { status: 400 });
  }
  return out;
}

r.post('/aivideo/jobs', requireUser, asyncRoute(async (req, res) => {
  const b = req.body || {};
  const model = String(b.model || settings.getAiVideo().defaultModel);
  const meta = aivideo.MODELS[model];
  if (!meta) return res.status(400).json({ error: '不支持的模型' });

  const res_ = meta.resolutions.includes(String(b.resolution)) ? String(b.resolution) : meta.resolutions[1];
  const minDur = Number(meta.minDuration) || 2;
  let duration = Math.max(minDur, Math.min(meta.maxDuration, Number(b.duration) || 5));
  if (model === 'minimax-h3' && res_ === '1080p') duration = Math.min(10, duration);

  const firstFrame = b.firstFrame ? path.basename(String(b.firstFrame)) : null;
  const lastFrame = b.lastFrame ? path.basename(String(b.lastFrame)) : null;
  for (const f of [firstFrame, lastFrame]) {
    if (f && !fs.existsSync(path.join(refsDir, f))) return res.status(400).json({ error: '首帧/尾帧文件不存在，请重新上传' });
  }

  let refImages = [];
  try {
    refImages = meta.maxImages ? normRefs(b.refImages, 'image', meta.maxImages) : [];
  } catch (e) {
    return res.status(e.status || 400).json({ error: e.message });
  }

  // 文档：用到首尾帧时首帧和尾帧必须同时给（minimax），且首尾帧与参考图互斥
  if (!refImages.length && meta.supports?.framesNeedBoth && (firstFrame || lastFrame) && !(firstFrame && lastFrame)) {
    return res.status(400).json({ error: `${meta.label} 使用首尾帧时，首帧和尾帧必须同时上传` });
  }

  // 参考视频：各模型上限不同（agnes 只收 1 段、单段 ≤12s）。提前拦下，
  // 避免提交成功后再被服务商拒（用户白等一轮，还可能计费）。
  let refVideos = [];
  if (meta.supports.videos) {
    const rawVideos = Array.isArray(b.refVideos) ? b.refVideos.filter(Boolean) : [];
    if (meta.videosMax && rawVideos.length > meta.videosMax) {
      return res.status(400).json({ error: `${meta.label} 的参考视频最多 ${meta.videosMax} 段，请删掉多余的再提交` });
    }
    try {
      refVideos = normRefs(rawVideos, 'video', meta.videosMax);
    } catch (e) {
      return res.status(e.status || 400).json({ error: e.message });
    }
    if (meta.videoMaxSec) {
      for (const v of refVideos) {
        if (!v.path) continue;
        const dur = Number((await media.probe(path.join(refsDir, v.path)))?.duration) || 0;
        if (dur > meta.videoMaxSec + 0.5) {
          return res.status(400).json({ error: `${meta.label} 的参考视频需 ≤${meta.videoMaxSec}s（当前 ${dur.toFixed(1)}s），请先裁剪再上传` });
        }
      }
    }
  }

  try {
    const job = aivideo.enqueue({
      model,
      prompt: b.prompt,
      createdBy: req.user.id,
      sourceType: ['script', 'video'].includes(String(b.sourceType)) ? String(b.sourceType) : 'manual',
      sourceId: b.sourceId ? String(b.sourceId) : null,
      params: {
        resolution: res_,
        duration,
        aspectRatio: ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'].includes(String(b.aspectRatio)) ? String(b.aspectRatio) : '9:16',
        seed: b.seed ? Number(b.seed) : undefined,
        firstFrame,
        lastFrame,
        refImages,
        refVideos,
        refAudios: meta.supports.audios ? normRefs(b.refAudios, 'audio') : [],
      },
    });
    res.json({ ok: true, job, queue: aivideo.snapshot() });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
}));

r.get('/aivideo/jobs', requireUser, (req, res) => {
  res.json({ items: aivideo.list(Number(req.query.limit) || 30), queue: aivideo.snapshot() });
});

r.post('/aivideo/jobs/:id/cancel', requireUser, (req, res) => {
  try { res.json({ ok: true, job: aivideo.cancel(req.params.id) }); }
  catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

/** 删除历史成片：创建者或管理员；任务记录、成片、封面、NAS 副本一起清掉 */
r.delete('/aivideo/jobs/:id', requireUser, (req, res) => {
  const row = db.prepare('SELECT id, created_by, status FROM ai_video_jobs WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: '任务不存在' });
  if (row.created_by !== req.user.id && req.user.role !== 'admin') {
    return res.status(403).json({ error: '只有创建者或管理员可以删除' });
  }
  try { res.json(aivideo.remove(req.params.id)); }
  catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

/** 下载埋点：dashboard 要把「AI 成片下载」和「素材下载」分开统计 */
r.post('/aivideo/jobs/:id/download', requireUser, (req, res) => {
  const row = db.prepare('SELECT id, status FROM ai_video_jobs WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: '任务不存在' });
  if (row.status !== 'succeeded') return res.status(400).json({ error: '只有已完成的成片能下载' });
  db.prepare('INSERT INTO ai_downloads (id, job_id, user_id, created_at) VALUES (?,?,?,?)')
    .run(uuid(), row.id, req.user.id, Date.now());
  res.json({ ok: true });
});

/**
 * 成片文件：新任务存在 data/aivideo/out（不进素材库），
 * 旧任务曾入库，仍在 media/<space>/... —— 两者都用 jobFileAbs 兼容定位。
 */
r.get('/aivideo/jobs/:id/file', requireUser, (req, res) => {
  const row = db.prepare('SELECT * FROM ai_video_jobs WHERE id = ?').get(req.params.id);
  if (!row?.result_path) return res.status(404).json({ error: '成片还没生成' });
  // 新任务在 aivideo/out；旧任务的原片可能已被从素材库删除，回退到 NAS 副本
  const abs = aivideo.jobFileAbs(row.result_path) || aivideo.jobFileAbs(row.save_path);
  if (!abs) return res.status(410).json({ error: '成片文件已被移动或删除' });
  res.setHeader('Content-Type', 'video/mp4');
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'private, max-age=86400');
  res.sendFile(abs);
});

r.get('/aivideo/jobs/:id/cover', requireUser, asyncRoute(async (req, res) => {
  const row = db.prepare('SELECT * FROM ai_video_jobs WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: '任务不存在' });
  let abs = aivideo.jobFileAbs(row.cover_path);
  if (!abs) {
    // 旧任务的封面随素材库一起被删了：用现存成片补抽一帧并缓存
    const src = aivideo.jobFileAbs(row.result_path) || aivideo.jobFileAbs(row.save_path);
    if (src) {
      const outRel = `aivideo/out/${row.id}.jpg`;
      const outAbs = path.join(config.dataDir, outRel);
      try {
        fs.mkdirSync(path.dirname(outAbs), { recursive: true });
        await media.thumbnail(src, outAbs, 0);
      } catch (e) { console.warn('[aivideo] 补抽封面失败:', e.message); }
      if (fs.existsSync(outAbs)) {
        abs = outAbs;
        db.prepare('UPDATE ai_video_jobs SET cover_path = ? WHERE id = ?').run(outRel, row.id);
      }
    }
  }
  if (!abs) return res.status(404).json({ error: '封面不存在' });
  res.setHeader('Content-Type', 'image/jpeg');
  res.setHeader('Cache-Control', 'private, max-age=86400');
  res.sendFile(abs);
}));

/* ---------------- 设置 ---------------- */
const mask = key => (key ? `${key.slice(0, 6)}••••${key.slice(-4)}` : '');

r.get('/settings/aivideo', requireUser, (req, res) => {
  const cfg = settings.getAiVideo();
  const ov = settings.aiVideoOverlay();
  res.json({
    enabled: cfg.enabled,
    baseUrl: cfg.baseUrl,
    apiKeyMasked: mask(cfg.apiKey),
    hasKey: !!cfg.apiKey,
    defaultModel: cfg.defaultModel,
    models: aivideo.MODELS,
    sources: Object.fromEntries(Object.entries(ov).map(([k, v]) => [k, v === null ? 'env' : 'db'])),
    canEdit: req.user.role === 'admin',
  });
});

r.put('/settings/aivideo', requireUser, requireAdmin, (req, res) => {
  const b = req.body || {};
  const out = {};
  if ('aivideo_api_key' in b) {
    const v = String(b.aivideo_api_key ?? '').trim();
    if (v && (v.length > 200 || /\s/.test(v))) return res.status(400).json({ error: 'API Key 不能含空格且不超过 200 字符' });
    out.aivideo_api_key = v;
  }
  if ('aivideo_base_url' in b) {
    const v = String(b.aivideo_base_url || '').trim().replace(/\/+$/, '');
    if (v && !/^https?:\/\/.+/.test(v)) return res.status(400).json({ error: '接口地址要以 http(s):// 开头' });
    out.aivideo_base_url = v;
  }
  if ('aivideo_model' in b) {
    if (!aivideo.MODELS[String(b.aivideo_model)]) return res.status(400).json({ error: '不支持的默认模型' });
    out.aivideo_model = String(b.aivideo_model);
  }
  if ('aivideo_enabled' in b) out.aivideo_enabled = b.aivideo_enabled ? '1' : '0';
  if (!Object.keys(out).length) return res.status(400).json({ error: '没有要保存的项' });
  for (const [k, v] of Object.entries(out)) settings.set(k, v, req.user.id);
  console.log(`[settings] ${req.user.name} 更新 AI 视频配置: ${Object.keys(out).join(', ')}`);
  const cfg = settings.getAiVideo();
  res.json({ ok: true, saved: Object.keys(out), enabled: cfg.enabled, baseUrl: cfg.baseUrl, apiKeyMasked: mask(cfg.apiKey), hasKey: !!cfg.apiKey, defaultModel: cfg.defaultModel });
});

r.post('/settings/aivideo/test', requireUser, requireAdmin, asyncRoute(async (req, res) => {
  const cfg = settings.getAiVideo();
  if (!cfg.apiKey) return res.json({ ok: false, reason: '还没有填 API Key' });
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    // 用一个必然失败但鉴权路径完整的调用验证 Key：查询一个随机任务 id
    const r0 = await fetch(`${cfg.baseUrl}/v1/api/result?id=test-${Date.now()}`, {
      headers: { authorization: `Bearer ${cfg.apiKey}` },
      signal: ctrl.signal,
    });
    if (r0.status === 401 || r0.status === 403) {
      return res.json({ ok: false, reason: 'API Key 无效或没有权限' });
    }
    res.json({ ok: true, baseUrl: cfg.baseUrl, httpStatus: r0.status });
  } catch (e) {
    res.json({ ok: false, reason: e?.name === 'AbortError' ? '连接超时（15s）' : (e.message || '无法连接') });
  } finally { clearTimeout(timer); }
}));

module.exports = r;
