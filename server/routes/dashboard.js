'use strict';
const express = require('express');
const db = require('../db');
const config = require('../config');
const readcache = require('../lib/readcache');
const { requireUser } = require('../middleware');
const { ymd } = require('../lib/util');

const r = express.Router();

const DAY = 86400000;

/** 本地日期（容器 TZ 已是 Asia/Shanghai） */
function dayKey(ts) {
  const d = new Date(ts);
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function startOfDay(back = 0) {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.getTime() - back * DAY;
}

/** 解析 YYYY-MM-DD → 当日 00:00 本地时间戳；非法返回 null */
function parseDay(str) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(str || ''));
  if (!m) return null;
  const y = +m[1], mo = +m[2], d = +m[3];
  const dt = new Date(y, mo - 1, d);
  if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) return null;
  dt.setHours(0, 0, 0, 0);
  return dt.getTime();
}

const one = (sql, ...p) => db.prepare(sql).get(...p)?.c || 0;
const val = (sql, ...p) => db.prepare(sql).get(...p)?.v || 0;

/** 按天分组的计数，返回 map（可带额外参数，如自定义区间的 until） */
function byDay(sql, sinceTs, ...rest) {
  const map = new Map();
  for (const row of db.prepare(sql).all(sinceTs, ...rest)) map.set(row.d, row.c);
  return map;
}

