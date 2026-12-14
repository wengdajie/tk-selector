'use strict';

const crypto = require('crypto');
const db = require('../db');
const name = 'tk_session';
const lifetime = 7 * 86400000;
const digest = token => crypto.createHash('sha256').update(token).digest('hex');
const tokenOf = req => /(?:^|;\s*)tk_session=([a-f0-9]{64})(?:;|$)/.exec(req.get('cookie') || '')?.[1];

db.exec(`CREATE TABLE IF NOT EXISTS sessions (
  digest TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_session_user ON sessions(user_id);`);

function current(req) {
  const token = tokenOf(req);
  if (!token) return null;
  return db.prepare('SELECT user_id FROM sessions WHERE digest=? AND expires>?')
    .get(digest(token), Date.now())?.user_id;
}

function issue(req, res, uid) {
  const token = crypto.randomBytes(32).toString('hex');
  const prev = tokenOf(req);
  db.transaction(() => {
    db.prepare('DELETE FROM sessions WHERE expires <= ? OR digest = ?').run(Date.now(), prev ? digest(prev) : '');
    db.prepare('INSERT INTO sessions VALUES (?,?,?)').run(digest(token), uid, Date.now() + lifetime);
  })();
  res.cookie(name, token, { path: '/api', httpOnly: true, sameSite: 'lax', secure: req.secure, maxAge: lifetime });
}

function logout(req, res) {
  const token = tokenOf(req);
  if (token) db.prepare('DELETE FROM sessions WHERE digest=?').run(digest(token));
  res.clearCookie(name, { path: '/api' });
  res.sendStatus(204);
}

function revoke(uid) {
  db.prepare('DELETE FROM sessions WHERE user_id=?').run(uid);
}

module.exports = { current, issue, logout, revoke };
