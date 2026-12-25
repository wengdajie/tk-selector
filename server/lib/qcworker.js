'use strict';
/**
 * 体检队列：入库时不阻塞上传，后台顺序处理 pending 的素材。
 * 一次处理 2 条，避免群晖这种低功耗 CPU 被占满。
 */
const path = require('path');
const fs = require('fs');
const db = require('../db');
const config = require('../config');
const qc = require('./qc');
const phash = require('./phash');
const { withWriteRetry } = require('./dbwrite');
const { logTaskError } = require('./errlog');

const state = { running: false, lastRunAt: null, pending: 0, lastError: null };

const pickPending = db.prepare(
  "SELECT * FROM videos WHERE qc_status = 'pending' AND space = 'daily' AND meta_failed = 0 ORDER BY created_at DESC LIMIT 2"
);
const countPending = db.prepare("SELECT COUNT(*) c FROM videos WHERE qc_status = 'pending' AND space = 'daily'");

/* ---------- 历史失败自动补检（v1.28.0；v1.29.0 放宽候选）----------
 * 旧版 timeout 浮点 bug 让 15–75 秒的视频体检全部 failed（v1.27.0 已修）；同期还有少量
 * 整数时长视频因瞬时资源不足失败。为免人工分批重跑、也不遗漏这些零散失败，
 * 体检队列在空闲 + 夜间低峰 + 隔一段时间，自动把一条 15–75 秒的失败记录放回 pending 再检一次
 * （v1.29.0 起不再要求 duration*4000 非整数）。
 * 只补检一次（qc_retries 递增），再失败就停在 failed，不会循环占用 CPU；白天不跑，不抢交互链路。
 */
const RETRY_GAP_MS = Math.max(60_000, Number(process.env.QC_RETRY_GAP_MS) || 5 * 60 * 1000);
const RETRY_START_HOUR = Number.isFinite(Number(process.env.QC_RETRY_START_HOUR))
  ? Number(process.env.QC_RETRY_START_HOUR) : 0;
const RETRY_END_HOUR = Number.isFinite(Number(process.env.QC_RETRY_END_HOUR))
  ? Number(process.env.QC_RETRY_END_HOUR) : 7;

const pickRetryStmt = db.prepare(`
  SELECT id FROM videos
  WHERE space = 'daily' AND qc_status = 'failed' AND meta_failed = 0
    AND qc_retries = 0 AND qc_flags = 'qcfailed'
    AND duration > 15 AND duration < 75
  ORDER BY created_at DESC LIMIT 1
`);
const requeueStmt = db.prepare(`
  UPDATE videos SET qc_status = 'pending', qc_flags = '', qc_score = NULL, qc_retries = qc_retries + 1
  WHERE id = ? AND qc_status = 'failed'
`);
const getRetryMeta = db.prepare("SELECT v FROM meta WHERE k = 'qc_retry_at'");
const setRetryMeta = db.prepare(
  "INSERT INTO meta (k, v) VALUES ('qc_retry_at', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v"
);

function inRetryWindow(now = Date.now()) {
  const h = new Date(now).getHours();
  return RETRY_START_HOUR <= RETRY_END_HOUR
    ? h >= RETRY_START_HOUR && h < RETRY_END_HOUR
    : h >= RETRY_START_HOUR || h < RETRY_END_HOUR;   // 跨零点窗口，如 23→6
}

/** 队列空闲时尝试补检一条历史失败记录；返回 { requeued, reason?, id? } */
function maybeAutoRetry(now = Date.now()) {
  if (String(process.env.QC_RETRY_ENABLED || '1') === '0') return { requeued: false, reason: 'disabled' };
  if (state.running) return { requeued: false, reason: 'busy' };
  if (countPending.get().c > 0) return { requeued: false, reason: 'pending' };
  if (!inRetryWindow(now)) return { requeued: false, reason: 'window' };
  const last = Number(getRetryMeta.get()?.v) || 0;
  if (last && now - last < RETRY_GAP_MS) return { requeued: false, reason: 'gap' };
  const row = pickRetryStmt.get();
  if (!row) return { requeued: false, reason: 'empty' };
  withWriteRetry(() => requeueStmt.run(row.id));
  withWriteRetry(() => setRetryMeta.run(now));
  console.log('[qc] 自动补检历史失败素材', row.id);
  return { requeued: true, id: row.id };
}

const updateOk = db.prepare(`
  UPDATE videos SET qc_status='done', qc_flags=@flags, qc_score=@score, lufs=@lufs, peak_db=@peak,
    black_pct=@black, freeze_pct=@freeze, crop=@crop, codec=COALESCE(codec,@codec),
    pix_fmt=COALESCE(pix_fmt,@pixFmt), fps=COALESCE(fps,@fps), has_audio=@hasAudio,
    phash=@phash, sim_of=@simOf, sim_dist=@simDist
  WHERE id=@id
`);
const updateFail = db.prepare("UPDATE videos SET qc_status='failed', qc_flags='qcfailed' WHERE id=?");
const failQc = id => withWriteRetry(() => updateFail.run(id));

