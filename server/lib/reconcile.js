'use strict';
/**
 * 启动对账：校验媒体文件与数据库记录，修复历史上「DB 改了但文件没搬」的残留。
 * 只做有把握的自动修复（目标文件唯一且大小一致）；其余只记录缺失，绝不删文件。
 *
 * v1.27.0：改为分页异步（按 id 游标 + 每批让出事件循环），不再在启动时同步阻塞全量扫描；
 * 日志按摘要输出（明细最多 20 条），避免 10 万级素材时刷出十几 MB stderr。
 */
const fs = require('fs');
const path = require('path');
const db = require('../db');
const config = require('../config');
const { withWriteRetry } = require('./dbwrite');
const { logTaskError } = require('./errlog');

const DEFAULT_CHUNK = 500;
const DETAIL_LIMIT = 20;
const yieldLoop = () => new Promise(resolve => setImmediate(resolve));

/**
 * @param {{ chunkSize?: number, logDetails?: boolean }} opts
 * @returns {Promise<{checked:number, fixed:number, missing:string[], orphans:string[], durationMs:number}>}
 */
async function reconcileMedia({ chunkSize = DEFAULT_CHUNK, logDetails = true } = {}) {
  const ROOT = path.resolve(config.mediaDir);
  const started = Date.now();
  const report = { checked: 0, fixed: 0, missing: [], orphans: [], durationMs: 0 };
  const known = new Set();
  const details = [];

  const selectPage = db.prepare(
    'SELECT id, space, file_path, shoot_date, size, qc_status FROM videos WHERE id > ? ORDER BY id LIMIT ?'
  );
  const updateFix = db.prepare('UPDATE videos SET space=?, file_path=?, qc_status=? WHERE id=?');

  let lastId = '';
  for (;;) {
    const rows = selectPage.all(lastId, chunkSize);
    if (!rows.length) break;
    lastId = rows[rows.length - 1].id;

    for (const v of rows) {
      report.checked++;
      if (!v.file_path) continue;
      const rel = String(v.file_path).split('\\').join('/');
      known.add(path.basename(rel));
      let abs;
      try { abs = path.resolve(ROOT, rel); } catch { continue; }
      if (abs.startsWith(ROOT + path.sep) && fs.existsSync(abs)) continue;

      const base = path.basename(rel);
      const candidates = [];
      for (const sp of ['daily', 'library']) {
        const p = path.join(ROOT, sp, v.shoot_date || '', base);
        try {
          if (fs.existsSync(p) && Number(fs.statSync(p).size) === Number(v.size)) {
            candidates.push({ p, space: sp, rel: `${sp}/${v.shoot_date}/${base}` });
          }
        } catch { /* ignore */ }
      }
      if (candidates.length === 1) {
        const c = candidates[0];
        try {
          const dailyStatus = v.qc_status === 'skipped' ? 'pending' : v.qc_status;
          withWriteRetry(() => updateFix.run(c.space, c.rel, c.space === 'library' ? 'skipped' : dailyStatus, v.id));
        } catch (err) {
          logTaskError('reconcile', err, `修复失败 ${v.id}`);
          report.missing.push(v.id);
          if (details.length < DETAIL_LIMIT) details.push(`[reconcile] 修复失败 ${v.id}: ${rel}`);
          continue;
        }
        report.fixed++;
        if (details.length < DETAIL_LIMIT) details.push(`[reconcile] 已修复 ${v.id}: ${rel} -> ${c.rel}`);
      } else {
        report.missing.push(v.id);
        if (details.length < DETAIL_LIMIT) {
          details.push(`[reconcile] 原片缺失 ${v.id}: ${rel}（候选 ${candidates.length} 个，需人工确认）`);
        }
      }
    }
    // 只有还有更多数据时才让出事件循环；小库（< 一批）保持启动即完成，兼容既有启动行为
    if (rows.length === chunkSize) await yieldLoop();
  }

  // 孤儿文件只报告不处理：可能是历史 -movedN 副本，删除必须由人确认
  let scannedDirs = 0;
  for (const sp of ['daily', 'library']) {
    const dir = path.join(ROOT, sp);
    let dates = [];
    try { dates = fs.readdirSync(dir); } catch { continue; }
    for (const date of dates) {
      const d = path.join(dir, date);
      let files = [];
      try { files = fs.readdirSync(d); } catch { continue; }
      for (const f of files) {
        if (known.has(f)) continue;
        report.orphans.push(`${sp}/${date}/${f}`);
        if (details.length < DETAIL_LIMIT) details.push(`[reconcile] 未关联文件 ${sp}/${date}/${f}`);
      }
      scannedDirs++;
      if (scannedDirs % 50 === 0) await yieldLoop();
    }
  }

  report.durationMs = Date.now() - started;
  if (report.fixed || report.missing.length || report.orphans.length) {
    console.warn(`[reconcile] 对账完成：检查 ${report.checked}，修复 ${report.fixed}，缺失 ${report.missing.length}，` +
      `未关联 ${report.orphans.length}（${report.durationMs}ms）`);
    if (logDetails) {
      for (const line of details) console.warn(line);
      const shown = details.length;
      const total = report.fixed + report.missing.length + report.orphans.length;
      if (total > shown) console.warn(`[reconcile] 其余 ${total - shown} 条明细已省略（总缺失 ${report.missing.length} / 未关联 ${report.orphans.length}）`);
    }
  } else {
    console.log(`[reconcile] 对账完成：检查 ${report.checked}，未发现异常（${report.durationMs}ms）`);
  }
  return report;
}

module.exports = { reconcileMedia };
