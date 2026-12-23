'use strict';
const fs = require('fs');
const { pipeline } = require('stream/promises');
const { createHash } = require('crypto');
const path = require('path');
const db = require('../db');
const config = require('../config');
const media = require('./media');
const { withWriteRetry } = require('./dbwrite');
const { uuid, ymd, safeName } = require('./util');

const insertVideo = db.prepare(`
  INSERT INTO videos (id,space,title,orig_name,file_path,thumb_path,mime,size,duration,width,height,
                      shoot_date,source,src_path,uploader_id,status,tags,request_id,dedupe_key,created_at,updated_at,
                      codec,pix_fmt,fps,has_audio,qc_status,qc_flags,meta_failed)
  VALUES (@id,@space,@title,@orig_name,@file_path,@thumb_path,@mime,@size,@duration,@width,@height,
          @shoot_date,@source,@src_path,@uploader_id,@status,@tags,@request_id,@dedupe_key,@created_at,@updated_at,
          @codec,@pix_fmt,@fps,@has_audio,@qc_status,@qc_flags,@meta_failed)
`);

async function copyAcross(src, dest) {
  await fs.promises.mkdir(path.dirname(dest), { recursive: true });
  try {
    await fs.promises.copyFile(src, dest);
  } catch (e) {
    if (e.code !== 'EXDEV') throw e;
    await pipeline(fs.createReadStream(src), fs.createWriteStream(dest));
  }
}

async function fullHash(file) {
  const hash = createHash('sha256');
  for await (const block of fs.createReadStream(file)) hash.update(block);
  return hash.digest('hex');
}

async function unchanged(file, initial) {
  const current = await fs.promises.stat(file);
  return current.size === initial.size && current.mtimeMs === initial.mtimeMs && current.ino === initial.ino;
}

/**
 * 把一个视频文件收纳进媒体库并建立记录。
 * @returns {{video:object, duplicate:boolean}}
 */
async function ingest(opts) {
  const {
    srcPath, origName, space = 'daily', shootDate, uploaderId = null,
    source = 'upload', removeSource = false, dedupeKey = null,
    title = null, requestId = null, tags = '',
  } = opts;

  const name = origName || path.basename(srcPath);
  if (!media.isVideoFile(name)) {
    const err = new Error('不是支持的视频格式'); err.status = 400; throw err;
  }
  const ext = path.extname(name).toLowerCase() || '.mp4';
  const stat = await fs.promises.stat(srcPath);
  if (stat.size === 0) {
    const err = new Error('文件为空'); err.status = 400; throw err;
  }

  let key = dedupeKey || (await media.fingerprint(srcPath));
  let dup = db.prepare('SELECT * FROM videos WHERE dedupe_key = ?').get(key);
  if (dup && !dedupeKey) {
    // 首尾指纹只用于筛选。不同中间内容不能被当作重复素材删除。
    const previous = path.join(config.mediaDir, dup.file_path);
    const hash = await fullHash(srcPath);
    const priorHash = await fullHash(previous).catch(e => {
      if (e.code === 'ENOENT') return null;
      throw e;
    });
    if (hash !== priorHash) {
      key = 'sha256:' + hash;
      dup = db.prepare('SELECT * FROM videos WHERE dedupe_key = ?').get(key);
    }
  }
  if (dup) {
    if (!(await unchanged(srcPath, stat))) throw new Error('文件仍在写入，等待下次扫描');
    if (removeSource && fs.existsSync(path.join(config.mediaDir, dup.file_path))) {
      await fs.promises.unlink(srcPath).catch(e => console.warn('[store] 重复源文件保留', e.message));
    }
    return { video: dup, duplicate: true };
  }

  const id = uuid();
  const date = shootDate || ymd();
  const relDir = path.join(space, date);
  const relFile = path.join(relDir, `${id}${ext}`);
  const absFile = path.join(config.mediaDir, relFile);

  await fs.promises.mkdir(path.dirname(absFile), { recursive: true });
  // 投递目录的 move 必须在数据库提交之后才移除源文件。
  if (source === 'upload' && removeSource) {
    try {
      await fs.promises.rename(srcPath, absFile);
    } catch (err) {
      if (err.code !== 'EXDEV') throw err;
      await copyAcross(srcPath, absFile);
      await fs.promises.unlink(srcPath);
    }
  } else {
    try {
      await copyAcross(srcPath, absFile);
      if (!(await unchanged(srcPath, stat))) throw new Error('文件仍在写入，等待下次扫描');
    } catch (err) {
      await fs.promises.rm(absFile, { force: true }).catch(() => {});
      throw err;
    }
  }

  const meta = await media.probe(absFile);
  const thumbAbs = path.join(config.mediaDir, 'thumbs', `${id}.jpg`);
  await fs.promises.mkdir(path.dirname(thumbAbs), { recursive: true });
  const thumbOk = await media.thumbnail(absFile, thumbAbs, meta?.duration || 0);

  const now = Date.now();
  const row = {
    id,
    space,
    title: (title || name.replace(/\.[^.]+$/, '')).slice(0, 120),
    orig_name: safeName(name),
    file_path: relFile.split(path.sep).join('/'),
    thumb_path: thumbOk ? `thumbs/${id}.jpg` : null,
    mime: media.mimeOf(name),
    size: stat.size,
    duration: meta?.duration || 0,
    width: meta?.width || 0,
    height: meta?.height || 0,
    shoot_date: date,
    source,
    src_path: srcPath,
    uploader_id: uploaderId,
    status: 'new',
    tags,
    request_id: requestId,
    dedupe_key: key,
    created_at: now,
    updated_at: now,
    codec: meta?.codec || null,
    pix_fmt: meta?.pixFmt || null,
    fps: meta?.fps || null,
    has_audio: meta ? (meta.hasAudio ? 1 : 0) : 1,
    // 体检只针对投放素材（每日选片）；素材库是资料/参考素材，不排体检队列。
    // ffprobe 失败（重试后仍失败）→ meta_failed：标记体检失败并跳过后续体检/转码，避免对空元数据反复跑解码
    qc_status: space === 'library' ? 'skipped' : (meta ? 'pending' : 'failed'),
    qc_flags: meta ? '' : 'metafailed',
    meta_failed: meta ? 0 : 1,
  };
  try {
    withWriteRetry(() => insertVideo.run(row));
  } catch (e) {
    // 并发下唯一索引冲突：删掉刚写入的副本，返回已有记录
    if (String(e.message).includes('UNIQUE')) {
      const exist = db.prepare('SELECT * FROM videos WHERE dedupe_key = ?').get(key);
      if (exist && await fullHash(absFile) === await fullHash(path.join(config.mediaDir, exist.file_path))) {
        await fs.promises.rm(absFile, { force: true });
        await fs.promises.rm(thumbAbs, { force: true }).catch(() => {});
        return { video: exist, duplicate: true };
      }
    }
    throw e;
  }
  if (removeSource && source === 'scan') {
    try {
      if (await unchanged(srcPath, stat)) await fs.promises.unlink(srcPath);
    } catch (e) { console.warn('[store] 已入库，保留源文件', e.message); }
  }
  const fresh = db.prepare('SELECT * FROM videos WHERE id = ?').get(id);
  // 入库即排队生成播放版（异步串行，不阻塞上传；下载仍走原片）
  if (String(process.env.PROXY_ENABLED || '1') !== '0') {
    try { require('./proxy').queue(id).catch(() => {}); } catch { /* ignore */ }
  }
  return { video: fresh, duplicate: false };
}

module.exports = { ingest };
