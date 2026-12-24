'use strict';
/**
 * 响应压缩（gzip，原生 zlib，无额外依赖）。
 * 只压缩文本类响应（JSON / JS / CSS / HTML / CSV / SVG），视频、图片、zip 直通。
 * 首屏静态与列表 JSON 传输可降 3–5 倍；缓冲超过上限或体积过小时自动回退不压缩，避免占内存。
 */
const zlib = require('zlib');

const MIN_BYTES = 1024;
const MAX_BUFFER = 8 * 1024 * 1024;

function compressibleType(ct) {
  return /^(?:text\/|application\/(?:json|javascript|xml|ecmascript|x-javascript)|image\/svg\+xml)/i.test(String(ct || ''));
}

module.exports = function compressMiddleware(req, res, next) {
  if (req.method === 'HEAD' || !/\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''))) return next();

  const origWrite = res.write;
  const origEnd = res.end;
  let decided = null;      // null=未决定；true=缓冲 gzip；false=直通
  let chunks = [];
  let buffered = 0;
  const callbacks = [];

  const decide = () => {
    if ([204, 206, 304].includes(res.statusCode)) return false;
    if (res.getHeader('Content-Encoding') || res.getHeader('Content-Range')) return false;
    if (!compressibleType(res.getHeader('Content-Type'))) return false;
    const len = Number(res.getHeader('Content-Length') || 0);
    if (len && (len < MIN_BYTES || len > MAX_BUFFER)) return false;
    try { res.vary('Accept-Encoding'); } catch { /* ignore */ }
    return true;
  };

  const restore = () => { res.write = origWrite; res.end = origEnd; };
  const flushCallbacks = () => {
    const list = callbacks.splice(0);
    for (const fn of list) { try { fn(); } catch { /* ignore */ } }
  };

  /** 回退为未压缩直通：先把已缓冲的块写出，再发送 tail（可空） */
  const fallback = (tail, cb) => {
    res.removeHeader('Content-Encoding');
    restore();
    const body = chunks.length ? Buffer.concat(chunks) : null;
    chunks = [];
    if (body && body.length) origWrite.call(res, body);
    const done = () => { flushCallbacks(); if (typeof cb === 'function') cb(); };
    if (tail && tail.length) return origEnd.call(res, tail, done);
    const ret = origEnd.call(res);
    done();
    return ret;
  };

  res.write = function write(chunk, encoding, cb) {
    if (typeof encoding === 'function') { cb = encoding; encoding = undefined; }
    if (chunk == null) return true;
    if (decided === null) {
      decided = decide();
      if (decided) res.setHeader('Content-Encoding', 'gzip');
    }
    if (!decided) return origWrite.call(res, chunk, encoding, cb);
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, typeof encoding === 'string' ? encoding : 'utf8');
    buffered += buf.length;
    chunks.push(buf);
    if (buffered > MAX_BUFFER) return fallback(null, undefined);
    if (typeof cb === 'function') callbacks.push(cb);
    return true;
  };

  res.end = function end(chunk, encoding, cb) {
    if (typeof chunk === 'function') { cb = chunk; chunk = undefined; encoding = undefined; }
    else if (typeof encoding === 'function') { cb = encoding; encoding = undefined; }

    if (decided === null) {
      decided = decide();
      if (decided) res.setHeader('Content-Encoding', 'gzip');
    }
    if (!decided) {
      restore();
      return origEnd.call(res, chunk, encoding, cb);
    }

    let tail = null;
    if (chunk != null) {
      tail = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, typeof encoding === 'string' ? encoding : 'utf8');
      buffered += tail.length;
      if (buffered <= MAX_BUFFER) { chunks.push(tail); tail = null; }
    }
    if (buffered > MAX_BUFFER) return fallback(tail, cb);

    const body = chunks.length ? Buffer.concat(chunks) : Buffer.alloc(0);
    chunks = [];
    if (body.length < MIN_BYTES) return fallback(body, cb);

    let gz;
    try { gz = zlib.gzipSync(body, { level: 6 }); }
    catch { return fallback(body, cb); }
    res.setHeader('Content-Encoding', 'gzip');
    res.removeHeader('Content-Length');
    res.setHeader('Content-Length', gz.length);
    restore();
    return origEnd.call(res, gz, () => { flushCallbacks(); if (typeof cb === 'function') cb(); });
  };

  next();
};
