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

/**
 * 创建带优先级的并发槽（高优先级先拿名额，低优先级只排在后头）。
 * 高优先级：播放转码、缩略图、脚本/AI 视频等交互链路（默认）。
 * 低优先级：后台体检/感知哈希（QC），永远给交互链路让路，避免低配机播放被体检堵死。
 * 同级内保持 FIFO；名额直接交给下一个，避免同时唤醒。
 */
function makeSlot(capacity) {
  let available = capacity;
  const queues = { high: [], low: [] };
  return async function withSlot(work, { priority = 'high' } = {}) {
    if (available) available--;
    else await new Promise(resolve => queues[priority === 'low' ? 'low' : 'high'].push(resolve));
    try { return await work(); }
    finally {
      const next = queues.high.shift() || queues.low.shift();
      if (next) next();
      else available++;
    }
  };
}

// 所有媒体队列共用 FIFO（抽帧/体检/转码/脚本等）
const capacity = Math.min(8, Math.max(1, Math.floor(Number(process.env.MEDIA_CONCURRENCY) || 2)));
const withSlot = makeSlot(capacity);

// ffprobe 元数据抽取单独限流：上传高峰时不会出现几十个 ffprobe 同时起、把低配 NAS 打满
const probeCapacity = Math.min(4, Math.max(1, Math.floor(Number(process.env.PROBE_CONCURRENCY) || 2)));
const withProbeSlot = makeSlot(probeCapacity);

module.exports = { withSlot, withProbeSlot, ffmpegCmd, encodeThreads, niceValue, capacity, probeCapacity, makeSlot };