r.get('/dashboard', requireUser, (req, res) => {
  let days = Math.min(60, Math.max(7, Number(req.query.days) || 14));
  const today = ymd();
  const sot = startOfDay(0);
  const week = startOfDay(6);
  const prevWeek = startOfDay(13);
  const month = startOfDay(29);
  let since = startOfDay(days - 1);

  // 自定义时间范围：since / until 都是 YYYY-MM-DD（含首尾）。给了任一个就按自定义处理。
  // 非法或倒挂直接 400，不静默回落到固定天数（避免用户以为在看自定义区间其实是默认值）。
  const sinceParam = String(req.query.since || '').trim();
  const untilParam = String(req.query.until || '').trim();
  let untilExclusive = null;   // 排他上界（结束日次日 00:00）；null = 到现在，不限制
  if (sinceParam || untilParam) {
    const s = parseDay(sinceParam);
    const e = parseDay(untilParam);
    if (!s || !e) return res.status(400).json({ error: '日期格式需为 YYYY-MM-DD' });
    if (e < s) return res.status(400).json({ error: '结束日期不能早于开始日期' });
    const span = Math.round((e - s) / DAY) + 1;
    if (span > 366) return res.status(400).json({ error: '自定义范围最多 366 天' });
    days = span;
    since = s;
    untilExclusive = e + DAY;
  }
  // SQL 片段：位置参数用 ?，命名参数用 @until
  const untilClause = col => (untilExclusive ? ` AND ${col} < ?` : '');
  const untilNamed = col => (untilExclusive ? ` AND ${col} < @until` : '');
  const untilArg = () => (untilExclusive ? [untilExclusive] : []);
  const named = { since };
  if (untilExclusive) named.until = untilExclusive;

  // 拍摄人员筛选：只影响「区间上传 / 该人素材下载 / 上传明细」，不影响团队与 AI 成片
  const uploaderId = String(req.query.uploaderId || '').trim() || null;
  const upSql = uploaderId ? ' AND uploader_id = ?' : '';
  const upArgs = uploaderId ? [uploaderId] : [];

  // 读缓存：按数据版本号失效（写操作立即失效），8 秒最长 TTL；键包含用户 id（mine 字段因人而异）
  const cacheKey = `dashboard:${req.user.id}:${days}:${since}:${untilExclusive ?? ''}:${uploaderId || ''}`;
  const payload = readcache.get(cacheKey, 8000, () => {

  // ---------- KPI ----------
  const statsRows = db.prepare('SELECT space, count, bytes FROM video_stats').all();
  const statsBySpace = new Map(statsRows.map(r => [r.space, r]));
  const videosTotal = statsRows.reduce((n, r) => n + r.count, 0);
  const videosDaily = statsBySpace.get('daily')?.count || 0;
  const videosLibrary = statsBySpace.get('library')?.count || 0;
  const videosToday = one('SELECT COUNT(*) c FROM videos WHERE created_at >= ?', sot);
  const videosWeek = one('SELECT COUNT(*) c FROM videos WHERE created_at >= ?', week);
  const videosPrevWeek = one('SELECT COUNT(*) c FROM videos WHERE created_at >= ? AND created_at < ?', prevWeek, week);

  const reqTotal = one('SELECT COUNT(*) c FROM requests');
  const reqOpen = one("SELECT COUNT(*) c FROM requests WHERE status='open'");
  const reqClaimed = one("SELECT COUNT(*) c FROM requests WHERE status='claimed'");
  const reqDone = one("SELECT COUNT(*) c FROM requests WHERE status='done'");
  const reqDoneWeek = one("SELECT COUNT(*) c FROM requests WHERE status='done' AND updated_at >= ?", week);
  const reqDonePrevWeek = one("SELECT COUNT(*) c FROM requests WHERE status='done' AND updated_at >= ? AND updated_at < ?", prevWeek, week);
  const reqOverdue = one("SELECT COUNT(*) c FROM requests WHERE status IN ('open','claimed') AND due_date IS NOT NULL AND due_date < ?", today);

  const commentsTotal = one('SELECT COUNT(*) c FROM comments');
  const commentsToday = one('SELECT COUNT(*) c FROM comments WHERE created_at >= ?', sot);
  const commentsWeek = one('SELECT COUNT(*) c FROM comments WHERE created_at >= ?', week);
  const commentsPrevWeek = one('SELECT COUNT(*) c FROM comments WHERE created_at >= ? AND created_at < ?', prevWeek, week);
  const commentedVideos = one('SELECT COUNT(DISTINCT video_id) c FROM comments');

  const downloadsTotal = one('SELECT COUNT(*) c FROM downloads');
  const downloadsToday = one('SELECT COUNT(*) c FROM downloads WHERE created_at >= ?', sot);
  const downloadsWeek = one('SELECT COUNT(*) c FROM downloads WHERE created_at >= ?', week);
  const downloadsPrevWeek = one('SELECT COUNT(*) c FROM downloads WHERE created_at >= ? AND created_at < ?', prevWeek, week);
  const downloadedVideos = one('SELECT COUNT(DISTINCT video_id) c FROM downloads');

  // AI 成片下载（单独记账，避免和素材下载混在一起）
  const aiDownloadsTotal = one('SELECT COUNT(*) c FROM ai_downloads');
  const aiDownloadsToday = one('SELECT COUNT(*) c FROM ai_downloads WHERE created_at >= ?', sot);
  const aiDownloadsWeek = one('SELECT COUNT(*) c FROM ai_downloads WHERE created_at >= ?', week);
  const aiDownloadsRange = one(`SELECT COUNT(*) c FROM ai_downloads WHERE created_at >= ?${untilClause('created_at')}`, since, ...untilArg());

  // ---- 区间内（受 days / 自定义时间 与拍摄人员筛选影响）----
  const rangeUploads = one(`SELECT COUNT(*) c FROM videos WHERE created_at >= ?${upSql}${untilClause('created_at')}`, since, ...upArgs, ...untilArg());
  const rangePicked = one(`SELECT COUNT(*) c FROM videos WHERE created_at >= ? AND status = 'picked'${upSql}${untilClause('created_at')}`, since, ...upArgs, ...untilArg());
  const rangeDlVideo = one(`
    SELECT COUNT(*) c FROM downloads d
    ${uploaderId ? 'JOIN videos v ON v.id = d.video_id' : ''}
    WHERE d.created_at >= ?${uploaderId ? ' AND v.uploader_id = ?' : ''}${untilClause('d.created_at')}
  `, since, ...upArgs, ...untilArg());
  const rangeDlVideos = one(`
    SELECT COUNT(DISTINCT d.video_id) c FROM downloads d
    ${uploaderId ? 'JOIN videos v ON v.id = d.video_id' : ''}
    WHERE d.created_at >= ?${uploaderId ? ' AND v.uploader_id = ?' : ''}${untilClause('d.created_at')}
  `, since, ...upArgs, ...untilArg());
  const rangeStorage = Number(val(`SELECT COALESCE(SUM(size),0) v FROM videos WHERE created_at >= ?${upSql}${untilClause('created_at')}`, since, ...upArgs, ...untilArg()));
  // 区间内被下载过的「不同视频」总数（全局去重，成本核算按条算时用这个）
  const rangeDlRefs = one(`
    SELECT COUNT(DISTINCT ref) c FROM (
      SELECT video_id AS ref FROM downloads WHERE created_at >= ?${untilClause('created_at')}
      UNION ALL
      SELECT job_id AS ref FROM ai_downloads WHERE created_at >= ?${untilClause('created_at')}
    )`, since, ...untilArg(), since, ...untilArg());

  const ratedCount = one('SELECT COUNT(*) c FROM videos WHERE rating > 0');
  const avgRating = Number(val('SELECT ROUND(AVG(rating),2) v FROM videos WHERE rating > 0'));
  const fiveStar = one('SELECT COUNT(*) c FROM videos WHERE rating = 5');
  const fourPlus = one('SELECT COUNT(*) c FROM videos WHERE rating >= 4');

  const members = one('SELECT COUNT(*) c FROM users WHERE active=1');
  const storageBytes = statsRows.reduce((n, r) => n + r.bytes, 0);
  const pickedCount = one("SELECT COUNT(*) c FROM videos WHERE status='picked'");

  // 投放体检
  const qcPending = one("SELECT COUNT(*) c FROM videos WHERE qc_status='pending'");
  const qcBad = one("SELECT COUNT(*) c FROM videos WHERE qc_status='done' AND qc_score < 80");
  const qcOk = one("SELECT COUNT(*) c FROM videos WHERE qc_status='done' AND qc_score >= 80");
  const qcAvg = Number(val("SELECT ROUND(AVG(qc_score),1) v FROM videos WHERE qc_status='done'"));
  const simCount = one('SELECT COUNT(*) c FROM videos WHERE sim_of IS NOT NULL');

  // 近 7 天有行为的成员（上传/评论/下载/评分/认领）
  const activeMembers = one(`
    SELECT COUNT(DISTINCT uid) c FROM (
      SELECT uploader_id uid FROM videos WHERE uploader_id IS NOT NULL AND created_at >= @w
      UNION SELECT user_id FROM comments WHERE created_at >= @w
      UNION SELECT user_id FROM downloads WHERE created_at >= @w
      UNION SELECT rated_by FROM videos WHERE rated_by IS NOT NULL AND updated_at >= @w
      UNION SELECT user_id FROM request_claims WHERE created_at >= @w
    )`, { w: week });

  // ---------- 趋势 ----------
  const upMap = byDay(`SELECT date(created_at/1000,'unixepoch','localtime') d, COUNT(*) c
                       FROM videos WHERE created_at >= ?${untilClause('created_at')} GROUP BY d`, since, ...untilArg());
  const cmMap = byDay(`SELECT date(created_at/1000,'unixepoch','localtime') d, COUNT(*) c
                       FROM comments WHERE created_at >= ?${untilClause('created_at')} GROUP BY d`, since, ...untilArg());
  const dlMap2 = byDay(`SELECT date(created_at/1000,'unixepoch','localtime') d, COUNT(*) c
                       FROM downloads WHERE created_at >= ?${untilClause('created_at')} GROUP BY d`, since, ...untilArg());
  const aiDlMap = byDay(`SELECT date(created_at/1000,'unixepoch','localtime') d, COUNT(*) c
                       FROM ai_downloads WHERE created_at >= ?${untilClause('created_at')} GROUP BY d`, since, ...untilArg());
  const dnMap = byDay(`SELECT date(updated_at/1000,'unixepoch','localtime') d, COUNT(*) c
                       FROM requests WHERE status='done' AND updated_at >= ?${untilClause('updated_at')} GROUP BY d`, since, ...untilArg());

  // 固定天数：从 days-1 天前到今天；自定义：从 since 到 until，都按时间升序
  const trend = [];
  for (let i = 0; i < days; i++) {
    const d = dayKey(since + i * DAY);
    trend.push({
      date: d,
      uploads: upMap.get(d) || 0,
      comments: cmMap.get(d) || 0,
      downloads: dlMap2.get(d) || 0,
      aiDownloads: aiDlMap.get(d) || 0,
      done: dnMap.get(d) || 0,
    });
  }

  // ---------- 评分分布 ----------
  const distRows = db.prepare(`
    SELECT rating, COUNT(*) c FROM videos WHERE rating BETWEEN 1 AND 5 GROUP BY rating
  `).all();
  const distMap = new Map(distRows.map(x => [x.rating, x.c]));
  const ratingDist = [5, 4, 3, 2, 1].map(star => ({
    star, count: distMap.get(star) || 0,
    pct: ratedCount ? Math.round((distMap.get(star) || 0) / ratedCount * 100) : 0,
  }));

  // ---------- 高分素材 ----------
  const topVideos = db.prepare(`
    SELECT v.id, v.title, v.orig_name, v.thumb_path, v.rating, v.space,
           (SELECT COUNT(*) FROM comments c WHERE c.video_id = v.id) AS comments,
           (SELECT COUNT(*) FROM downloads d WHERE d.video_id = v.id) AS downloads,
           u.name AS uploader_name
    FROM videos v LEFT JOIN users u ON u.id = v.uploader_id
    WHERE v.rating > 0
    ORDER BY v.rating DESC, downloads DESC, v.updated_at DESC
    LIMIT 6
  `).all();

  // ---------- 团队活跃度 ----------
  const team = db.prepare(`
    SELECT u.id, u.name, u.color, u.role,
      (SELECT COUNT(*) FROM comments c WHERE c.user_id = u.id) AS comments,
      (SELECT COUNT(*) FROM downloads d WHERE d.user_id = u.id) AS downloads,
      (SELECT COUNT(*) FROM ai_downloads ad WHERE ad.user_id = u.id) AS ai_downloads,
      (SELECT COUNT(*) FROM videos v WHERE v.rated_by = u.id) AS ratings,
      (SELECT COUNT(*) FROM videos v WHERE v.uploader_id = u.id) AS uploads,
      (SELECT COUNT(*) FROM request_claims rc WHERE rc.user_id = u.id) AS claims,
      (SELECT COUNT(DISTINCT r.id) FROM requests r JOIN request_claims rc ON rc.request_id = r.id
        WHERE rc.user_id = u.id AND r.status = 'done') AS done
    FROM users u WHERE u.active = 1
    ORDER BY (comments + downloads + ratings + uploads + claims) DESC, u.created_at
  `).all();

  // ---------- 拍摄上传明细（区间内，按拍摄人员分组）----------
  const upRows = db.prepare(`
    SELECT v.uploader_id AS id,
           COALESCE(NULLIF(u.name, ''), '目录投递') AS name,
           COALESCE(u.color, '#7A8699') AS color,
           COALESCE(u.role, 'viewer') AS role,
           COUNT(*) AS uploads,
           SUM(CASE WHEN v.status = 'picked' THEN 1 ELSE 0 END) AS picked,
           COALESCE(SUM(v.size), 0) AS bytes,
           COALESCE(SUM(v.duration), 0) AS duration
    FROM videos v LEFT JOIN users u ON u.id = v.uploader_id
    WHERE v.created_at >= @since${untilNamed('v.created_at')}
    GROUP BY v.uploader_id
    ORDER BY uploads DESC, bytes DESC
    LIMIT 30
  `).all(named);
  const dlRows = db.prepare(`
    SELECT v.uploader_id AS id, SUM(x.c) AS downloads, COUNT(*) AS downloaded
    FROM (
      SELECT video_id, COUNT(*) AS c FROM downloads
      WHERE created_at >= @since${untilNamed('created_at')}
      GROUP BY video_id
    ) x
    JOIN videos v ON v.id = x.video_id
    WHERE v.created_at >= @since${untilNamed('v.created_at')}
    GROUP BY v.uploader_id
  `).all(named);
  const dlMap = new Map(dlRows.map(x => [x.id, x]));
  const uploaderStats = upRows.map(x => ({
    ...x,
    downloads: dlMap.get(x.id)?.downloads || 0,
    downloaded: dlMap.get(x.id)?.downloaded || 0,
  }));

  const aiJobsRange = one(`SELECT COUNT(*) c FROM ai_video_jobs WHERE status='succeeded' AND created_at >= ?${untilClause('created_at')}`, since, ...untilArg());

  // ---------- 运营下载明细（区间内按人算，素材 / AI 分开，用来核成本）----------
  // downloads 与 ai_downloads 是两张表，UNION ALL 后一次聚合；COUNT(DISTINCT ref) 给「下了多少条不同的片子」
  const dlAgg = db.prepare(`
    SELECT uid,
           SUM(CASE WHEN is_ai = 1 THEN 1 ELSE 0 END) AS ai,
           SUM(CASE WHEN is_ai = 0 THEN 1 ELSE 0 END) AS video,
           COUNT(*) AS total,
           COUNT(DISTINCT ref) AS distinctRefs,
           MAX(at) AS lastAt
    FROM (
      SELECT user_id AS uid, 0 AS is_ai, video_id AS ref, created_at AS at
        FROM downloads WHERE created_at >= @since${untilNamed('created_at')}
      UNION ALL
      SELECT user_id AS uid, 1 AS is_ai, job_id AS ref, created_at AS at
        FROM ai_downloads WHERE created_at >= @since${untilNamed('created_at')}
    )
    GROUP BY uid
  `).all(named);
  const dlAggMap = new Map(dlAgg.map(x => [x.uid, x]));
  const allUsers = db.prepare('SELECT id, name, color, role FROM users WHERE active = 1 ORDER BY created_at').all();
  const downloadStats = allUsers
    .map(u => {
      const a = dlAggMap.get(u.id) || {};
      return {
        ...u,
        total: a.total || 0,
        video: a.video || 0,
        ai: a.ai || 0,
        distinctRefs: a.distinctRefs || 0,
        lastAt: a.lastAt || null,
      };
    })
    .sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));

  // ---------- 动态流 ----------
  const recentComments = db.prepare(`
    SELECT 'comment' AS type, c.created_at AS at, u.name AS user_name, u.color AS user_color,
           c.body AS text, v.id AS video_id, COALESCE(NULLIF(v.title,''), v.orig_name) AS video_title
    FROM comments c JOIN users u ON u.id = c.user_id LEFT JOIN videos v ON v.id = c.video_id
    ORDER BY c.created_at DESC LIMIT 8
  `).all();
  const recentDownloads = db.prepare(`
    SELECT 'download' AS type, d.created_at AS at, u.name AS user_name, u.color AS user_color,
           '' AS text, v.id AS video_id, COALESCE(NULLIF(v.title,''), v.orig_name) AS video_title
    FROM downloads d JOIN users u ON u.id = d.user_id LEFT JOIN videos v ON v.id = d.video_id
    ORDER BY d.created_at DESC LIMIT 6
  `).all();
  const recentRatings = db.prepare(`
    SELECT 'rating' AS type, v.updated_at AS at, u.name AS user_name, u.color AS user_color,
           CAST(v.rating AS TEXT) AS text, v.id AS video_id,
           COALESCE(NULLIF(v.title,''), v.orig_name) AS video_title
    FROM videos v LEFT JOIN users u ON u.id = v.rated_by
    WHERE v.rated_by IS NOT NULL AND v.rating > 0
    ORDER BY v.updated_at DESC LIMIT 6
  `).all();
  const recentDone = db.prepare(`
    SELECT 'request' AS type, r.updated_at AS at, u.name AS user_name, u.color AS user_color,
           r.title AS text, NULL AS video_id, r.title AS video_title
    FROM requests r LEFT JOIN users u ON u.id = r.created_by
    WHERE r.status = 'done' ORDER BY r.updated_at DESC LIMIT 6
  `).all();
  const activity = [...recentComments, ...recentDownloads, ...recentRatings, ...recentDone]
    .sort((a, b) => b.at - a.at)
    .slice(0, 12);

  // ---------- 我的贡献 ----------
  const me = req.user.id;
  const mine = {
    comments: one('SELECT COUNT(*) c FROM comments WHERE user_id=?', me),
    downloads: one('SELECT COUNT(*) c FROM downloads WHERE user_id=?', me)
      + one('SELECT COUNT(*) c FROM ai_downloads WHERE user_id=?', me),
    ratings: one('SELECT COUNT(*) c FROM videos WHERE rated_by=?', me),
    uploads: one('SELECT COUNT(*) c FROM videos WHERE uploader_id=?', me),
    claims: one('SELECT COUNT(*) c FROM request_claims WHERE user_id=?', me),
    done: one(`SELECT COUNT(DISTINCT r.id) c FROM requests r
               JOIN request_claims rc ON rc.request_id = r.id
               WHERE rc.user_id=? AND r.status='done'`, me),
  };

  return {
    generatedAt: Date.now(),
    today,
    days,
    scanDir: config.scanDir,
    kpi: {
      videosTotal, videosDaily, videosLibrary, videosToday, videosWeek, videosPrevWeek,
      pics: pickedCount,
      requests: { total: reqTotal, open: reqOpen, claimed: reqClaimed, done: reqDone, doneWeek: reqDoneWeek, donePrevWeek: reqDonePrevWeek, overdue: reqOverdue },
      comments: { total: commentsTotal, today: commentsToday, week: commentsWeek, prevWeek: commentsPrevWeek, videos: commentedVideos },
      downloads: {
        total: downloadsTotal, today: downloadsToday, week: downloadsWeek, prevWeek: downloadsPrevWeek, videos: downloadedVideos,
        ai: { total: aiDownloadsTotal, today: aiDownloadsToday, week: aiDownloadsWeek },
      },
      ratings: { rated: ratedCount, avg: avgRating, five: fiveStar, fourPlus, coverage: videosTotal ? Math.round(ratedCount / videosTotal * 100) : 0 },
      qc: { pending: qcPending, bad: qcBad, ok: qcOk, avg: qcAvg, similar: simCount },
      members, activeMembers, storageBytes,
    },
    trend,
    ratingDist,
    topVideos,
    team,
    activity,
    mine,
    // 区间统计（受 days / 自定义时间 + 拍摄人员筛选影响）
    range: {
      days,
      since,
      until: untilExclusive ? untilExclusive - DAY : null,
      sinceDate: dayKey(since),
      untilDate: untilExclusive ? dayKey(untilExclusive - DAY) : dayKey(Date.now()),
      custom: !!untilExclusive,
      uploaderId,
      uploads: rangeUploads,
      picked: rangePicked,
      storageBytes: rangeStorage,
      downloadVideo: rangeDlVideo,
      downloadVideoFiles: rangeDlVideos,
      downloadAi: aiDownloadsRange,
      downloadRefs: rangeDlRefs,
      aiJobs: aiJobsRange,
    },
    uploaderStats,
    downloadStats,
  };
  });

  // generatedAt 每次响应取当前时间（缓存命中也反映本次返回时刻）
  payload.generatedAt = Date.now();
  res.json(payload);
});

module.exports = r;
