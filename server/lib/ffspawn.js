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
  const threads = withThreads ? encodeThreads() : 0;
  if (threads > 0 && !args.includes('-threads')) args.push('-threads', String(threads));
  const nice = niceValue();
  if (nice !== null) return { file: 'nice', args: ['-n', String(nice), config.ffmpegPath, ...args] };
  return { file: config.ffmpegPath, args };
}

module.exports = { ffmpegCmd, encodeThreads, niceValue };
