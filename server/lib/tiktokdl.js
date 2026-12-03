'use strict';
/**
 * TikTok 视频下载通道。
 *
 * 现实约束：NAS 通常在境内，直连 www.tiktok.com 会超时。因此提供两条路：
 *   1) 自定义解析接口（推荐自建）：GET <resolverUrl>，用 {url} 占位符替换成编码后的 TikTok 链接，
 *      返回 JSON，按 data.play / data.url / play / url / video_url 取直链；
 *   2) yt-dlp（如果镜像里装了）：支持 --proxy，适合有代理出口的部署。
 * 两条都不可用时返回 501，前端提示去设置里配置——绝不假装下载成功。
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { Readable } = require('stream');
const config = require('../config');
const settings = require('./settings');
const { safeName } = require('./util');

/** 由榜单条目拼出 TikTok 原视频页地址 */
function pageUrl(v) {
  const id = String(v?.video_id || '');
  const handle = String(v?.belonged_creator_handle || '').replace(/^@/, '');
  return handle
    ? `https://www.tiktok.com/@${handle}/video/${id}`
    : `https://www.tiktok.com/video/${id}`;
}

function ytdlpBin() {
  const cands = [
    config.kalodata.ytdlpPath,
    '/usr/local/bin/yt-dlp',
    '/usr/bin/yt-dlp',
  ].filter(Boolean);
  return cands.find(p => { try { return fs.existsSync(p); } catch { return false; } }) || '';
}

/** 解析接口：兼容几种常见返回结构 */
async function resolveViaApi(url) {
  const cfg = settings.getKalodata();
  if (!cfg.resolverUrl) return '';
  const target = cfg.resolverUrl.includes('{url}')
    ? cfg.resolverUrl.replace('{url}', encodeURIComponent(url))
    : cfg.resolverUrl + encodeURIComponent(url);
  let res;
  try {
    res = await fetch(target, {
      headers: cfg.resolverKey
        ? { 'x-api-key': cfg.resolverKey, authorization: `Bearer ${cfg.resolverKey}` }
        : {},
      signal: AbortSignal.timeout(25000),
    });
  } catch (e) {
    throw Object.assign(new Error(`解析接口不可达：${e.message}`), { status: 502 });
  }
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch {
    throw Object.assign(new Error(`解析接口返回的不是 JSON（HTTP ${res.status}）`), { status: 502 });
  }
  if (!res.ok) {
    throw Object.assign(
      new Error(json?.message || json?.error?.message || `解析接口 HTTP ${res.status}`),
      { status: 502 },
    );
  }
  const play = json?.data?.play
    || json?.data?.hdplay
    || json?.data?.video?.play_addr?.url_list?.[0]
    || json?.data?.url
    || json?.play
    || json?.url
    || json?.video_url
    || json?.data?.downurl;
  if (!play || !/^https?:\/\//.test(String(play))) {
    throw Object.assign(new Error('解析接口没有返回可下载地址（约定字段：data.play / data.url / play / url）'), { status: 502 });
  }
  const coverRaw = json?.data?.cover
    || json?.data?.origin_cover
    || json?.data?.video?.cover?.url_list?.[0]
    || json?.data?.video?.origin_cover?.url_list?.[0]
    || json?.cover
    || json?.thumbnail
    || json?.thumbnail_url
    || '';
  return {
    play: String(play),
    cover: /^https?:\/\//.test(String(coverRaw)) ? String(coverRaw) : '',
  };
}

/** 流式落盘，避免把整条视频读进内存 */
async function fetchToFile(url, dest, timeoutMs = 180000) {
  let res;
  try {
    res = await fetch(url, {
      headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'follow',
    });
  } catch (e) {
    throw Object.assign(new Error(`下载失败：${e.name === 'TimeoutError' ? '超时' : e.message}`), { status: 502 });
  }
  if (!res.ok) throw Object.assign(new Error(`下载失败 HTTP ${res.status}`), { status: 502 });
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  await new Promise((resolve, reject) => {
    const ws = fs.createWriteStream(dest);
    const rs = Readable.fromWeb(res.body);
    rs.on('error', reject);
    ws.on('error', reject);
    ws.on('finish', resolve);
    rs.pipe(ws);
  });
  const size = fs.statSync(dest).size;
  if (!size) throw Object.assign(new Error('下载到的文件是空的'), { status: 502 });
  return size;
}

