'use strict';
const asyncRoute = require('../lib/asyncRoute');
const express = require('express');
const fs = require('fs');
const path = require('path');
const db = require('../db');
const config = require('../config');
const settings = require('../lib/settings');
const ai = require('../lib/ai');
const scriptgen = require('../lib/scriptgen');
const { requireUser } = require('../middleware');

const r = express.Router();

const parse = (s, fallback) => {
  try { return s ? JSON.parse(s) : fallback; } catch { return fallback; }
};

/** 对外结构：JSON 字段解析成对象 */
function shape(row) {
  if (!row) return row;
  return {
    ...row,
    segments: parse(row.segments, []),
    shot_setup: parse(row.shot_setup, {}),
    frames: parse(row.frames, []),
    tagList: String(row.tags || '').split(',').filter(Boolean),
  };
}

/** LIKE 通配符转义：用户输入 % 或 _ 不应变成「匹配全部」 */
const likeEsc = s => String(s).replace(/[\\%_]/g, m => '\\' + m);

/** 删掉一条脚本名下的关键帧目录（磁盘不泄漏）。老数据目录按视频 id 共享，只清脚本专属的 s- 目录 */
function cleanFrames(row) {
  const frames = parse(row.frames, []);
  const dirs = new Set(
    frames
      .map(f => String(f?.path || '').split('/')[1])
      .filter(d => d && d.startsWith('s-'))
  );
  for (const d of dirs) {
    try { fs.rmSync(path.join(config.mediaDir, 'frames', d), { recursive: true, force: true }); }
    catch { /* 清理失败不影响删除本身 */ }
  }
}

/** AI 配置自检（不消耗 token） */
r.get('/ai/status', requireUser, asyncRoute(async (req, res) => {
  res.json(await ai.status());
}));

/** 触发拆解 */
r.post('/videos/:id/analyze', requireUser, (req, res) => {
  const v = db.prepare('SELECT * FROM videos WHERE id = ?').get(req.params.id);
  if (!v) return res.status(404).json({ error: '素材不存在' });
  const ai = settings.getAi();
  if (!ai.enabled) return res.status(400).json({ error: 'AI 已在设置里关闭' });
  if (!ai.apiKey) return res.status(400).json({ error: '未配置 API Key，请管理员到「设置 → AI 拆解」里填写' });

  const job = scriptgen.createJob(v, req.user.id);
  res.status(201).json({ script: shape(job) });
});

/** 脚本列表（可按素材过滤） */
r.get('/scripts', requireUser, (req, res) => {
  const where = [];
  const p = {};
  if (req.query.videoId) { where.push('s.video_id = @videoId'); p.videoId = req.query.videoId; }
  if (req.query.status === 'running') {
    where.push("s.status IN ('pending','running')");   // 前端把两个中间态合并成「进行中」
  } else if (req.query.status) {
    where.push('s.status = @status');
    p.status = req.query.status;
  }
  if (req.query.q) {
    where.push("(s.title LIKE @q ESCAPE '\\' OR s.summary LIKE @q ESCAPE '\\' OR s.tags LIKE @q ESCAPE '\\' OR s.script_text LIKE @q ESCAPE '\\')");
    p.q = `%${likeEsc(req.query.q)}%`;
  }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';

  const items = db.prepare(`
    SELECT s.*, v.title AS video_title, v.thumb_path, v.duration, v.width, v.height, v.space,
           v.qc_score, v.score_content, u.name AS author_name, u.color AS author_color
    FROM scripts s
    LEFT JOIN videos v ON v.id = s.video_id
    LEFT JOIN users u ON u.id = s.created_by
    ${clause}
    ORDER BY s.created_at DESC LIMIT 200
  `).all(p);

  const counts = db.prepare(`
    SELECT status, COUNT(*) c FROM scripts GROUP BY status
  `).all().reduce((acc, x) => ({ ...acc, [x.status]: x.c }), {});

  res.json({ items: items.map(shape), counts });
});

r.get('/scripts/:id', requireUser, (req, res) => {
  const row = db.prepare(`
    SELECT s.*, v.title AS video_title, v.thumb_path, v.duration, v.width, v.height, v.space,
           u.name AS author_name, u.color AS author_color
    FROM scripts s LEFT JOIN videos v ON v.id = s.video_id
    LEFT JOIN users u ON u.id = s.created_by WHERE s.id = ?
  `).get(req.params.id);
  if (!row) return res.status(404).json({ error: '脚本不存在' });
  res.json({ script: shape(row) });
});

/** 关键帧图片（与视频流一致：带 uid 校验身份） */
r.get('/scripts/:id/frames/:idx', requireUser, (req, res) => {
  const row = db.prepare('SELECT frames FROM scripts WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).end();
  const frames = parse(row.frames, []);
  const f = frames[Number(req.params.idx)];
  if (!f?.path || String(f.path).includes('..')) return res.status(404).end();
  const abs = path.join(config.mediaDir, f.path);
  if (!fs.existsSync(abs)) return res.status(410).end();
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.sendFile(abs);
});

/** 重新拆解 */
r.post('/scripts/:id/retry', requireUser, (req, res) => {
  const row = db.prepare('SELECT * FROM scripts WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: '脚本不存在' });
  const v = db.prepare('SELECT * FROM videos WHERE id = ?').get(row.video_id);
  if (!v) return res.status(404).json({ error: '素材已被删除' });
  const job = scriptgen.restart(row.id);
  if (!job) return res.status(400).json({ error: '无法重新拆解' });
  res.json({ ok: true, job: shape(job) });
});

r.delete('/scripts/:id', requireUser, (req, res) => {
  const row = db.prepare('SELECT * FROM scripts WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: '脚本不存在' });
  db.prepare('DELETE FROM scripts WHERE id = ?').run(row.id);
  cleanFrames(row);
  res.json({ ok: true });
});

module.exports = r;
