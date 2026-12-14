'use strict';
/**
 * AI 视频生成（grsai 统一视频接口）
 *
 * 三个模型共用同一套接口：
 *   POST {base}/v1/api/generate   { model, prompt, aspectRatio, resolution, duration, replyType:'async', ... }
 *   GET  {base}/v1/api/result?id=  → { status: running|succeeded|failed|violation, progress, results:[{url}] }
 *
 * 设计：
 * - **单条队列**：同一时间只跑一条（低配 NAS 与接口侧都更稳），其余 queued 排队
 * - 出片后**立即下载入库**（服务商结果只保留 2 小时），顺带抽封面、排播放版转码
 * - 重启恢复：running 且已有 remote_id 的继续轮询；没有 remote_id 的重新排队
 */
const fs = require('fs');
const path = require('path');
const { pipeline } = require('stream/promises');
const { Readable } = require('stream');
const db = require('../db');
const config = require('../config');
const settings = require('./settings');
const media = require('./media');
const { uuid } = require('./util');

const MODELS = {
  'wan-3.0': {
    label: 'Wan 3.0',
    note: '首尾帧 + 参考视频/音频 · 2-30s · 45% 折扣中',
    resolutions: ['480p', '720p', '1080p'],
    maxDuration: 30,
    maxImages: 10,
    supports: { firstFrame: true, lastFrame: true, audios: true, videos: true, images: true, framesExclusiveWithAudio: true },
  },
  'minimax-h3': {
    label: 'MiniMax H3',
    note: '文生 / 图生 / 首尾帧 · 最长 15s（1080p 限 10s）',
    resolutions: ['480p', '768p', '1080p'],
    maxDuration: 15,
    maxImages: 9,
    // 用首尾帧时首帧与尾帧必须都填（文档要求）
    supports: { firstFrame: true, lastFrame: true, audios: true, videos: false, images: true, framesNeedBoth: true, framesExclusiveWithAudio: true },
  },
  'agnes-video-2.5': {
    label: 'Agnes 2.5',
    note: '全模态参考（图/视频/音频）· 最长 12s · 720p/1080p/2K',
    resolutions: ['720p', '1080p', '2k'],
    minDuration: 4,
    maxDuration: 12,
    maxImages: 5,
    // 文档：参考视频最多 1 段、单段 2-12s、<50MB（超了服务商直接拒，提交前先拦）
    videosMax: 1,
    videoMaxSec: 12,
    // 文档：firstFrame / lastFrame 与 images、audios 互斥（videos 不受限）
    supports: { firstFrame: true, lastFrame: true, audios: true, videos: true, framesExclusiveWithAudio: true, videosRequireFlag: true },
  },
};

const refsDir = path.join(config.dataDir, 'aivideo', 'refs');
fs.mkdirSync(refsDir, { recursive: true });

const state = { busy: false, jobId: null, lastError: null };
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ---------------- DB helpers ---------------- */
const Q = {
  get: db.prepare('SELECT * FROM ai_video_jobs WHERE id = ?'),
  byStatus: db.prepare('SELECT * FROM ai_video_jobs WHERE status = ? ORDER BY created_at ASC'),
  nextQueued: db.prepare("SELECT * FROM ai_video_jobs WHERE status = 'queued' ORDER BY created_at ASC LIMIT 1"),
  list: db.prepare('SELECT * FROM ai_video_jobs ORDER BY created_at DESC LIMIT ?'),
  insert: db.prepare(`
    INSERT INTO ai_video_jobs (id, model, prompt, params, status, progress, created_by, source_type, source_id, created_at)
    VALUES (@id, @model, @prompt, @params, 'queued', 0, @created_by, @source_type, @source_id, @created_at)
  `),
  claim: db.prepare("UPDATE ai_video_jobs SET status='running', started_at=? WHERE id=? AND status='queued'"),
  setRemote: db.prepare("UPDATE ai_video_jobs SET remote_id = ?, status = 'running', started_at = ?, progress = ? WHERE id = ? AND status = 'running'"),
  setProgress: db.prepare("UPDATE ai_video_jobs SET progress = ?, status = ? WHERE id = ? AND status = 'running'"),
  setDone: db.prepare(`UPDATE ai_video_jobs SET status = 'succeeded', progress = 100, result_path = ?, cover_path = ?, save_path = ?, credits = ?, usage = ?, finished_at = ? WHERE id = ? AND status = 'running'`),
  setFail: db.prepare("UPDATE ai_video_jobs SET status = ?, error = ?, finished_at = ? WHERE id = ? AND status = 'running'"),
  setCanceled: db.prepare("UPDATE ai_video_jobs SET status = 'canceled', finished_at = ? WHERE id = ?"),
  queueCount: () => db.prepare("SELECT COUNT(*) c FROM ai_video_jobs WHERE status = 'queued'").get(),
  running: db.prepare("SELECT * FROM ai_video_jobs WHERE status = 'running'"),
};