/** 找相似素材：时长接近 + 至少 2 帧命中 + 最小距离 */
function findSimilar(v, hashes) {
  if (!hashes.length) return { simOf: null, simDist: null };
  const duration = Number(v.duration) || 0;
  const tol = Math.max(1, duration * 0.05);
  const rows = db.prepare(
    "SELECT id, duration, phash FROM videos WHERE id <> ? AND phash IS NOT NULL AND phash <> '' AND duration BETWEEN ? AND ?"
  ).iterate(v.id, duration - tol, duration + tol);
  let best = null;
  for (const r of rows) {
    const other = phash.parseHashes(r.phash);
    if (phash.matchCount(hashes, other, 8) < Math.min(2, hashes.length)) continue;
    const dist = phash.bestDistance(hashes, other);
    if (dist > 6) continue;
    if (!best || dist < best.dist) best = { id: r.id, dist };
  }
  return { simOf: best?.id || null, simDist: best?.dist ?? null };
}

async function processOne(v) {
  // 元数据抽取失败（meta_failed）的素材不跑体检：空 duration/codec 会让后续解码白耗 CPU 且反复失败
  if (v.meta_failed) { failQc(v.id); return; }
  const abs = path.join(config.mediaDir, v.file_path);
  if (!fs.existsSync(abs)) { failQc(v.id); return; }

  const meta = {
    duration: v.duration, width: v.width, height: v.height,
    codec: v.codec, bitrate: v.bitrate, videoBitrate: v.bitrate,
    hasAudio: v.has_audio !== 0,
  };

  const r = await qc.analyze(abs, meta);
  if (!r.ok) { failQc(v.id); return; }

  let hashes = [];
  try {
    hashes = [...new Set(await phash.videoHashes(abs, v.duration))];
  } catch (e) {
    logTaskError('qc', e, `phash ${v.id}`);
  }
  const sim = findSimilar(v, hashes);

  withWriteRetry(() => updateOk.run({
    id: v.id,
    flags: r.flags.join(','),
    score: r.score,
    lufs: r.lufs,
    peak: r.peak,
    black: r.blackPct,
    freeze: r.freezePct,
    crop: r.crop ? `${r.crop.w}x${r.crop.h}` : null,
    codec: meta.codec || null,
    pixFmt: null,
    fps: null,
    hasAudio: meta.hasAudio ? 1 : 0,
    phash: hashes.join(',') || null,
    simOf: sim.simOf,
    simDist: sim.simDist,
  }));
}

async function tick() {
  if (state.running || process.env.QC_ENABLED === '0') return;
  state.running = true;
  try {
    const rows = pickPending.all();
    for (const v of rows) {
      try { await processOne(v); } catch (e) {
        state.lastError = String(e.message).slice(0, 200);
        logTaskError('qc', e, v.id);
        try { failQc(v.id); } catch (e2) { logTaskError('qc', e2, `标记失败 ${v.id}`); }
      }
    }
    state.lastRunAt = Date.now();
  } finally {
    state.running = false;
    state.pending = countPending.get().c;
  }
}

/** 单条立即体检（详情页按钮用） */
async function runOne(id) {
  const v = db.prepare('SELECT * FROM videos WHERE id = ?').get(id);
  if (!v) return { ok: false, error: '素材不存在' };
  await processOne(v);
  return { ok: true, video: db.prepare('SELECT * FROM videos WHERE id = ?').get(id) };
}

let timer = null;
function start() {
  if (String(process.env.QC_ENABLED || '1') === '0') {
    console.log('[qc] 已通过 QC_ENABLED=0 关闭');
    return;
  }
  state.pending = countPending.get().c;
  console.log(`[qc] 体检队列启动，待处理 ${state.pending} 条`);
  const safeTick = () => tick().catch(e => logTaskError('qc', e, '队列异常'));
  if (state.pending > 0) setTimeout(safeTick, 3000);
  timer = setInterval(() => {
    safeTick();
    // tick 同步置 state.running=true，所以「队列空闲」时这里才会真正补检，不会和正常体检叠加
    try {
      const r = maybeAutoRetry();
      if (r.requeued) setTimeout(safeTick, 3000);
    } catch (e) { logTaskError('qc', e, '自动补检'); }
  }, 20_000);
  timer.unref?.();
}

function stop() { if (timer) clearInterval(timer); timer = null; }

module.exports = { start, stop, tick, runOne, state, maybeAutoRetry, inRetryWindow };