function runYtdlp(bin, url, dest, proxy) {
  return new Promise((resolve, reject) => {
    const args = [
      '--no-playlist', '--no-warnings', '--no-progress',
      '--restrict-filenames', '--merge-output-format', 'mp4',
      '-f', 'bv*+ba/b', '-o', dest,
    ];
    if (proxy) args.push('--proxy', proxy);
    args.push(url);

    const child = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let errBuf = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      reject(Object.assign(new Error('yt-dlp 下载超时（3 分钟）'), { status: 504 }));
    }, 180000);

    child.stderr.on('data', d => {
      errBuf += d;
      if (errBuf.length > 6000) errBuf = errBuf.slice(-6000);
    });
    child.on('error', e => {
      clearTimeout(timer);
      reject(Object.assign(new Error(`无法启动 yt-dlp：${e.message}`), { status: 500 }));
    });
    child.on('close', code => {
      clearTimeout(timer);
      if (code === 0) return resolve();
      const tail = errBuf.trim().split('\n').filter(Boolean).slice(-2).join(' / ');
      reject(Object.assign(new Error(`yt-dlp 失败（退出码 ${code}）：${tail || '无输出'}`), { status: 502 }));
    });
  });
}

/** 下载到临时文件；调用方负责 cleanup */
async function downloadVideo(video) {
  if (!video?.video_id) throw Object.assign(new Error('缺少 video_id'), { status: 400 });
  const url = pageUrl(video);
  const tmpDir = path.join(config.dataDir, 'tmp');
  fs.mkdirSync(tmpDir, { recursive: true });
  const dest = path.join(tmpDir, `tt-${String(video.video_id).replace(/\W/g, '')}-${Date.now()}.mp4`);
  const cfg = settings.getKalodata();

  // 1) 自建解析接口优先：返回的直链通常也是自建的，NAS 能直连
  if (cfg.resolverUrl) {
    const src = await resolveViaApi(url);
    await fetchToFile(src.play, dest);
    return { file: dest, via: 'resolver' };
  }

  // 2) yt-dlp（有代理配置时才有意义）
  const bin = ytdlpBin();
  if (bin) {
    await runYtdlp(bin, url, dest, cfg.downloadProxy);
    if (!fs.existsSync(dest) || !fs.statSync(dest).size) {
      throw Object.assign(new Error('yt-dlp 没有产出文件'), { status: 502 });
    }
    return { file: dest, via: 'yt-dlp' };
  }

  throw Object.assign(new Error(
    '没有可用的下载通道：NAS 直连 TikTok 不通。请在「系统设置 → TikTok 视频榜单」里配置「视频解析接口」，或给镜像安装 yt-dlp 并填写下载代理。',
  ), { status: 501 });
}

const safeId = id => String(id || '').replace(/[^\w-]/g, '');
const videoCacheDir = path.join(config.dataDir, 'cache', 'rank-video');
const coverCacheDir = path.join(config.dataDir, 'cache', 'rank-cover');

/** 在线播放用的缓存片：同一视频 2 小时内只下载一次，支持 Range 拖动 */
async function ensureCachedVideo(video, ttlMs = 2 * 3600 * 1000) {
  const file = path.join(videoCacheDir, `${safeId(video.video_id)}.mp4`);
  try {
    const st = fs.statSync(file);
    if (st.size && Date.now() - st.mtimeMs < ttlMs) return file;
  } catch { /* 未缓存 */ }
  const out = await downloadVideo(video);
  fs.mkdirSync(videoCacheDir, { recursive: true });
  try {
    fs.renameSync(out.file, file);
  } catch {
    await fs.promises.copyFile(out.file, file);
    cleanup(out.file);
  }
  return file;
}

/** 封面缓存：解析接口若返回 cover / origin_cover，就落到本地，避免每次回源 */
async function ensureCover(video, ttlMs = 24 * 3600 * 1000) {
  const file = path.join(coverCacheDir, `${safeId(video.video_id)}.jpg`);
  try {
    const st = fs.statSync(file);
    if (st.size && Date.now() - st.mtimeMs < ttlMs) return file;
  } catch { /* 未缓存 */ }
  if (!settings.getKalodata().resolverUrl) {
    throw Object.assign(new Error('封面需要配置视频解析接口（或已在解析结果里返回 cover）'), { status: 404 });
  }
  const src = await resolveViaApi(pageUrl(video));
  if (!src.cover) {
    throw Object.assign(new Error('解析接口没有返回封面地址（cover / origin_cover）'), { status: 404 });
  }
  fs.mkdirSync(coverCacheDir, { recursive: true });
  await fetchToFile(src.cover, file, 25000);
  return file;
}

function cleanup(file) {
  try { fs.unlinkSync(file); } catch { /* ignore */ }
}

/** 下载后存素材库时用的文件名 */
function fileNameOf(video) {
  const base = safeName(String(video?.video_title || video?.video_id || 'tiktok')).replace(/\.+$/, '');
  return `${(base || 'tiktok').slice(0, 80)}.mp4`;
}

module.exports = {
  pageUrl, downloadVideo, cleanup, resolveViaApi, ytdlpBin, fileNameOf,
  ensureCachedVideo, ensureCover,
};
