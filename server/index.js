'use strict';
const asyncRoute = require('./lib/asyncRoute');
const express = require('express');
const path = require('path');
const fs = require('fs');
const config = require('./config');
/* ---------------- 崩溃兜底 ----------------
 * Node 默认遇未捕获异常会直接退出；这里额外做两件事：
 *   1) 把现场写进 <data>/logs/crash.log（容器日志会被轮转，排障时常已丢）
 *   2) 明确以非 0 退出，交给 Docker 的 restart: unless-stopped 立即拉起
 * 说明：容器「活着但卡死」的情况由 NAS 上的 watchdog 脚本按健康检查处理。
 */
function logCrash(kind, err) {
  const line = `[${new Date().toISOString()}] ${kind}: ${err?.stack || err?.message || err}\n`;
  try {
    const dir = path.join(config.dataDir, 'logs');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'crash.log');
    fs.appendFileSync(file, line);
    if (fs.statSync(file).size > 256 * 1024) {
      // 只留最近 128KB，避免长期跑下来把磁盘吃满
      const buf = fs.readFileSync(file);
      fs.writeFileSync(file, buf.subarray(buf.length - 128 * 1024));
    }
  } catch { /* 日志失败不影响退出 */ }
  console.error(`[fatal] ${kind}:`, err);
}

let exiting = false;
function bail(kind, err) {
  logCrash(kind, err);
  if (exiting) return;
  exiting = true;
  // 留一点时间把日志刷到 stdout，然后主动退出让容器被重启
  setTimeout(() => process.exit(1), 100);
}
process.on('uncaughtException', err => bail('uncaughtException', err));
process.on('unhandledRejection', err => bail('unhandledRejection', err));

const db = require('./db');
const scanner = require('./lib/scanner');
const { requireUser } = require('./middleware');
const app = express();
let stopping = false;
app.disable('x-powered-by');
app.set('trust proxy', true);

app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true, limit: '2mb' }));

// 文本响应 gzip（JSON / JS / CSS / HTML 等；视频/图片/zip 自动直通）
app.use(require('./lib/compress'));

// 简单访问日志
app.use((req, res, next) => {
  const t = Date.now();
  res.on('finish', () => {
    if (req.path.startsWith('/api') && res.statusCode >= 400) {
      console.warn(`[http] ${req.method} ${req.path} ${res.statusCode} ${Date.now() - t}ms`);
    }
  });
  next();
});

app.get('/healthz', (req, res) => res.json({ ok: true, ts: Date.now() }));

app.get('/readyz', (req, res) => {
  try {
    if (stopping) return res.sendStatus(503);
    db.prepare('SELECT id FROM users LIMIT 1').get();
    for (const dir of [config.dataDir, config.mediaDir]) fs.accessSync(dir, fs.constants.R_OK | fs.constants.W_OK);
    res.json({ ok: true });
  } catch { res.status(503).json({ ok: false }); }
});

// 版本自检：用来确认镜像里到底是哪份代码
const pkg = require('../package.json');
app.get('/api/version', (req, res) => {
  let mtime = null;
  try {
    mtime = fs.statSync(path.join(__dirname, '..', 'public', 'index.html')).mtime.toISOString();
  } catch { /* ignore */ }
  res.json({
    name: pkg.name,
    version: pkg.version,
    node: process.version,
    uptimeSec: Math.round(process.uptime()),
    startedAt: new Date(Date.now() - process.uptime() * 1000).toISOString(),
    frontendBuiltAt: mtime,
  });
});

app.use('/api', require('./routes/users'));
app.use('/api', require('./routes/videos'));
app.use('/api', require('./routes/comments'));
app.use('/api', require('./routes/downloads'));
app.use('/api', require('./routes/requests'));
app.use('/api', require('./routes/props'));
app.use('/api', require('./routes/stats'));
app.use('/api', require('./routes/dashboard'));
app.use('/api', require('./routes/scripts'));
app.use('/api', require('./routes/settings'));
app.use('/api', require('./routes/aivideo'));

