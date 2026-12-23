'use strict';
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const config = require('./config');
const { uuid, ymd } = require('./lib/util');

fs.mkdirSync(path.dirname(config.dbPath), { recursive: true });
fs.mkdirSync(config.mediaDir, { recursive: true });

// busy_timeout 1s：单线程 Node 不能无限等锁（外部持锁会把 HTTP 也卡死），
// 750ms 偏短易直接失败；后台写操作另有 withWriteRetry 指数退避重试（总等待 ~3.5s）。
const db = new Database(config.dbPath, { timeout: 1000 });
db.pragma('journal_mode = WAL');
db.pragma('synchronous = NORMAL');
db.pragma('foreign_keys = ON');
// 每 1000 页（约 4MB）自动 checkpoint，避免 WAL 无限增长；checkpoint 后 WAL 文件上限 8MB
db.pragma('wal_autocheckpoint = 1000');
db.pragma('journal_size_limit = 8388608');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  role        TEXT NOT NULL DEFAULT 'ops',      -- admin | ops | shooter | viewer
  color       TEXT NOT NULL DEFAULT '#25F4EE',
  active      INTEGER NOT NULL DEFAULT 1,
  created_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS videos (
  id          TEXT PRIMARY KEY,
  space       TEXT NOT NULL DEFAULT 'daily',    -- daily | library
  title       TEXT NOT NULL DEFAULT '',
  orig_name   TEXT NOT NULL DEFAULT '',
  file_path   TEXT NOT NULL,                    -- 相对 mediaDir
  thumb_path  TEXT,
  mime        TEXT NOT NULL DEFAULT 'video/mp4',
  size        INTEGER NOT NULL DEFAULT 0,
  duration    REAL NOT NULL DEFAULT 0,
  width       INTEGER NOT NULL DEFAULT 0,
  height      INTEGER NOT NULL DEFAULT 0,
  shoot_date  TEXT NOT NULL,
  source      TEXT NOT NULL DEFAULT 'upload',   -- scan | upload
  src_path    TEXT,
  uploader_id TEXT,
  status      TEXT NOT NULL DEFAULT 'new',      -- new | picked | archived
  tags        TEXT NOT NULL DEFAULT '',
  request_id  TEXT,
  dedupe_key  TEXT,
  meta_failed INTEGER NOT NULL DEFAULT 0,       -- ffprobe 失败（元数据缺失），跳过体检/转码
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_videos_space_date ON videos(space, shoot_date DESC);
CREATE INDEX IF NOT EXISTS idx_videos_created ON videos(created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_videos_dedupe ON videos(dedupe_key) WHERE dedupe_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS comments (
  id         TEXT PRIMARY KEY,
  video_id   TEXT NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
  user_id    TEXT NOT NULL,
  body       TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_comments_video ON comments(video_id, created_at);

CREATE TABLE IF NOT EXISTS downloads (
  id         TEXT PRIMARY KEY,
  video_id   TEXT NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
  user_id    TEXT NOT NULL,
  note       TEXT NOT NULL DEFAULT '',
  batch_id   TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_downloads_video ON downloads(video_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_downloads_user ON downloads(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS requests (
  id         TEXT PRIMARY KEY,
  title      TEXT NOT NULL,
  brief      TEXT NOT NULL DEFAULT '',
  priority   TEXT NOT NULL DEFAULT 'normal',    -- high | normal | low
  platform   TEXT NOT NULL DEFAULT 'TikTok',
  due_date   TEXT,
  status     TEXT NOT NULL DEFAULT 'open',      -- open | claimed | done | closed
  tags       TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_requests_status ON requests(status, created_at DESC);

CREATE TABLE IF NOT EXISTS request_claims (
  request_id TEXT NOT NULL REFERENCES requests(id) ON DELETE CASCADE,
  user_id    TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (request_id, user_id)
);

CREATE TABLE IF NOT EXISTS scan_files (
  path       TEXT PRIMARY KEY,
  size       INTEGER NOT NULL,
  mtime      INTEGER NOT NULL,
  video_id   TEXT,
  scanned_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS scripts (
  id          TEXT PRIMARY KEY,
  video_id    TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'pending',   -- pending | running | done | failed
  model       TEXT,
  error       TEXT,
  title       TEXT NOT NULL DEFAULT '',
  summary     TEXT NOT NULL DEFAULT '',
  hook        TEXT NOT NULL DEFAULT '',
  segments    TEXT NOT NULL DEFAULT '',          -- JSON [{t,shot,action,line,text,audio,props,cut}]
  shot_setup  TEXT NOT NULL DEFAULT '',          -- JSON {scene,cast,props,light,gear,pace}
  replicate_prompt TEXT NOT NULL DEFAULT '',     -- 可直接喂给 AI 视频工具的复刻提示词
  script_text TEXT NOT NULL DEFAULT '',          -- 完整口播稿
  cta         TEXT NOT NULL DEFAULT '',
  tags        TEXT NOT NULL DEFAULT '',
  frames      TEXT NOT NULL DEFAULT '',          -- JSON [{t,path}]
  raw         TEXT NOT NULL DEFAULT '',
  created_by  TEXT,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_scripts_video ON scripts(video_id, created_at DESC);

CREATE TABLE IF NOT EXISTS settings (
  key        TEXT PRIMARY KEY,
  value      TEXT,
  updated_by TEXT,
  updated_at INTEGER NOT NULL
);

-- v1.19.0：AI 视频生成任务（单条队列；grsai 统一视频接口）
CREATE TABLE IF NOT EXISTS ai_video_jobs (
  id           TEXT PRIMARY KEY,
  model        TEXT NOT NULL,
  prompt       TEXT NOT NULL,
  params       TEXT NOT NULL,              -- JSON：resolution / duration / aspectRatio / firstFrame / lastFrame / refVideos / refAudios / seed
  remote_id    TEXT,                       -- 服务商任务 ID
  status       TEXT NOT NULL,              -- queued | running | succeeded | failed | violation | canceled
  progress     INTEGER NOT NULL DEFAULT 0,
  error        TEXT,
  result_path  TEXT,                       -- 入库后的相对 media 路径
  result_url   TEXT,                       -- 服务商地址（2 小时有效，仅做兜底）
  cover_path   TEXT,
  credits      INTEGER,
  usage        TEXT,                       -- 服务商返回的 usage（含 input_video_duration / input_image_count）
  created_by   TEXT,
  source_type  TEXT,                       -- script | video | manual
  source_id    TEXT,                       -- 脚本 id / 素材 id
  save_path    TEXT,                       -- NAS 可浏览目录里的副本路径（相对 dataDir）
  created_at   INTEGER NOT NULL,
  started_at   INTEGER,
  finished_at  INTEGER
);
CREATE INDEX IF NOT EXISTS idx_aivideo_status ON ai_video_jobs(status, created_at DESC);

-- v1.23.0：AI 成片下载记录（与素材下载分开统计，dashboard 要区分「拍摄素材」和「AI 成片」）
CREATE TABLE IF NOT EXISTS ai_downloads (
  id         TEXT PRIMARY KEY,
  job_id     TEXT NOT NULL,
  user_id    TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ai_downloads_job ON ai_downloads(job_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ai_downloads_user ON ai_downloads(user_id, created_at DESC);

-- v1.23.2：仪表盘筛选要按时间/拍摄人聚合，补几条覆盖索引（幂等）
CREATE INDEX IF NOT EXISTS idx_downloads_time ON downloads(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ai_downloads_time ON ai_downloads(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_videos_uploader ON videos(uploader_id, created_at DESC);

-- v1.25.0：拍摄道具登记（团队共用，登记谁保管/在哪/状态）
CREATE TABLE IF NOT EXISTS props (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,                       -- 道具名称
  category    TEXT NOT NULL DEFAULT '其他',         -- 分类：服装/化妆/布景/手持/食品/其他
  quantity    INTEGER NOT NULL DEFAULT 1,          -- 数量
  location    TEXT NOT NULL DEFAULT '',            -- 存放位置
  status      TEXT NOT NULL DEFAULT 'available',   -- available | in_use | damaged | missing
  note        TEXT NOT NULL DEFAULT '',            -- 备注
  tags        TEXT NOT NULL DEFAULT '',            -- 标签（逗号分隔）
  images      TEXT NOT NULL DEFAULT '',            -- JSON 文件名数组
  created_by  TEXT,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_props_status ON props(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_props_category ON props(category, created_at DESC);

`);

// ---------- 轻量迁移 ----------
function hasColumn(table, col) {
  return db.prepare(`PRAGMA table_info(${table})`).all().some(c => c.name === col);
}
const migrations = [
  ['users', 'password_hash', 'ALTER TABLE users ADD COLUMN password_hash TEXT'],
  ['videos', 'rating', 'ALTER TABLE videos ADD COLUMN rating INTEGER NOT NULL DEFAULT 0'],
  ['videos', 'rated_by', 'ALTER TABLE videos ADD COLUMN rated_by TEXT'],
  // ---- v1.3：投放体检（QC）与感知去重 ----
  ['videos', 'codec', 'ALTER TABLE videos ADD COLUMN codec TEXT'],
  ['videos', 'pix_fmt', 'ALTER TABLE videos ADD COLUMN pix_fmt TEXT'],
  ['videos', 'fps', 'ALTER TABLE videos ADD COLUMN fps REAL'],
  ['videos', 'has_audio', 'ALTER TABLE videos ADD COLUMN has_audio INTEGER NOT NULL DEFAULT 1'],
  ['videos', 'lufs', 'ALTER TABLE videos ADD COLUMN lufs REAL'],
  ['videos', 'peak_db', 'ALTER TABLE videos ADD COLUMN peak_db REAL'],
  ['videos', 'black_pct', 'ALTER TABLE videos ADD COLUMN black_pct REAL'],
  ['videos', 'freeze_pct', 'ALTER TABLE videos ADD COLUMN freeze_pct REAL'],
  ['videos', 'crop', 'ALTER TABLE videos ADD COLUMN crop TEXT'],
  ['videos', 'qc_status', "ALTER TABLE videos ADD COLUMN qc_status TEXT NOT NULL DEFAULT 'pending'"],
  ['videos', 'qc_flags', "ALTER TABLE videos ADD COLUMN qc_flags TEXT NOT NULL DEFAULT ''"],
  ['videos', 'qc_score', 'ALTER TABLE videos ADD COLUMN qc_score INTEGER'],
  ['videos', 'phash', 'ALTER TABLE videos ADD COLUMN phash TEXT'],
  ['videos', 'sim_of', 'ALTER TABLE videos ADD COLUMN sim_of TEXT'],
  ['videos', 'sim_dist', 'ALTER TABLE videos ADD COLUMN sim_dist INTEGER'],
  // ---- v1.4：选片流水线（阶段）+ 分维度评分 ----
  ['videos', 'stage', "ALTER TABLE videos ADD COLUMN stage TEXT NOT NULL DEFAULT 'new'"],
  ['videos', 'scores', "ALTER TABLE videos ADD COLUMN scores TEXT NOT NULL DEFAULT ''"],
  ['videos', 'score_content', 'ALTER TABLE videos ADD COLUMN score_content INTEGER'],
  // ---- v1.5.1：脚本补充动作 / 拍摄设定 / AI 复刻提示词 ----
  ['scripts', 'shot_setup', "ALTER TABLE scripts ADD COLUMN shot_setup TEXT NOT NULL DEFAULT ''"],
  ['scripts', 'replicate_prompt', "ALTER TABLE scripts ADD COLUMN replicate_prompt TEXT NOT NULL DEFAULT ''"],
  ['ai_video_jobs', 'source_type', 'ALTER TABLE ai_video_jobs ADD COLUMN source_type TEXT'],
  ['ai_video_jobs', 'source_id', 'ALTER TABLE ai_video_jobs ADD COLUMN source_id TEXT'],
  ['ai_video_jobs', 'save_path', 'ALTER TABLE ai_video_jobs ADD COLUMN save_path TEXT'],
  ['ai_video_jobs', 'usage', 'ALTER TABLE ai_video_jobs ADD COLUMN usage TEXT'],
  // ---- v1.7：群通知（评论 @人员 → 群里真实艾特，需成员的外部账号标识）----
  ['users', 'notify_key', 'ALTER TABLE users ADD COLUMN notify_key TEXT'],
  // ---- v1.10.0：播放代理（HEVC 原片转 H.264 播放版）----
  ['videos', 'proxy_state', 'ALTER TABLE videos ADD COLUMN proxy_state TEXT'],
  // ---- v1.23.0：视频需求支持参考图片 ----
  ['requests', 'images', "ALTER TABLE requests ADD COLUMN images TEXT NOT NULL DEFAULT ''"],
  // ---- v1.26.1：元数据抽取失败标记（跳过反复体检/转码，降低低配 NAS 高峰负载）----
  ['videos', 'meta_failed', 'ALTER TABLE videos ADD COLUMN meta_failed INTEGER NOT NULL DEFAULT 0'],
];
for (const [table, col, sql] of migrations) {
  if (!hasColumn(table, col)) {
    db.exec(sql);
    console.log(`[db] 迁移: ${table}.${col}`);
  }
}

db.exec(`
  CREATE INDEX IF NOT EXISTS idx_proxy_pending ON videos(created_at) WHERE proxy_state='pending';
  CREATE INDEX IF NOT EXISTS idx_qc_pending ON videos(created_at) WHERE qc_status='pending' AND space='daily';
  CREATE INDEX IF NOT EXISTS idx_phash_duration ON videos(duration) WHERE phash IS NOT NULL AND phash <> '';
`);

// ---- v1.9.0：素材库不再参与投放体检（存量排队项标记为 skipped，幂等）----
{
  const libSkipped = db.prepare("UPDATE videos SET qc_status='skipped' WHERE space='library' AND qc_status='pending'").run();
  if (libSkipped.changes) console.log(`[db] 素材库 ${libSkipped.changes} 条排队体检已标记 skipped（素材库不参与体检）`);
}

// ---------- 种子数据：保证始终有一个可登录的管理员 ----------
const { hashPassword } = require('./lib/password');

function ensureAdmin() {
  const now = Date.now();
  const admin = db.prepare(
    "SELECT * FROM users WHERE role = 'admin' AND active = 1 ORDER BY created_at LIMIT 1"
  ).get();

  if (!admin) {
    db.prepare(`INSERT INTO users (id,name,role,color,active,created_at,password_hash)
                VALUES (?,?,?,?,1,?,?)`)
      .run(uuid(), config.adminName, 'admin', '#FE2C55', now, hashPassword(config.adminPassword));
    console.log(`[db] 已创建内置管理员 → ${config.adminName}`);
    return;
  }

  // 历史库里管理员可能没有密码：补上默认密码，保证统一登录入口可用
  if (!admin.password_hash) {
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?')
      .run(hashPassword(config.adminPassword), admin.id);
    console.log(`[db] 管理员「${admin.name}」已设置初始密码`);
  }
}

function ensureLegacyPasswords() {
  // 统一登录后，无密码的老账号无法登录，统一初始化为默认密码并提示修改
  const rows = db.prepare(
    "SELECT id, name FROM users WHERE active = 1 AND (password_hash IS NULL OR password_hash = '')"
  ).all();
  if (!rows.length) return;
  const upd = db.prepare('UPDATE users SET password_hash = ? WHERE id = ?');
  for (const u of rows) upd.run(hashPassword(config.adminPassword), u.id);
  console.log(`[db] ${rows.length} 个历史账号已设初始密码：${rows.map(r => r.name).join('、')}`);
}

ensureAdmin();
ensureLegacyPasswords();

// 兼容老数据：以前「已选」的素材视为进入复选阶段
try {
  const moved = db.prepare(
    "UPDATE videos SET stage = 'shortlisted' WHERE status = 'picked' AND stage = 'new'"
  ).run();
  if (moved.changes) console.log(`[db] ${moved.changes} 条已选素材迁移到「复选」阶段`);
} catch { /* ignore */ }

module.exports = db;