const shape = row => ({
  id: row.id,
  model: row.model,
  modelLabel: MODELS[row.model]?.label || row.model,
  prompt: row.prompt,
  params: safeJson(row.params),
  status: row.status,
  progress: row.progress || 0,
  error: row.error || '',
  resultUrl: row.result_path ? `/api/videos/${resultVideoId(row) || ''}` : null,
  videoId: resultVideoId(row),
  coverUrl: row.cover_path || null,
  credits: row.credits || null,
  usage: row.usage ? safeJson(row.usage) : null,   // input_video_duration>0 说明服务商确实读了参考视频
  sourceType: row.source_type || null,
  sourceId: row.source_id || null,
  savePath: row.save_path || null,                       // 相对 dataDir（可浏览副本）
  savePathAbs: row.save_path
    ? path.join(settings.getAiVideo().nasDataPath || config.dataDir, row.save_path)
    : null,
  // 旧任务的原片可能被从素材库删除，此时回退到 NAS 副本（save_path）
  mediaPathAbs: jobFileAbs(row.result_path) || jobFileAbs(row.save_path),
  hasFile: !!(jobFileAbs(row.result_path) || jobFileAbs(row.save_path)),
  createdBy: row.created_by,
  createdAt: row.created_at,
  startedAt: row.started_at,
  finishedAt: row.finished_at,
});

function safeJson(s) { try { return JSON.parse(s || '{}'); } catch { return {}; } }

/** 只认真正的 true（'true' / 1 这类字符串数字也算），避免 "false" 被当成真值 */
function isTrue(v) {
  return v === true || v === 1 || v === 'true' || v === '1';
}

/** result_path 是 videos.file_path，用 file_path 反查视频 id（入库时 id 与 job id 不同） */
function resultVideoId(row) {
  if (!row?.result_path) return null;
  const v = db.prepare('SELECT id FROM videos WHERE file_path = ?').get(row.result_path);
  return v?.id || null;
}

/* ---------------- 服务商调用 ---------------- */
function apiBase() {
  return settings.getAiVideo().baseUrl.replace(/\/+$/, '');
}

function authHeaders() {
  const key = settings.getAiVideo().apiKey;
  if (!key) throw Object.assign(new Error('还没有配置 grsai API Key（系统设置 → AI 视频）'), { status: 400 });
  return { 'content-type': 'application/json', authorization: `Bearer ${key}` };
}

async function fileToDataUrl(relOrAbs, budget) {
  const abs = path.isAbsolute(relOrAbs) ? relOrAbs : path.join(refsDir, relOrAbs);
  const st = await fs.promises.stat(abs);
  budget.left -= st.size;
  if (budget.left < 0) throw new Error(`参考素材总大小超过 ${budget.mb} MB，请压缩素材后重试`);
  const ext = path.extname(abs).toLowerCase();
  const mime = ext === '.png' ? 'image/png'
    : ext === '.webp' ? 'image/webp'
      : ext === '.mp3' ? 'audio/mpeg'
        : ext === '.wav' ? 'audio/wav'
          : ext === '.m4a' ? 'audio/mp4'
            : ext === '.mp4' ? 'video/mp4' : 'application/octet-stream';
  return `data:${mime};base64,${(await fs.promises.readFile(abs)).toString('base64')}`;
}

