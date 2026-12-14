import { fetch } from './session-fetch.mjs';
// 独立临时库和真实 FFmpeg。不会接触运行中的工作台或外部 AI。
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { setTimeout as wait } from 'node:timers/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const data = mkdtempSync(join(tmpdir(), 'tk-recovery-'));
const media = join(data, 'media');
Object.assign(process.env, {
  HOST: '127.0.0.1', DATA_DIR: data, MEDIA_DIR: media, DB_PATH: join(data, 'app.db'),
  SCAN_DIR: join(data, 'watch'), SCAN_INTERVAL: '0', NOTIFY_ENABLED: '0',
  AI_ENABLED: '0', AIVIDEO_ENABLED: '0', QC_ENABLED: '0', PROXY_ENABLED: '1',
  FFMPEG_NICE: '0', FFMPEG_THREADS: '1', MEDIA_CONCURRENCY: '1',
});
const db = require('../server/db');
let child;
async function until(check) {
  for (let i = 0; i < 250; i++) {
    assert.equal(child?.exitCode ?? null, null, '服务意外退出');
    if (await check()) return;
    await wait(100);
  }
  throw new Error('等待超时');
}
async function start() {
  const socket = createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  process.env.PORT = String(socket.address().port);
  socket.close();
  await once(socket, 'close');
  const url = 'http://127.0.0.1:' + process.env.PORT;
  child = spawn(process.execPath, ['server/index.js'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    stdio: ['ignore', 'ignore', 'inherit'], windowsHide: true,
  });
  await until(() => fetch(url + '/readyz', { signal: AbortSignal.timeout(2000) }).then(r => r.ok, () => false));
  return url;
}
async function stop() {
  if (!child || child.exitCode !== null || child.signalCode) return;
  const closed = once(child, 'close');
  child.kill();
  await closed;
}
try {
  const { ffmpegCmd, withSlot } = require('../server/lib/ffspawn');
  const { args } = ffmpegCmd(['-i', 'src', '-c:v', 'libx264', 'out.mp4']);
  assert.deepEqual(args.slice(-3), ['-threads', '1', 'out.mp4']);
  let active = 0;
  await Promise.all(Array.from({ length: 6 }, () => withSlot(async () => {
    assert.equal(++active, 1);
    await wait(5);
    active--;
  })));
  const dir = join(media, 'daily', '2026-01-01');
  mkdirSync(dir, { recursive: true });
  const src = join(dir, 'test.mp4');
  execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=15',
    '-t', '2', '-c:v', 'mpeg4', src], { windowsHide: true });
  db.prepare(`INSERT INTO videos(id,space,file_path,shoot_date,size,created_at,updated_at,codec,qc_status)
    VALUES('test','library','library/2026-01-01/test.mp4','2026-01-01',?,1,1,'mpeg4','skipped')`).run(statSync(src).size);
  const url = await start();
  const row = () => db.prepare("SELECT * FROM videos WHERE id='test'").get();
  assert.equal(row().space, 'daily');
  assert.equal(row().qc_status, 'pending');
  const login = await fetch(url + '/api/login', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: process.env.ADMIN_NAME || '管理员', password: process.env.ADMIN_PASSWORD || 'tkadmin2026' }),
  });
  const { user, mediaToken } = await login.json();
  const headers = { 'x-user-id': user.id };
  assert.equal((await globalThis.fetch(url + '/api/me', { headers })).status, 401);
  assert.equal((await fetch(url + '/api/me?t=' + mediaToken)).status, 401);
  assert.equal((await fetch(url + '/api/me', { headers })).status, 200);
  db.exec('BEGIN IMMEDIATE');
  try {
    const play = await fetch(url + '/api/videos/test/play', { headers, signal: AbortSignal.timeout(5000) });
    assert.equal(play.status, 200);
    assert.equal(play.headers.get('x-play-source'), 'original');
    await play.arrayBuffer();
    assert.equal((await fetch(url + '/healthz')).status, 200);
  } finally { db.exec('ROLLBACK'); }
  assert.equal((await fetch(url + '/api/logout', { method: 'POST', headers })).status, 204);
  assert.equal((await fetch(url + '/api/me', { headers })).status, 401);
  await stop();
  db.exec("UPDATE videos SET proxy_state='running' WHERE id='test'");
  await start();
  await until(() => ['done', 'failed'].includes(row().proxy_state));
  assert.equal(row().proxy_state, 'done');
  assert.ok(statSync(join(media, 'proxies', 'test.mp4')).size > 4096);
  await stop();
  child = null;
  console.log('PASS 线程位置、共享并发、对账、写锁回退、重启自动续跑');
  const originalFetch = globalThis.fetch;
  const cfg = require('../server/config').aiVideo;
  Object.assign(cfg, { enabled: true, apiKey: 'mock', pollMs: 20 });
  const ai = require('../server/lib/aivideo');
  let release;
  globalThis.fetch = async (url, opts) => opts.method === 'POST'
    ? Response.json({ id: 'mock-remote' })
    : new Promise(resolve => { release = () => resolve(Response.json({ status: 'running', progress: 15 })); });
  try {
    const job = ai.enqueue({ model: 'wan-3.0', prompt: 'mock', params: {}, createdBy: headers['x-user-id'] });
    await until(() => !!release);
    ai.cancel(job.id);
    release();
    await until(() => !ai.state.busy);
    assert.equal(db.prepare('SELECT status FROM ai_video_jobs WHERE id=?').get(job.id).status, 'canceled');
    console.log('PASS 取消任务后迟到的轮询不会覆盖状态');
    await wait(400);
  } finally { globalThis.fetch = originalFetch; }
} finally {
  await stop();
  db.close();
  rmSync(data, { recursive: true, force: true, maxRetries: 3 });
}
