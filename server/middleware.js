'use strict';
const db = require('./db');
const config = require('./config');
const mediaauth = require('./lib/mediaauth');
const session = require('./lib/session');

// URL 签名只允许媒体和导出读取，不能用于登录续期、查询设置或写入。
const mediaPath = /^\/(?:videos\/[^/]+\/(?:stream|play)|scripts\/[^/]+\/frames\/\d+|requests\/img\/[^/]+|props\/img\/[^/]+|aivideo\/(?:refs\/[^/]+|jobs\/[^/]+\/(?:file|cover))|downloads\/[^/]+\/file|export\.csv|stats\/members\.csv)$/;

function requireUser(req, res, next) {
  const claimed = req.get('x-user-id');
  let id;
  if (claimed) {
    id = session.current(req);
    if (id !== claimed) return res.status(401).json({ error: '登录已失效，请重新登录' });
  } else if (req.query.t && ['GET', 'HEAD'].includes(req.method) && mediaPath.test(req.path)) {
    id = mediaauth.verify(req.query.t);
    if (!id) return res.status(401).json({ error: '播放链接已过期，请刷新页面' });
  }
  if (!id) return res.status(401).json({ error: '请先登录' });
  const user = db.prepare('SELECT * FROM users WHERE id = ? AND active = 1').get(id);
  if (!user) return res.status(401).json({ error: '身份已失效，请重新选择' });
  req.user = user;
  next();
}

function requireAdmin(req, res, next) {
  if (req.user?.role !== 'admin') {
    return res.status(403).json({ error: '需要管理员身份' });
  }
  next();
}

/** 可选口令保护：设置了 ACCESS_CODE 才校验 */
function checkCode(req, res) {
  if (!config.accessCode) return true;
  const code = req.get('x-access-code') || req.body?.code || '';
  if (code !== config.accessCode) {
    res.status(403).json({ error: '管理口令不正确' });
    return false;
  }
  return true;
}

module.exports = { requireUser, requireAdmin, checkCode };