/** 把一条参考素材归一成「公网 URL 或 base64 data URL」 */
function refSource(x, budget) {
  if (typeof x === 'string') {
    if (/^https?:\/\//i.test(x)) return x;   // 公网地址：让服务商自己拉
    return fileToDataUrl(x, budget);                 // 本地文件名 → base64
  }
  if (x && typeof x === 'object') {
    if (x.url && /^https?:\/\//i.test(String(x.url))) return String(x.url);
    const rel = x.path || x.file || (x.url ? path.basename(String(x.url)) : '');
    if (rel) return fileToDataUrl(rel, budget);
  }
  return '';
}

/** 按模型能力组装请求体（字段参考 grsai 文档） */
async function buildBody(job) {
  const p = safeJson(job.params);
  const caps = MODELS[job.model]?.supports || {};
  const body = {
    model: job.model,
    prompt: job.prompt,
    aspectRatio: p.aspectRatio || '9:16',
    resolution: p.resolution || MODELS[job.model]?.resolutions?.[1] || '720p',
    duration: Number(p.duration) || 5,
    replyType: 'async',
  };
  if (p.seed) body.seed = Number(p.seed);

  const mb = Math.max(1, Number(process.env.AIVIDEO_MAX_REF_MB) || 64);
  const budget = { mb, left: mb * 1024 * 1024 };
  const load = async refs => {
    const result = [];
    for (const ref of refs || []) {
      const url = await refSource(ref, budget);
      if (url) result.push(url);
    }
    return result;
  };
  const images = await load(p.refImages);
  const first = !images.length && p.firstFrame ? await fileToDataUrl(p.firstFrame, budget) : '';
  const last = !images.length && p.lastFrame ? await fileToDataUrl(p.lastFrame, budget) : '';
  const audios = first || last ? [] : await load(p.refAudios);
  const videos = [];
  for (const x of p.refVideos || []) {
    const url = await refSource(x, budget);
    if (!url) continue;
    const item = { url };
    if (caps.videosRequireFlag && isTrue(x.requireAudio)) item.requireAudio = true;
    videos.push(item);
  }

  // 文档：firstFrame/lastFrame 与 images、audios 互斥 → 有参考图就只用参考图
  const useImages = images.length > 0;
  console.log(`[aivideo] 出站 ${job.id} ${job.model} images=${images.length} first=${first && !useImages ? 'y' : 'n'} last=${last && !useImages ? 'y' : 'n'} videos=${videos.length} audios=${audios.length}`);

  if (useImages) {
    body.images = images;
    // 参考图与音频可共存（只有首尾帧才和音频互斥）
    if (audios.length) body.audios = audios;
  } else if (job.model === 'minimax-h3') {
    const imgs = [first, last].filter(Boolean);
    if (imgs.length) body.images = imgs;
    if (audios.length && !imgs.length) body.audios = audios;
  } else {
    if (first) body.firstFrame = first;
    if (last) body.lastFrame = last;
    if (audios.length && !(first || last)) body.audios = audios;
  }

  if (videos.length) body.videos = videos;
  return body;
}

async function postJson(url, body, timeoutMs = 30000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* 非 JSON */ }
    if (!res.ok) {
      throw Object.assign(new Error(json?.error || json?.message || `服务商返回 HTTP ${res.status}`), { status: 502 });
    }
    return json || {};
  } finally { clearTimeout(timer); }
}

