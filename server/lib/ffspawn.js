'use strict';
/**
 * ffmpeg 启动统一入口：低配 NAS 资源优化。
 *
 * - FFMPEG_NICE=10   → 所有 ffmpeg 子进程以低优先级运行（nice），DSM / 其他服务不被抢 CPU
 * - FFMPEG_THREADS=1 → 限制编码线程数，避免 libx264 默认线程=核数吃满整机
 *   （没设 FFMPEG_THREADS 时自适应：≤4 核的机器默认 1 线程，多核机器不限制）
 *
 * 只在设置了 FFMPEG_NICE 时才加 nice 前缀；Windows 本地开发/回归环境没有 nice，
 * 不设该变量即完全无感。
 */
const os = require('os');
const config = require('../config');

const niceValue = () => {
  const n = Number(process.env.FFMPEG_NICE);
  return Number.isFinite(n) && n > 0 ? Math.min(19, Math.round(n)) : null;
};

/** 编码线程数：0 表示交给 ffmpeg 默认（auto） */
function encodeThreads() {
  const t = Number(process.env.FFMPEG_THREADS);
  if (Number.isFinite(t) && t > 0) return Math.round(t);
  return os.cpus().length <= 4 ? 1 : 0;
}

/**
 * 包装一次 ffmpeg 调用的启动参数。
 * 返回 { file, args }：file 是可执行名（nice 或 ffmpeg），args 已带好前缀与线程参数。
 * withThreads=false 用于短促调用（抽 1 帧），长解码/编码默认带上线程上限。
 */
function ffmpegCmd(argv, { withThreads = true } = {}) {
  const args = [...argv];
  const threads = encodeThreads();
  if (threads && !args.includes('-threads')) {
    // 输入与输出选项分别作用于解码和编码，文件名后的选项会被忽略。
    args.unshift('-filter_threads', String(threads), '-threads', String(threads));
    if (withThreads) args.splice(-1, 0, '-threads', String(threads));
  }
  const nice = niceValue();
  if (nice !== null) return { file: 'nice', args: ['-n', String(nice), config.ffmpegPath, ...args] };
  return { file: config.ffmpegPath, args };
}

// 所有媒体队列共用 FIFO。直接把释放的名额交给下一项，避免同时唤醒。
const capacity = Math.min(8, Math.max(1, Math.floor(Number(process.env.MEDIA_CONCURRENCY) || 2)));
let available = capacity;
const waiting = [];
async function withSlot(work) {
  if (available) available--;
  else await new Promise(resolve => waiting.push(resolve));
  try { return await work(); }
  finally {
    if (waiting.length) waiting.shift()();
    else available++;
  }
}

module.exports = { withSlot, ffmpegCmd, encodeThreads, niceValue };
