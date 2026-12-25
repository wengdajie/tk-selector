'use strict';
/**
 * 历史素材元数据修复（v1.29.0）
 *
 * 背景：早期版本 ffprobe 在批量上传高峰偶发失败，入库时把 duration/width/height/codec 等置空
 * 且没有 meta_failed 标记（v1.26.1 才有），留下约 6% 的「零时长」素材（时长未知、体检口径失真）。
 * 这里在夜间低峰按节流逐个重新 ffprobe：成功就补全元数据并把体检重新排回 pending（只重排一次），
 * 失败则标 meta_failed=1（与 v1.26.1 之后的入库语义一致，不再被反复挑选）。
 *
 * 用独立 probe 并发槽的低优先级：不会和上传高峰的 ffprobe 抢名额。
 * 配置：META_REPAIR_ENABLED（默认 1）、META_REPAIR_GAP_MS（默认 5 分钟，最小 60s）、
 *       META_REPAIR_START_HOUR（默认 0）、META_REPAIR_END_HOUR（默认 7）。
 */
const path = require('path');
const fs = require('fs');
const db = require('../db');
const config = require('../config');
const media = require('./media');
const { withWriteRetry } = require('./dbwrite');
const { logTaskError } = require('./errlog');

const GAP_MS = Math.max(60_000, Number(process.env.META_REPAIR_GAP_MS) || 5 * 60 * 1000);
const START_HOUR = Number.isFinite(Number(process.env.META_REPAIR_START_HOUR))
  ? Number(process.env.META_REPAIR_START_HOUR) : 0;
const END_HOUR = Number.isFinite(Number(process.env.META_REPAIR_END_HOUR))
  ? Number(process.env.META_REPAIR_END_HOUR) : 7;

const pickBroken = db.prepare(`
  SELECT id, file_path FROM videos
  WHERE space = 'daily' AND (duration IS NULL OR duration = 0) AND COALESCE(meta_failed, 0) = 0
  ORDER BY created_at DESC LIMIT 1
`);
const updateRepaired = db.prepare(`
  UPDATE videos SET duration=@duration, width=@width, height=@height,
    codec=@codec, pix_fmt=@pix_fmt, fps=@fps, has_audio=@has_audio,
    qc_status='pending', qc_flags='', qc_score=NULL, qc_retries=qc_retries+1
  WHERE id=@id
`);
const markFailed = db.prepare('UPDATE videos SET meta_failed = 1 WHERE id = ?');
const getMetaStmt = db.prepare("SELECT v FROM meta WHERE k = 'meta_repair_at'");
const setMetaStmt = db.prepare(
  "INSERT INTO meta (k, v) VALUES ('meta_repair_at', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v"
);

function inWindow(now = Date.now()) {
  const h = new Date(now).getHours();
  return START_HOUR <= END_HOUR
    ? h >= START_HOUR && h < END_HOUR
    : h >= START_HOUR || h < END_HOUR;
}

/** 尝试修复一条零时长素材元数据；返回 { repaired, id?, reason?, duration? } */
async function maybeRepair(now = Date.now()) {
  if (String(process.env.META_REPAIR_ENABLED || '1') === '0') return { repaired: false, reason: 'disabled' };
  if (!inWindow(now)) return { repaired: false, reason: 'window' };
  const last = Number(getMetaStmt.get()?.v) || 0;
  if (last && now - last < GAP_MS) return { repaired: false, reason: 'gap' };
  const row = pickBroken.get();
  if (!row) return { repaired: false, reason: 'empty' };

  const abs = path.join(config.mediaDir, row.file_path);
  if (!fs.existsSync(abs)) {
    withWriteRetry(() => markFailed.run(row.id));
    withWriteRetry(() => setMetaStmt.run(now));
    console.log('[metarepair] 文件缺失，标记 meta_failed', row.id);
    return { repaired: false, id: row.id, reason: 'missing' };
  }

  let meta = null;
  try { meta = await media.probe(abs, { priority: 'low' }); } catch (e) { logTaskError('metarepair', e, row.id); }
  if (!meta || !(Number(meta.duration) > 0)) {
    withWriteRetry(() => markFailed.run(row.id));
    withWriteRetry(() => setMetaStmt.run(now));
    console.log('[metarepair] 元数据仍解析失败，标记 meta_failed', row.id);
    return { repaired: false, id: row.id, reason: 'probe_failed' };
  }

  withWriteRetry(() => updateRepaired.run({
    id: row.id,
    duration: meta.duration,
    width: meta.width || 0,
    height: meta.height || 0,
    codec: meta.codec || null,
    pix_fmt: meta.pixFmt || null,
    fps: meta.fps || null,
    has_audio: meta.hasAudio ? 1 : 0,
  }));
  withWriteRetry(() => setMetaStmt.run(now));
  console.log('[metarepair] 修复历史素材元数据', row.id, `duration=${Number(meta.duration).toFixed(2)}s`, `codec=${meta.codec || '?'}`);
  return { repaired: true, id: row.id, duration: meta.duration };
}

let timer = null;
function start() {
  if (String(process.env.META_REPAIR_ENABLED || '1') === '0') {
    console.log('[metarepair] 已通过 META_REPAIR_ENABLED=0 关闭');
    return;
  }
  const broken = db.prepare(
    "SELECT COUNT(*) c FROM videos WHERE space='daily' AND (duration IS NULL OR duration=0) AND COALESCE(meta_failed,0)=0"
  ).get().c;
  if (!broken) return;
  console.log(`[metarepair] 历史零时长素材 ${broken} 条，夜间低峰逐个重抽元数据（间隔 ${Math.round(GAP_MS / 1000)}s）`);
  timer = setInterval(() => {
    maybeRepair().catch(e => logTaskError('metarepair', e, '定时任务'));
  }, 20_000);
  timer.unref?.();
}

function stop() { if (timer) clearInterval(timer); timer = null; }

module.exports = { maybeRepair, inWindow, start, stop, GAP_MS };