async function getJson(url, timeoutMs = 20000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers: authHeaders(), signal: ctrl.signal });
    const json = await res.json().catch(() => ({}));
    if (!res.ok && !json?.status) {
      throw Object.assign(new Error(json?.error || `查询失败 HTTP ${res.status}`), { status: 502 });
    }
    return json || {};
  } finally { clearTimeout(timer); }
}

/* ---------------- 出片入库 ---------------- */
async function downloadTo(url, dest) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8 * 60 * 1000);   // 大文件给足 8 分钟
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok || !res.body) throw new Error(`下载成片失败 HTTP ${res.status}`);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(dest));
    const st = fs.statSync(dest);
    if (!st.size || st.size < 4096) throw new Error('下载到的成片为空');
    return st.size;
  } finally { clearTimeout(timer); }
}

/**
 * 成片只保存在 AI 视频自己的目录（data/aivideo/out），**不进素材库**。
 * 另外复制一份到 NAS 可浏览目录（data/exports/ai-video）。
 */
async function finish(job, result) {
  const url = result?.results?.[0]?.url;
  if (!url) throw new Error('服务商返回成功但没有成片地址');
  const outDir = path.join(config.dataDir, 'aivideo', 'out');
  fs.mkdirSync(outDir, { recursive: true });
  const rel = `aivideo/out/${job.id}.mp4`;
  const dest = path.join(config.dataDir, rel);
  let size;
  try {
    size = await downloadTo(url, dest);
  } catch (e) {
    await fs.promises.rm(dest, { force: true }).catch(() => {});
    throw e;
  }
  if (Q.get.get(job.id)?.status !== 'running') {
    await fs.promises.rm(dest, { force: true });
    return;
  }

  // 抽首帧当封面（失败不影响成片）
  let coverRel = null;
  try {
    const coverAbs = path.join(outDir, `${job.id}.jpg`);
    await media.thumbnail(dest, coverAbs, Number(safeJson(job.params).duration) || 0);
    if (fs.existsSync(coverAbs) && fs.statSync(coverAbs).size) coverRel = `aivideo/out/${job.id}.jpg`;
  } catch (e) {
    console.warn(`[aivideo] ${job.id} 封面生成失败:`, e.message);
  }

  // NAS 可浏览副本
  let saveRel = null;
  try {
    const cfg = settings.getAiVideo();
    const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const label = `${job.model}-${stamp}-${String(job.id).slice(0, 8)}`;
    fs.mkdirSync(cfg.saveDir, { recursive: true });
    const copy = path.join(cfg.saveDir, `${label}.mp4`);
    await fs.promises.copyFile(dest, copy);
    saveRel = path.relative(config.dataDir, copy).split(path.sep).join('/');
    console.log(`[aivideo] ${job.id} 已复制到 ${copy}`);
  } catch (e) {
    console.warn(`[aivideo] ${job.id} 复制到可浏览目录失败（不影响成片）:`, e.message);
  }

  const saved = Q.setDone.run(rel, coverRel, saveRel,
    result?.usage?.credits || null,
    result?.usage ? JSON.stringify(result.usage) : null,
    Date.now(), job.id);
  if (!saved.changes) {
    for (const file of [rel, coverRel, saveRel].filter(Boolean)) {
      await fs.promises.rm(path.resolve(config.dataDir, file), { force: true }).catch(e => console.warn('[aivideo]', e.message));
    }
    return;
  }
  console.log(`[aivideo] ${job.id} 成片已保存（${(size / 1024 / 1024).toFixed(1)}MB）→ ${rel}`);
}

/** 成片文件定位：新任务在 dataDir 下，旧任务（曾入库）在 mediaDir 下 */
function jobFileAbs(rel) {
  if (!rel) return null;
  const direct = path.join(config.dataDir, rel);
  if (fs.existsSync(direct)) return direct;
  const legacy = path.join(config.mediaDir, rel);
  if (fs.existsSync(legacy)) return legacy;
  return null;
}

