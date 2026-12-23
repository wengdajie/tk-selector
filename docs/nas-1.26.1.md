# 群晖增量升级 · v1.26.1（稳定性优化）

本次只改源码/脚本与容器健康检查参数：**无依赖变化、无数据库破坏性迁移**（仅新增 `videos.meta_failed` 列，自动迁移）。
沿用增量方式：以线上 `tk-selector:1.26.0` 为基础构建，不改 `data` 卷。

## 原因

2026-12-23 16:00–16:58 低配 NAS（1.7GB 内存、磁盘 94%）在批量上传 50MB 视频高峰出现：
`database is locked`（体检/转码复位）、大面积 `ffprobe 失败`（实为瞬时资源不足，文件本身正常）、
Docker daemon 无响应、健康检查超时 → 看门狗 `restart` 失败 → 容器停机约 2 分钟。
`crash.log` 为空是因为进程是优雅退出（exit 0），并未抛 JS 异常。

## 本次变更

- `server/lib/ffspawn.js`：新增 `withProbeSlot`（`PROBE_CONCURRENCY`，默认 2，上限 4）。
- `server/lib/media.js`：`probe()` 走 probe 槽，失败重试 1 次（间隔 800ms）。
- `server/lib/dbwrite.js`（新）：`withWriteRetry`，`SQLITE_BUSY/LOCKED` 指数退避重试（最多 4 次）。
- `server/lib/errlog.js`（新）：后台错误写 `data/logs/errors.log`（256KB→128KB 轮转），5 分钟 ≥5 次失败打 `[ALERT]`。
- `server/db.js`：`timeout` 750→1000ms（单线程 Node 不能长等锁，避免外部持锁把 HTTP 拖死）；`wal_autocheckpoint=1000`、`journal_size_limit=8MB`；新增 `videos.meta_failed` 列。
- `server/lib/store.js`：ffprobe 最终失败 → `meta_failed=1`、`qc_status='failed'`、`qc_flags='metafailed'`；入库写入走写重试。
- `server/lib/qcworker.js`：待体检查询排除 `meta_failed`；写操作走写重试；错误进 `errors.log` 并告警。
- `server/lib/proxy.js`：`meta_failed` 不转码（`skipped`）；复位/写状态走重试；错误进 `errors.log`。
- `server/lib/scanner.js` / `reconcile.js`：写操作走重试，扫描中止/对账修复失败进 `errors.log`。
- `server/lib/notify.js`：公网探测超时 8s→3s；成功缓存 10 分钟、失败缓存 60s。
- `Dockerfile`：`HEALTHCHECK` 超时 5s→8s、start-period 20s→40s（增量 Dockerfile 里同样写出该指令以覆盖）。
- `docker-compose.yml`：新增 `PROBE_CONCURRENCY: "2"`（可选，默认即 2）。
- `deploy/watchdog.sh`：Docker 不可用日志限频（10 分钟一条）；健康检查失败但 HTTP 正常时先按资源卡顿处理，连续 10 次（约 20 分钟）才重启；心跳附带磁盘/可用内存，≥92% 磁盘或 ≤120MB 可用内存告警。

## 部署命令（NAS）

```sh
# 1. 备份（含 docker-compose.yml 与 deploy/watchdog.sh）
cd /volume1/docker/tk/tk-selector
touch .maintenance
cp -a docker-compose.yml Dockerfile.incremental deploy server public scripts package.json package-lock.json _backup-$(date +%Y%m%d-%H%M%S)/

# 2. 解压 v1.26.1 源码包后，重写增量 Dockerfile（基于 1.26.0）
cat > Dockerfile.incremental <<'EOF'
FROM tk-selector:1.26.0
WORKDIR /app
COPY server ./server
COPY public ./public
COPY package.json ./
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN sed -i "s/\r$//" /usr/local/bin/docker-entrypoint.sh \
 && chmod +x /usr/local/bin/docker-entrypoint.sh \
 && chown -R app:app /app/server /app/public /app/package.json
HEALTHCHECK --interval=30s --timeout=8s --start-period=40s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
EOF

# 3. 构建并切换（compose image 改为 tk-selector:1.26.1；可加 PROBE_CONCURRENCY: "2"）
docker build --network=none -f Dockerfile.incremental -t tk-selector:1.26.1 .
# 改 compose image 后：
docker compose up -d --no-build tk-selector
```

## 验收

- `/api/version` = `1.26.1`，`/readyz` 正常，容器 `healthy`。
- 数据行数不变（videos/users/downloads/ai_video_jobs 等）；`videos` 自动多出 `meta_failed` 列。
- `data/logs/errors.log` 可写；看门狗日志出现新心跳格式（含磁盘/内存）。
- 批量上传/体检高峰不再大量 `database is locked` / `ffprobe 失败`；healthcheck 不再频繁 unhealthy。

## 回滚

恢复 `_backup-<ts>` 内文件与旧 `image: tk-selector:1.26.0`，`docker compose up -d --no-build tk-selector`；
`videos.meta_failed` 为新增列，旧版本忽略，无需回滚数据卷。