// 服务重启时把卡在 pending/running 的拆解任务标记为失败（否则永远「拆解中」）
require('./lib/scriptgen').recoverStale();

// 手动触发目录扫描
app.post('/api/scan', requireUser, asyncRoute(async (req, res) => {
  const result = await scanner.scanNow({ reason: `manual:${req.user.name}`, uploaderId: null });
  res.json({ result, state: scanner.state });
}));
app.get('/api/scan/status', requireUser, (req, res) => res.json(scanner.state));

// 静态资源
const publicDir = path.join(config.root, 'public');
// 带版本号（?v=）的 css/js 内容不可变，可长期强缓存；HTML 与未带版本号的资源仍每次回源校验
app.use((req, res, next) => {
  res.locals.assetVersioned = (req.method === 'GET' || req.method === 'HEAD') && !!req.query?.v;
  next();
});
app.use(express.static(publicDir, {
  index: false,
  setHeaders(res, filePath) {
    if (/\.(css|js|mjs)$/i.test(filePath)) {
      res.setHeader('Cache-Control', res.locals.assetVersioned
        ? 'public, max-age=31536000, immutable'
        : 'no-cache, must-revalidate');
    } else if (/\.html$/i.test(filePath)) {
      res.setHeader('Cache-Control', 'no-cache, must-revalidate');
    } else {
      res.setHeader('Cache-Control', 'public, max-age=3600');
    }
  },
}));

// SPA 兜底
app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api')) return next();
  const index = path.join(publicDir, 'index.html');
  if (!fs.existsSync(index)) return res.status(500).send('前端未构建');
  res.setHeader('Cache-Control', 'no-cache, must-revalidate');
  res.sendFile(index);
});

app.use((req, res) => res.status(404).json({ error: '接口不存在' }));

// 统一错误处理
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (/^SQLITE_(BUSY|LOCKED)/.test(err.code)) {
    console.warn('[db] 写入繁忙', req.method, req.path);
    return res.set('Retry-After', '2').status(503).json({ error: '数据库繁忙，请稍后重试' });
  }
  const status = err.status || (err.code === 'LIMIT_FILE_SIZE' ? 413 : 500);
  if (status >= 500) console.error('[error]', err);
  res.status(status).json({
    error: err.code === 'LIMIT_FILE_SIZE'
      ? `单个文件超过 ${Math.round(config.maxUploadBytes / 1024 / 1024)}MB 限制`
      : err.message || '服务器错误',
  });
});

const server = app.listen(config.port, config.host, () => {
  console.log(`\n  TK 选片工作台 → http://${config.host}:${config.port}`);
  console.log(`  数据目录   ${config.dataDir}`);
  console.log(`  媒体目录   ${config.mediaDir}`);
  console.log(`  扫描目录   ${config.scanDir} (${config.scanMode})`);
  try {
    // 对账已改为分页异步：小库一次完成，大库逐批让出事件循环，不再阻塞启动与健康检查
    require('./lib/reconcile').reconcileMedia()
      .catch(e => console.warn('[reconcile] 启动对账失败:', e.message));
  } catch (e) { console.warn('[reconcile] 启动对账失败:', e.message); }
  try { require('./lib/proxy').start(); } catch (e) { console.warn('[proxy] 启动失败:', e.message); }
  scanner.startScheduler();
  try { require('./lib/qcworker').start(); } catch (e) { console.warn('[qc] 启动失败:', e.message); }
  try { require('./lib/metarepair').start(); } catch (e) { console.warn('[metarepair] 启动失败:', e.message); }
  try { require('./lib/aivideo').start(); } catch (e) { console.warn('[aivideo] 启动失败:', e.message); }
});

function shutdown() {
  if (stopping) return;
  stopping = true;
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 8500).unref();
}
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);

module.exports = app;
