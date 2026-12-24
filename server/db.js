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
CREATE INDEX IF NOT EXISTS idx_videos_created ON videos(created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_videos_dedupe ON videos(dedupe_key) WHERE dedupe_key IS NOT NULL;
-- 注：(space, shoot_date) 索引由 v1.27.0 的 (space, shoot_date DESC, status) 覆盖索引取代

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
  // ---- v1.27.0：每素材下载次数（触发器维护，业绩统计全量口径不再逐条联表）----
  ['videos', 'download_count', 'ALTER TABLE videos ADD COLUMN download_count INTEGER NOT NULL DEFAULT 0'],
  // ---- v1.28.0：体检自动补检次数（历史失败记录夜间限额自动重检一次，再失败不再循环）----
  ['videos', 'qc_retries', 'ALTER TABLE videos ADD COLUMN qc_retries INTEGER NOT NULL DEFAULT 0'],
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

/* ---------- v1.27.0：读路径索引 + 派生表 + 版本触发器（全部幂等） ----------
 * 目标：把数据量 N 从请求路径里拿掉。热点查询走覆盖/部分索引，标签/统计走派生表，
 * 派生表由触发器在任意写入连接上自动维护（含测试/脚本直连 SQL），不依赖应用层自觉。
 */
db.exec(`
  -- 列表默认排序（space + created_at DESC）：原先走 (space, shoot_date) 后临时排序全表
  CREATE INDEX IF NOT EXISTS idx_videos_space_created ON videos(space, created_at DESC);
  -- 日期分面：覆盖 status，避免回表
  CREATE INDEX IF NOT EXISTS idx_videos_space_shoot_status ON videos(space, shoot_date DESC, status);
  -- 上传者分面与按人筛选
  CREATE INDEX IF NOT EXISTS idx_videos_space_uploader ON videos(space, uploader_id);
  -- 阶段筛选 + 默认排序
  CREATE INDEX IF NOT EXISTS idx_videos_space_stage_created ON videos(space, stage, created_at DESC);
  -- 状态计数 / 区间计数（space + status）
  CREATE INDEX IF NOT EXISTS idx_videos_space_status_created ON videos(space, status, created_at DESC);
  -- 仪表盘：评分相关（全量索引：rating > 0 / BETWEEN 1 AND 5 都能走索引；评分基数小也不占空间）
  CREATE INDEX IF NOT EXISTS idx_videos_rated_by ON videos(rated_by, updated_at) WHERE rated_by IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_videos_rating ON videos(rating);
  DROP INDEX IF EXISTS idx_videos_rating_pos;
  -- 旧 (space, shoot_date) 已被覆盖索引取代
  DROP INDEX IF EXISTS idx_videos_space_date;
  -- 仪表盘：体检分布/均值
  CREATE INDEX IF NOT EXISTS idx_videos_qc_status ON videos(qc_status, space, qc_score);
  -- 详情页相似素材（原先对 sim_of 全表扫描）
  CREATE INDEX IF NOT EXISTS idx_videos_sim_of ON videos(sim_of) WHERE sim_of IS NOT NULL;
  -- 仪表盘/业绩区间聚合覆盖索引（按时间范围 + 空间/上传人/状态/大小/时长/阶段/评分）
  CREATE INDEX IF NOT EXISTS idx_videos_created_cover
    ON videos(created_at, space, uploader_id, status, size, duration, stage, rating);
  -- 业绩分析按上传人分组（GROUP BY uploader_id + 时间范围）：避免回表，直接覆盖
  CREATE INDEX IF NOT EXISTS idx_videos_uploader_cover
    ON videos(uploader_id, created_at, space, status, size, duration, stage, rating, download_count);
  -- 下载关联上传人时的窄覆盖索引（联表不再回宽表；含 created_at 以覆盖时间过滤）
  CREATE INDEX IF NOT EXISTS idx_videos_id_uploader ON videos(id, uploader_id, space, created_at);
  -- 下载时间范围聚合覆盖索引（按时间统计 + 去重视频 + 关联用户）
  CREATE INDEX IF NOT EXISTS idx_downloads_time_cover ON downloads(created_at, video_id, user_id);
  -- 评论 / 认领的时间与人员筛选
  CREATE INDEX IF NOT EXISTS idx_comments_created ON comments(created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_comments_user ON comments(user_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_claims_created ON request_claims(created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_claims_user ON request_claims(user_id, created_at DESC);

  -- 全局数据版本号：写操作经触发器自增，读缓存按版本失效（跨连接一致）
  CREATE TABLE IF NOT EXISTS meta (
    k TEXT PRIMARY KEY,
    v INTEGER NOT NULL
  );
  INSERT OR IGNORE INTO meta (k, v) VALUES ('data_version', 1);

  -- 按空间汇总量（列表总数快路径、仪表盘/角标容量统计）
  CREATE TABLE IF NOT EXISTS video_stats (
    space TEXT PRIMARY KEY,
    count INTEGER NOT NULL DEFAULT 0,
    bytes INTEGER NOT NULL DEFAULT 0
  );

  -- 按空间 × 上传者的素材计数（列表上传者分面 O(1) 读取；uploader_id 空串代表目录投递）
  CREATE TABLE IF NOT EXISTS video_uploader_stats (
    space       TEXT NOT NULL,
    uploader_id TEXT NOT NULL,
    count       INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (space, uploader_id)
  ) WITHOUT ROWID;

  -- 标签倒排表（分面与按标签筛选不再扫全表 / LIKE 逗号串）
  CREATE TABLE IF NOT EXISTS video_tags (
    video_id TEXT NOT NULL,
    space    TEXT NOT NULL,
    tag      TEXT NOT NULL,
    PRIMARY KEY (video_id, tag)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS idx_video_tags_space_tag ON video_tags(space, tag);
  CREATE INDEX IF NOT EXISTS idx_video_tags_tag ON video_tags(tag, video_id);
`);

/* ---- 派生表维护触发器（幂等） ---- */
db.exec(`
  CREATE TRIGGER IF NOT EXISTS trg_vstats_ai AFTER INSERT ON videos BEGIN
    INSERT INTO video_stats(space, count, bytes) VALUES (new.space, 1, COALESCE(new.size, 0))
    ON CONFLICT(space) DO UPDATE SET count = count + 1, bytes = bytes + excluded.bytes;
  END;
  CREATE TRIGGER IF NOT EXISTS trg_vstats_ad AFTER DELETE ON videos BEGIN
    UPDATE video_stats SET count = count - 1, bytes = bytes - COALESCE(old.size, 0)
    WHERE space = old.space;
  END;
  CREATE TRIGGER IF NOT EXISTS trg_vstats_au AFTER UPDATE OF space, size ON videos
  WHEN old.space <> new.space OR old.size <> new.size BEGIN
    UPDATE video_stats SET count = count - 1, bytes = bytes - COALESCE(old.size, 0)
    WHERE space = old.space;
    INSERT INTO video_stats(space, count, bytes) VALUES (new.space, 1, COALESCE(new.size, 0))
    ON CONFLICT(space) DO UPDATE SET count = count + 1, bytes = bytes + excluded.bytes;
  END;

  CREATE TRIGGER IF NOT EXISTS trg_video_tags_ai AFTER INSERT ON videos WHEN new.tags <> '' BEGIN
    INSERT OR IGNORE INTO video_tags(video_id, space, tag)
    WITH RECURSIVE split(rest, tag) AS (
      SELECT COALESCE(new.tags, '') || ',', ''
      UNION ALL
      SELECT substr(rest, instr(rest, ',') + 1), substr(rest, 1, instr(rest, ',') - 1)
      FROM split WHERE rest <> ''
    )
    SELECT new.id, new.space, trim(tag) FROM split WHERE trim(tag) <> '';
  END;
  CREATE TRIGGER IF NOT EXISTS trg_video_tags_au AFTER UPDATE OF tags, space ON videos BEGIN
    DELETE FROM video_tags WHERE video_id = old.id;
    INSERT OR IGNORE INTO video_tags(video_id, space, tag)
    WITH RECURSIVE split(rest, tag) AS (
      SELECT COALESCE(new.tags, '') || ',', ''
      UNION ALL
      SELECT substr(rest, instr(rest, ',') + 1), substr(rest, 1, instr(rest, ',') - 1)
      FROM split WHERE rest <> ''
    )
    SELECT new.id, new.space, trim(tag) FROM split WHERE trim(tag) <> '';
  END;
  CREATE TRIGGER IF NOT EXISTS trg_video_tags_ad AFTER DELETE ON videos BEGIN
    DELETE FROM video_tags WHERE video_id = old.id;
  END;

  CREATE TRIGGER IF NOT EXISTS trg_vupstats_ai AFTER INSERT ON videos BEGIN
    INSERT INTO video_uploader_stats(space, uploader_id, count) VALUES (new.space, COALESCE(new.uploader_id, ''), 1)
    ON CONFLICT(space, uploader_id) DO UPDATE SET count = count + 1;
  END;
  CREATE TRIGGER IF NOT EXISTS trg_vupstats_ad AFTER DELETE ON videos BEGIN
    UPDATE video_uploader_stats SET count = count - 1
    WHERE space = old.space AND uploader_id = COALESCE(old.uploader_id, '');
  END;
  CREATE TRIGGER IF NOT EXISTS trg_vupstats_au AFTER UPDATE OF space, uploader_id ON videos
  WHEN old.space <> new.space OR COALESCE(old.uploader_id, '') <> COALESCE(new.uploader_id, '') BEGIN
    UPDATE video_uploader_stats SET count = count - 1
    WHERE space = old.space AND uploader_id = COALESCE(old.uploader_id, '');
    INSERT INTO video_uploader_stats(space, uploader_id, count) VALUES (new.space, COALESCE(new.uploader_id, ''), 1)
    ON CONFLICT(space, uploader_id) DO UPDATE SET count = count + 1;
  END;

  CREATE TRIGGER IF NOT EXISTS trg_vdl_ai AFTER INSERT ON downloads BEGIN
    UPDATE videos SET download_count = download_count + 1 WHERE id = new.video_id;
  END;
  CREATE TRIGGER IF NOT EXISTS trg_vdl_ad AFTER DELETE ON downloads BEGIN
    UPDATE videos SET download_count = MAX(0, download_count - 1) WHERE id = old.video_id;
  END;
`);

// 首次回填 video_tags（一次性；带标记，后续由触发器维护）
{
  const done = db.prepare("SELECT 1 FROM meta WHERE k = 'mig_v127_video_tags'").get();
  if (!done) {
    const r = db.prepare(`
      INSERT OR IGNORE INTO video_tags(video_id, space, tag)
      WITH RECURSIVE split(id, space, rest, tag) AS (
        SELECT id, space, COALESCE(tags, '') || ',', ''
        FROM videos WHERE tags IS NOT NULL AND tags <> ''
        UNION ALL
        SELECT id, space, substr(rest, instr(rest, ',') + 1), substr(rest, 1, instr(rest, ',') - 1)
        FROM split WHERE rest <> ''
      )
      SELECT id, space, trim(tag) FROM split WHERE trim(tag) <> ''
    `).run();
    db.prepare("INSERT INTO meta(k, v) VALUES ('mig_v127_video_tags', 1) ON CONFLICT(k) DO UPDATE SET v = 1").run();
    if (r.changes) console.log(`[db] 回填标签索引 ${r.changes} 条`);
  }
}

// 每次启动按真值重建统计表（几十毫秒），自愈防漂移
db.exec(`
  DELETE FROM video_stats;
  INSERT INTO video_stats(space, count, bytes)
  SELECT space, COUNT(*), COALESCE(SUM(size), 0) FROM videos GROUP BY space;

  DELETE FROM video_uploader_stats;
  INSERT INTO video_uploader_stats(space, uploader_id, count)
  SELECT space, COALESCE(uploader_id, ''), COUNT(*) FROM videos GROUP BY space, COALESCE(uploader_id, '');
`);

// 首次回填 videos.download_count（一次性；之后由 downloads 触发器增量维护）
{
  if (!db.prepare("SELECT 1 FROM meta WHERE k = 'mig_v127_download_count'").get()) {
    db.exec("UPDATE videos SET download_count = (SELECT COUNT(*) FROM downloads d WHERE d.video_id = videos.id)");
    db.prepare("INSERT INTO meta(k, v) VALUES ('mig_v127_download_count', 1) ON CONFLICT(k) DO UPDATE SET v = 1").run();
    console.log('[db] 回填 videos.download_count');
  }
}

// 数据版本触发器：任一相关表写入都让数据版本 +1（读缓存据此立即失效）
for (const t of ['videos', 'comments', 'downloads', 'requests', 'request_claims', 'users',
  'ai_video_jobs', 'ai_downloads', 'scripts', 'props']) {
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS trg_ver_${t}_ai AFTER INSERT ON ${t} BEGIN
      UPDATE meta SET v = v + 1 WHERE k = 'data_version';
    END;
    CREATE TRIGGER IF NOT EXISTS trg_ver_${t}_au AFTER UPDATE ON ${t} BEGIN
      UPDATE meta SET v = v + 1 WHERE k = 'data_version';
    END;
    CREATE TRIGGER IF NOT EXISTS trg_ver_${t}_ad AFTER DELETE ON ${t} BEGIN
      UPDATE meta SET v = v + 1 WHERE k = 'data_version';
    END;
  `);
}

// FTS5 trigram 搜索索引：>=3 字符的子串搜索走全文索引（O(匹配)），1–2 字短词仍回退 LIKE
let ftsReady = false;
try {
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS videos_fts USING fts5(
      title, orig_name, tags, content='videos', content_rowid='rowid', tokenize='trigram'
    );
    CREATE TRIGGER IF NOT EXISTS trg_vfts_ai AFTER INSERT ON videos BEGIN
      INSERT INTO videos_fts(rowid, title, orig_name, tags)
      VALUES (new.rowid, new.title, new.orig_name, new.tags);
    END;
    CREATE TRIGGER IF NOT EXISTS trg_vfts_ad AFTER DELETE ON videos BEGIN
      INSERT INTO videos_fts(videos_fts, rowid, title, orig_name, tags)
      VALUES ('delete', old.rowid, old.title, old.orig_name, old.tags);
    END;
    CREATE TRIGGER IF NOT EXISTS trg_vfts_au AFTER UPDATE OF title, orig_name, tags ON videos BEGIN
      INSERT INTO videos_fts(videos_fts, rowid, title, orig_name, tags)
      VALUES ('delete', old.rowid, old.title, old.orig_name, old.tags);
      INSERT INTO videos_fts(rowid, title, orig_name, tags)
      VALUES (new.rowid, new.title, new.orig_name, new.tags);
    END;
  `);
  if (!db.prepare("SELECT 1 FROM meta WHERE k = 'mig_v127_fts'").get()) {
    const t0 = Date.now();
    db.exec("INSERT INTO videos_fts(videos_fts) VALUES('rebuild')");
    db.prepare("INSERT INTO meta(k, v) VALUES ('mig_v127_fts', 1) ON CONFLICT(k) DO UPDATE SET v = 1").run();
    console.log(`[db] FTS 搜索索引已构建（${Date.now() - t0}ms）`);
  }
  ftsReady = true;
} catch (e) {
  console.warn('[db] FTS5 搜索索引不可用，搜索回退 LIKE:', e.message);
}
db.ftsReady = ftsReady;

// 首次建完索引后跑一次 ANALYZE，让查询规划器有统计信息（之后由 SQLite 自动维护统计）
try {
  if (!db.prepare("SELECT 1 FROM meta WHERE k = 'mig_v127_analyze'").get()) {
    db.exec('ANALYZE');
    db.prepare("INSERT INTO meta(k, v) VALUES ('mig_v127_analyze', 1) ON CONFLICT(k) DO UPDATE SET v = 1").run();
    console.log('[db] 已执行 ANALYZE（查询规划统计）');
  }
} catch (e) {
  console.warn('[db] ANALYZE 失败（不影响功能）:', e.message);
}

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