/* ---------------- 队列 ---------------- */
function startJob(job) {
  state.busy = true;
  state.jobId = job.id;
  runJob(job)
    .catch(e => {
      state.lastError = e.message;
      console.warn(`[aivideo] ${job.id} 失败:`, e.message);
      Q.setFail.run('failed', e.message || '生成失败', Date.now(), job.id);
    })
    .catch(e => console.warn('[aivideo] 无法记录任务失败', e.message))
    .finally(() => {
      state.busy = false;
      state.jobId = null;
      setTimeout(() => tick().catch(e => console.warn('[aivideo] 队列异常', e.message)), 300);   // 立刻接下一个
    });
}

async function runJob(job) {
  const cfg = settings.getAiVideo();
  let remoteId = job.remote_id;

  // 1) 提交（恢复的任务跳过）
  if (!remoteId) {
    const body = await buildBody(job);
    if (Q.get.get(job.id)?.status !== 'running') return;
    const created = await postJson(`${apiBase()}/v1/api/generate`, body, 60000);
    remoteId = created?.id;
    if (!remoteId) throw new Error(created?.error || '服务商没有返回任务 ID');
    if (!Q.setRemote.run(remoteId, Date.now(), Number(created?.progress) || 0, job.id).changes) return;
    console.log(`[aivideo] ${job.id} 已提交（${job.model} / ${body.resolution} / ${body.duration}s）→ ${remoteId}`);
    // 某些模型同步返回结果
    if (created.status === 'succeeded' && created.results?.[0]?.url) {
      return finish(job, created);
    }
  }

  // 2) 轮询
  const deadline = (job.started_at || Date.now()) + cfg.timeoutMs;
  let retries = 0;
  for (;;) {
    if (Date.now() > deadline) throw new Error(`任务超时（${Math.round(cfg.timeoutMs / 60000)} 分钟），服务商侧会自动退款`);
    const cur = Q.get.get(job.id);
    if (!cur || cur.status === 'canceled') return;   // 用户取消
    await sleep(cfg.pollMs);
    if (Q.get.get(job.id)?.status !== 'running') return;
    let r;
    try {
      r = await getJson(`${apiBase()}/v1/api/result?id=${encodeURIComponent(remoteId)}`);
      retries = 0;
    } catch (err) {
      if (++retries > 3 || (err.status < 500 && err.status !== 429)) throw err;
      continue;
    }
    if (Q.get.get(job.id)?.status !== 'running') return;
    const st = String(r.status || '');
    const progress = Math.min(99, Math.max(0, Number(r.progress) || 0));
    if (st === 'succeeded') {
      return finish(job, r);
    }
    if (st === 'failed' || st === 'violation') {
      throw Object.assign(new Error(r.error || (st === 'violation' ? '内容被判违规' : '生成失败')), { status: 502 });
    }
    Q.setProgress.run(progress, 'running', job.id);
  }
}

async function tick() {
  if (state.busy) return;
  const next = Q.running.get() || Q.nextQueued.get();
  if (!next || !settings.getAiVideo().enabled) return;
  if (next.status === 'running' && !next.remote_id) {
    Q.setFail.run('failed', '提交结果未知，请核对服务商记录后再重试', Date.now(), next.id);
    return;
  }
  if (next.status === 'queued' && !Q.claim.run(Date.now(), next.id).changes) return;
  startJob(next);
}

/* ---------------- 对外 ---------------- */
function enqueue({ model, prompt, params, createdBy, sourceType = 'manual', sourceId = null }) {
  const cfg = settings.getAiVideo();
  if (!cfg.enabled) throw Object.assign(new Error('AI 视频功能已在设置里关闭'), { status: 400 });
  if (!cfg.apiKey) throw Object.assign(new Error('还没有配置 grsai API Key（系统设置 → AI 视频）'), { status: 400 });
  if (!MODELS[model]) throw Object.assign(new Error('不支持的模型'), { status: 400 });
  if (!String(prompt || '').trim()) throw Object.assign(new Error('提示词不能为空'), { status: 400 });
  const max = 10;
  if (Q.queueCount().c >= max) throw Object.assign(new Error(`队列已满（最多 ${max} 条），等当前任务完成再提`), { status: 429 });

  const id = uuid();
  Q.insert.run({
    id, model, prompt: String(prompt).slice(0, 20000),
    params: JSON.stringify(params || {}),
    created_by: createdBy,
    source_type: sourceType, source_id: sourceId || null,
    created_at: Date.now(),
  });
  setTimeout(() => tick().catch(e => console.warn('[aivideo] 队列异常', e.message)), 50);
  return shape(Q.get.get(id));
}

