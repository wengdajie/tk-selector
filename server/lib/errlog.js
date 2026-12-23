'use strict';
/**
 * 后台任务错误落盘（data/logs/errors.log）+ 滑动窗口告警。
 *
 * 以前 qc / proxy / scan / reconcile 失败只 console.warn，容器日志轮转（10MB×3）后
 * 这些故障就查不到了；crash.log 只接 uncaughtException，后台任务被 catch 的错误完全没痕迹。
 * 这里统一写文件（256KB 轮转留后 128KB），同一 tag 5 分钟内失败 ≥5 次打一条 [ALERT]。
 */
const fs = require('fs');
const path = require('path');
const config = require('../config');

const dir = path.join(config.dataDir, 'logs');
const file = path.join(dir, 'errors.log');
const MAX_BYTES = 256 * 1024;
const KEEP_BYTES = 128 * 1024;
const WINDOW_MS = 5 * 60 * 1000;
const THRESHOLD = 5;

const marks = new Map();   // tag -> { at: number[], alertedAt: number }

function rotateIfNeeded() {
  try {
    if (fs.statSync(file).size <= MAX_BYTES) return;
    const buf = fs.readFileSync(file);
    fs.writeFileSync(file, buf.subarray(Math.max(0, buf.length - KEEP_BYTES)));
  } catch { /* 日志轮转失败不影响业务 */ }
}

function append(line) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(file, line);
    rotateIfNeeded();
  } catch { /* 日志失败不影响业务 */ }
}

/**
 * 记录一条后台任务错误；同一 tag 短时间反复失败时追加 [ALERT]。
 * @param {string} tag   模块名，如 qc / proxy / scan / reconcile / notify
 * @param {Error|string} err
 * @param {string} [extra] 额外上下文（任务 id / 文件名等）
 */
function logTaskError(tag, err, extra = '') {
  const name = String(tag || 'task');
  const message = String(err?.message || err || 'unknown');
  const stack = String(err?.stack || message);
  const iso = new Date().toISOString();
  append(`[${iso}] [${name}]${extra ? ' ' + extra + ' ·' : ''} ${stack}\n`);
  console.warn(`[${name}]`, extra || '', message.slice(0, 200));

  try {
    const now = Date.now();
    const rec = marks.get(name) || { at: [], alertedAt: 0 };
    rec.at = rec.at.filter(t => now - t < WINDOW_MS);
    rec.at.push(now);
    if (rec.at.length >= THRESHOLD && now - rec.alertedAt > WINDOW_MS) {
      rec.alertedAt = now;
      const mins = Math.round(WINDOW_MS / 60000);
      append(`[${iso}] [ALERT] [${name}] ${mins} 分钟内失败 ${rec.at.length} 次，请查看 ${file}\n`);
      console.warn(`[${name}] 告警：${mins} 分钟内失败 ${rec.at.length} 次，详见 ${file}`);
    }
    marks.set(name, rec);
  } catch { /* ignore */ }
}

module.exports = { logTaskError, file };
