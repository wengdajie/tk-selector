'use strict';
/* 拍摄道具登记：团队共用道具台账（名称/分类/数量/位置/状态/图片/备注）。 */
const express = require('express');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const db = require('../db');
const config = require('../config');
const { requireUser } = require('../middleware');
const { uuid } = require('../lib/util');

const r = express.Router();

/* ---------------- 道具图片 ---------------- */
const imgDir = path.join(config.dataDir, 'props', 'img');
fs.mkdirSync(imgDir, { recursive: true });
const tmpDir = path.join(config.dataDir, 'tmp');
fs.mkdirSync(tmpDir, { recursive: true });

const IMG_MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.gif': 'image/gif',
};
const MAX_IMAGES = 6;
const CATEGORIES = ['服装', '化妆', '布景', '手持道具', '食品', '数码', '其他'];
const STATUSES = ['available', 'in_use', 'damaged', 'missing'];

const imgUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, tmpDir),
    filename: (req, file, cb) => cb(null, `pp-${uuid()}${path.extname(file.originalname).toLowerCase()}`),
  }),
  limits: { fileSize: 10 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => {
    if (!/^image\//.test(file.mimetype || '')) {
      return cb(Object.assign(new Error(`不是图片：${file.originalname}`), { status: 400 }));
    }
    cb(null, true);
  },
});

/** 只保留真实存在、且文件名安全的图片（最多 6 张） */
function normalizeImages(v) {
  if (!Array.isArray(v)) return [];
  return [...new Set(v.map(x => path.basename(String(x || ''))).filter(Boolean))]
    .filter(n => fs.existsSync(path.join(imgDir, n)))
    .slice(0, MAX_IMAGES);
}

function categoryOf(v) {
  const s = String(v || '').trim().slice(0, 24);
  return s && CATEGORIES.includes(s) ? s : '其他';
}

r.post('/props/upload', requireUser, imgUpload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: '没有收到图片' });
  const name = path.basename(req.file.path);
  try {
    fs.renameSync(req.file.path, path.join(imgDir, name));
  } catch {
    try { fs.unlinkSync(req.file.path); } catch { /* ignore */ }
    return res.status(500).json({ error: '保存图片失败' });
  }
  res.json({ ok: true, name, url: `/api/props/img/${encodeURIComponent(name)}`, size: req.file.size });
});

r.get('/props/img/:name', requireUser, (req, res) => {
  const name = path.basename(String(req.params.name || ''));
  const abs = path.join(imgDir, name);
  if (!fs.existsSync(abs)) return res.status(404).end();
  res.setHeader('Content-Type', IMG_MIME[path.extname(name).toLowerCase()] || 'application/octet-stream');
  res.setHeader('Cache-Control', 'private, max-age=604800');
  res.sendFile(abs);
});

const SELECT = `
  SELECT p.*, u.name AS creator_name, u.color AS creator_color
  FROM props p LEFT JOIN users u ON u.id = p.created_by
`;

r.get('/props', requireUser, (req, res) => {
  const where = [];
  const p = {};
  if (req.query.status && req.query.status !== 'all') {
    if (!STATUSES.includes(req.query.status)) {
      return res.status(400).json({ error: '状态不合法' });
    }
    where.push('p.status = @status'); p.status = req.query.status;
  }
  if (req.query.category && req.query.category !== 'all') {
    where.push('p.category = @category'); p.category = String(req.query.category).slice(0, 24);
  }
  if (req.query.q) {
    where.push('(p.name LIKE @q OR p.location LIKE @q OR p.note LIKE @q OR p.tags LIKE @q)');
    p.q = `%${req.query.q}%`;
  }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const items = db.prepare(`${SELECT} ${clause} ORDER BY p.created_at DESC`).all(p);
  const counts = db.prepare('SELECT status, COUNT(*) c FROM props GROUP BY status')
    .all().reduce((a, x) => ({ ...a, [x.status]: x.c }), {});
  const categories = db.prepare('SELECT category, COUNT(*) c FROM props GROUP BY category ORDER BY c DESC, category')
    .all().map(x => ({ category: x.category, count: x.c }));
  res.json({ items, counts, categories, total: items.length });
});

r.get('/props/:id', requireUser, (req, res) => {
  const p = db.prepare(`${SELECT} WHERE p.id = ?`).get(req.params.id);
  if (!p) return res.status(404).json({ error: '道具不存在' });
  res.json({ prop: p });
});

r.post('/props', requireUser, (req, res) => {
  const name = String(req.body?.name || '').trim().slice(0, 80);
  if (!name) return res.status(400).json({ error: '请填写道具名称' });
  const id = uuid();
  const now = Date.now();
  const qty = Math.max(1, Math.min(9999, Math.round(Number(req.body?.quantity) || 1)));
  const status = STATUSES.includes(req.body?.status) ? req.body.status : 'available';
  const tags = String(req.body?.tags || '').split(',').map(s => s.trim()).filter(Boolean).join(',');
  db.prepare(`INSERT INTO props (id,name,category,quantity,location,status,note,tags,images,created_by,created_at,updated_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id, name, categoryOf(req.body?.category), qty,
      String(req.body?.location || '').slice(0, 120), status,
      String(req.body?.note || '').slice(0, 2000), tags,
      JSON.stringify(normalizeImages(req.body?.images)), req.user.id, now, now);
  res.status(201).json({ prop: db.prepare(`${SELECT} WHERE p.id = ?`).get(id) });
});

r.patch('/props/:id', requireUser, (req, res) => {
  const p = db.prepare('SELECT * FROM props WHERE id = ?').get(req.params.id);
  if (!p) return res.status(404).json({ error: '道具不存在' });
  if (p.created_by !== req.user.id && req.user.role !== 'admin') {
    return res.status(403).json({ error: '只有登记人或管理员可以修改' });
  }
  const body = req.body || {};
  const next = {
    name: body.name !== undefined ? String(body.name).trim().slice(0, 80) || p.name : p.name,
    category: body.category !== undefined ? categoryOf(body.category) : p.category,
    quantity: body.quantity !== undefined
      ? Math.max(1, Math.min(9999, Math.round(Number(body.quantity) || 1))) : p.quantity,
    location: body.location !== undefined ? String(body.location).slice(0, 120) : p.location,
    status: STATUSES.includes(body.status) ? body.status : p.status,
    note: body.note !== undefined ? String(body.note).slice(0, 2000) : p.note,
    tags: body.tags !== undefined
      ? String(body.tags).split(',').map(s => s.trim()).filter(Boolean).join(',') : p.tags,
    images: body.images !== undefined ? JSON.stringify(normalizeImages(body.images)) : (p.images || ''),
  };
  db.prepare(`UPDATE props SET name=@name,category=@category,quantity=@quantity,location=@location,
    status=@status,note=@note,tags=@tags,images=@images,updated_at=@updated_at WHERE id=@id`)
    .run({ ...next, updated_at: Date.now(), id: p.id });
  res.json({ prop: db.prepare(`${SELECT} WHERE p.id = ?`).get(p.id) });
});

r.delete('/props/:id', requireUser, (req, res) => {
  const p = db.prepare('SELECT * FROM props WHERE id = ?').get(req.params.id);
  if (!p) return res.status(404).json({ error: '道具不存在' });
  if (p.created_by !== req.user.id && req.user.role !== 'admin') {
    return res.status(403).json({ error: '只有登记人或管理员可以删除' });
  }
  db.prepare('DELETE FROM props WHERE id = ?').run(p.id);
  res.json({ ok: true });
});

module.exports = r;