function cancel(id) {
  const row = Q.get.get(id);
  if (!row) throw Object.assign(new Error('任务不存在'), { status: 404 });
  if (row.status === 'queued' || row.status === 'running') Q.setCanceled.run(Date.now(), id);
  return shape(Q.get.get(id));
}

/** 删除历史成片：DB 记录 + 成片 + 封面 + NAS 副本（任务还在跑的先拒绝） */
function remove(id) {
  const row = Q.get.get(id);
  if (!row) throw Object.assign(new Error('任务不存在'), { status: 404 });
  if (row.status === 'queued' || row.status === 'running') {
    throw Object.assign(new Error('任务还在队列里，先取消再删除'), { status: 400 });
  }

  const targets = new Set();
  for (const rel of [row.result_path, row.cover_path]) {
    const abs = jobFileAbs(rel);
    if (abs) targets.add(abs);
  }
  if (row.save_path) {
    // NAS 可浏览副本在 dataDir 下（exports/ai-video/…）
    targets.add(path.join(config.dataDir, row.save_path));
    const nas = settings.getAiVideo().nasDataPath;
    if (nas) targets.add(path.join(nas, row.save_path));
  }

  const removed = [];
  const failed = [];
  for (const abs of targets) {
    try {
      if (fs.existsSync(abs)) { fs.unlinkSync(abs); removed.push(abs); }
    } catch (e) {
      failed.push(`${abs}: ${e.message}`);
    }
  }

  db.prepare('DELETE FROM ai_downloads WHERE job_id = ?').run(id);
  db.prepare('DELETE FROM ai_video_jobs WHERE id = ?').run(id);
  console.log(`[aivideo] ${id} 已删除（文件 ${removed.length} 个${failed.length ? `，失败 ${failed.length}` : ''}）`);
  return { ok: true, id, removedFiles: removed.length, failed };
}

function list(limit = 30) {
  return Q.list.all(Math.min(100, Math.max(1, limit))).map(shape);
}

function snapshot() {
  const running = Q.running.all().map(shape);
  return { busy: state.busy, running: running[0] || null, queued: Q.queueCount().c, lastError: state.lastError };
}

/** 启动恢复：running 继续轮询，避免重复提交未确认的任务 */
function recoverStale() {
  for (const row of Q.running.all()) {
    if (!row.remote_id) {
      Q.setFail.run("failed", "提交时服务中断，请核对服务商记录后再重试", Date.now(), row.id);
      console.log(`[aivideo] ${row.id} 提交结果未知，暂停重提`);
    } else {
      console.log(`[aivideo] ${row.id} 恢复轮询（${row.remote_id}）`);
      // 由 tick 逐个恢复，避免并行接管多个任务。
    }
  }
  setTimeout(() => tick().catch(e => console.warn('[aivideo] 队列异常', e.message)), 1000);
}

function start() {
  const cfg = settings.getAiVideo();
  if (!cfg.enabled) {
    console.log('[aivideo] 已通过设置关闭');
    return;
  }
  recoverStale();
  const timer = setInterval(() => tick().catch(e => console.warn('[aivideo] 队列异常', e.message)), 3000);
  timer.unref?.();
  console.log('[aivideo] 单条队列启动');
}

module.exports = { MODELS, enqueue, cancel, remove, list, snapshot, start, tick, state, shape, jobFileAbs };
