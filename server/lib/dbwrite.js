'use strict';
/**
 * SQLite 写重试：低配 NAS 上上传/体检/转码/对账高峰会短时争抢写锁。
 * better-sqlite3 的 busy_timeout 已在 db.js 提到 5s；这里再兜底一层指数退避重试，
 * 避免后台任务因一次 SQLITE_BUSY/LOCKED 就把任务标失败、反复刷屏。
 *
 * 说明：只包裹写操作；busy 重试期间的短暂同步等待放在 Atomics.wait 上，
 * 阻塞时间短（60/120/240/480ms 上限），只在真的发生锁冲突时触发。
 */

function isBusyError(e) {
  const code = String(e?.code || '');
  return code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED'
    || /^SQLITE_(BUSY|LOCKED)/.test(code)
    || /database is locked/i.test(String(e?.message || ''));
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const t = Date.now();
    while (Date.now() - t < ms) { /* fallback busy wait */ }
  }
}

/**
 * 同步执行 fn，遇到 SQLITE_BUSY/LOCKED 指数退避重试。
 * @param {() => any} fn
 * @param {{ retries?: number, baseMs?: number }} [opts]
 */
function withWriteRetry(fn, { retries = 3, baseMs = 60 } = {}) {
  let attempt = 0;
  for (;;) {
    try {
      return fn(attempt);
    } catch (e) {
      if (!isBusyError(e) || attempt >= retries) throw e;
      const wait = Math.min(1000, baseMs * Math.pow(2, attempt));
      attempt++;
      sleepSync(wait);
    }
  }
}

let dbHandle = null;
/** HTTP 请求路径用：锁冲突时只等很短时间就失败/回退，别把单线程请求拖死。 */
function withFastFail(fn, ms = 150) {
  if (!dbHandle) dbHandle = require('../db');
  let prev = 1000;
  try { prev = Number(dbHandle.pragma('busy_timeout', { simple: true })) || 1000; } catch { /* ignore */ }
  try { dbHandle.pragma(`busy_timeout = ${Math.max(1, Math.round(ms))}`); } catch { /* ignore */ }
  try {
    return fn();
  } finally {
    try { dbHandle.pragma(`busy_timeout = ${prev}`); } catch { /* ignore */ }
  }
}

module.exports = { withWriteRetry, withFastFail, isBusyError };
