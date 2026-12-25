'use strict';
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('../config');
const ffspawn = require('./ffspawn');

const VIDEO_EXT = new Set(['.mp4', '.mov', '.m4v', '.webm', '.mkv', '.avi', '.mpg', '.mpeg', '.flv', '.wmv', '.3gp', '.ts']);

const run = (bin, args, timeout = 60_000) =>
  new Promise((resolve, reject) => {
    execFile(bin, args, { timeout, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      if (err) return reject(Object.assign(err, { stderr }));
      resolve(stdout);
    });
  });

let ffmpegWarned = false;

/**
 * 读取视频元数据；失败返回 null（不阻断入库，前端显示为未知时长）。
 * 走独立 probe 并发槽 + 失败重试 1 次：批量上传时 ffprobe 偶发超时/资源不足，
 * 直接放弃会把元数据置空，并触发后续无效的体检/转码。
 */
async function probe(file, { priority = 'high' } = {}) {
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const out = await ffspawn.withProbeSlot(() => run(config.ffprobePath, [
        '-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file,
      ], 30_000), { priority });
      const j = JSON.parse(out);
      const v = (j.streams || []).find(s => s.codec_type === 'video') || {};
      const a = (j.streams || []).find(s => s.codec_type === 'audio');
      const duration = Number(j.format?.duration || v.duration || 0);
      // 帧率可能是 "30000/1001" 这种分数
      let fps = 0;
      const fpsRaw = v.avg_frame_rate && v.avg_frame_rate !== '0/0' ? v.avg_frame_rate : v.r_frame_rate;
      if (fpsRaw && String(fpsRaw).includes('/')) {
        const [n, d] = String(fpsRaw).split('/').map(Number);
        fps = d ? n / d : 0;
      } else {
        fps = Number(fpsRaw) || 0;
      }
      return {
        duration: Number.isFinite(duration) ? duration : 0,
        width: Number(v.width || 0),
        height: Number(v.height || 0),
        codec: v.codec_name || '',
        pixFmt: v.pix_fmt || '',
        fps: Number.isFinite(fps) ? Number(fps.toFixed(3)) : 0,
        bitrate: Number(j.format?.bit_rate || 0),
        videoBitrate: Number(v.bit_rate || 0),
        hasAudio: !!a,
      };
    } catch (e) {
      lastErr = e;
      if (attempt === 0) await new Promise(r => setTimeout(r, 800));
    }
  }
  const detail = String(lastErr?.stderr || lastErr?.message || '').trim().split('\n').slice(-2).join(' | ');
  console.warn('[media] ffprobe 失败（重试后），元数据降级为空:', path.basename(file), detail.slice(0, 200));
  return null;
}

/** 抽一帧做封面，返回相对 mediaDir 的路径或 null */
async function thumbnail(file, outAbs, duration = 0) {
  const seek = duration > 3 ? Math.min(2, duration * 0.15) : 0;
  const args = [
    '-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
    ...(seek > 0 ? ['-ss', String(seek.toFixed(2))] : []),
    '-i', file,
    '-frames:v', '1',
    // 缩放滤镜用 bicubic：lanczos 在低配 NAS（2 核 + 高负载）上实测慢 18 倍
    // （同一条 576x1024 视频抽帧：lanczos 9.14s / bicubic 0.50s），720 宽小图肉眼无差别
    '-vf', 'scale=720:-2:flags=bicubic',
    '-q:v', '4',
    outAbs,
  ];
  try {
    const { file: bin, args: ffArgs } = ffspawn.ffmpegCmd(args, { withThreads: false });
    await ffspawn.withSlot(() => run(bin, ffArgs, 45_000));
    if (!fs.existsSync(outAbs) || fs.statSync(outAbs).size === 0) throw new Error('thumbnail empty');
    return outAbs;
  } catch (e) {
    if (!ffmpegWarned) {
      ffmpegWarned = true;
      console.warn('[media] ffmpeg 抽帧失败（封面将使用占位图）:', String(e.message).slice(0, 160));
    }
    try { fs.unlinkSync(outAbs); } catch { /* ignore */ }
    return null;
  }
}

/** 文件指纹：大小 + 首尾各 1MB 的 md5，跨次复制也能识别同一素材 */
async function fingerprint(file) {
  const size = (await fs.promises.stat(file)).size;
  const hash = crypto.createHash('md5').update(String(size));
  const fh = await fs.promises.open(file, 'r');
  try {
    const chunk = Math.min(1024 * 1024, size);
    const head = Buffer.alloc(chunk);
    await fh.read(head, 0, chunk, 0);
    hash.update(head);
    if (size > chunk * 2) {
      const tail = Buffer.alloc(chunk);
      await fh.read(tail, 0, chunk, size - chunk);
      hash.update(tail);
    }
  } finally {
    await fh.close();
  }
  return hash.digest('hex');
}

function isVideoFile(name) {
  return VIDEO_EXT.has(path.extname(name).toLowerCase());
}

function mimeOf(name) {
  const ext = path.extname(name).toLowerCase();
  const map = {
    '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime',
    '.webm': 'video/webm', '.mkv': 'video/x-matroska', '.avi': 'video/x-msvideo',
  };
  return map[ext] || 'video/mp4';
}

module.exports = { probe, thumbnail, fingerprint, isVideoFile, mimeOf, run, VIDEO_EXT };
