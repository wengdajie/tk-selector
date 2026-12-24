# 群晖增量升级 · v1.27.0（100× 读路径 / 体检修复 / 对账异步 / 压缩）

本次只改源码与静态资源：**无依赖变化**。数据库新增若干索引、触发器与物化表（全部幂等自动迁移，不删数据），
沿用增量方式：以线上 `tk-selector:1.26.1` 为基础构建，不改 `data` 卷。

## 本次变更

### 正确性
- `server/lib/qc.js`：体检超时改用 `Math.round` 整数（`qcTimeout()`）。旧实现 `duration * 4000` 对 15–75 秒
  非整数时长会得到带小数的毫秒，`execFile` 直接抛 `RangeError: timeout out of range`，导致该区间
  351/358 条体检失败且永不重试。修复后 100% 正常入队体检。

### 读路径（把数据量 N 从请求路径拿掉）
- `server/db.js` 幂等迁移：
  - 索引：`videos(space, created_at DESC)`、`(space, shoot_date DESC, status)`、`(space, uploader_id)`、
    `(space, stage, created_at DESC)`、`(space, status, created_at DESC)`、`(rated_by, updated_at)` 部分索引、
    `(rating)`、`(qc_status, space, qc_score)`、`(sim_of)` 部分索引、`(id, uploader_id, space, created_at)`、
    `(created_at, space, uploader_id, status, size, duration, stage, rating)`、
    `(uploader_id, created_at, space, status, size, duration, stage, rating, download_count)`、
    `downloads(created_at, video_id, user_id)`，以及评论/认领的时间与人员索引；删除被覆盖的旧索引。
  - 物化表（触发器在任意写入连接上自动维护，含脚本/测试直连 SQL）：
    - `video_tags(video_id, space, tag)`：标签分面/筛选，不再扫全表拆逗号串；
    - `video_stats(space, count, bytes)`：列表总数与容量统计；
    - `video_uploader_stats(space, uploader_id, count)`：上传者分面 O(用户数)；
    - `meta.data_version` 全局数据版本号（读缓存据此立即失效）；
    - `videos.download_count`（下载触发器增量维护，业绩全量口径不再逐条联表）。
  - `videos_fts`（FTS5 trigram，外置内容表）：≥3 字符的搜索走全文索引并随标题/原名/标签写入实时同步；
    1–2 字短词仍使用 LIKE（trigram 不支持短于 3 字符）。
  - 首次迁移后执行一次 `ANALYZE`。
- `server/routes/videos.js`：列表 4 个逐行相关子查询改为按当前页 60 条批量聚合；标签分面走 `video_tags`；
  上传者分面无筛选时走物化表；列表结果用 `readcache`（按数据版本失效）。
- `server/routes/dashboard.js` / `stats.js`：团队/评分/体检/容量改走索引与 `video_stats`；区间下载按
  「先按 video 聚合再关联」避免全表探测；全部包 `readcache`（8–10s TTL + 写版本立即失效）。
- `server/lib/readcache.js`（新）：有界 LRU（200 条）+ 数据版本号校验收发。

### 启动对账与静态交付
- `server/lib/reconcile.js`：改为分页异步（每 500 行 / 50 目录让出事件循环），日志只打印摘要 + 前 20 条明细，
  不再在 10 万级素材时输出十几 MB stderr；小库保持启动即完成（兼容旧行为与测试）。
- `server/lib/compress.js`（新）：原生 zlib 的 gzip 中间件（JSON/JS/CSS/HTML/CSV 等文本；视频/图片/zip 直通）。
- `server/index.js`：带 `?v=` 的静态 CSS/JS 设 `Cache-Control: public, max-age=31536000, immutable`，HTML 保持回源校验。

## 实测收益（1×/10×/100× 副本，本机 warm，冷路径=写 props 清缓存后）

| 接口 | 1× 冷 | 10× 冷 | 100× 冷 | 100× 热（缓存） | 旧版 100× |
|---|---:|---:|---:|---:|---:|
| 列表 60 条（含分面） | 8.2ms | 9.0ms | **13.7ms** | 3.8ms | 3,467ms |
| 列表 200 条 | 14.4ms | 21.1ms | **31.3ms** | 7.3ms | — |
| 列表 + 搜索（≥3 字） | 3.0ms | 8.9ms | **16.2ms** | 2.4ms | 3,596ms |
| 视频详情 | 1.7ms | 1.6ms | **2.2ms** | 1.8ms | 136ms |
| 仪表盘 14 天 | 10.0ms | 27.4ms | **195ms** | 1.5ms | 6,109ms |
| 角标统计 | 1.6ms | 3.9ms | **25.0ms** | 0.7ms | 1,556ms |
| 成员工作量 | 3.0ms | 13.8ms | **153ms** | 1.1ms | 3,589ms |

- 1–2 字短词搜索仍走 LIKE（100× 数据下约 3.5s，10× 下 40ms）；当前磁盘物理上限约 6× 当前数据量，
  该路径在可达规模内为几十毫秒，已列入 P1 观察项。
- 100× 时冷仪表盘 195ms 是全部剩余查询串行成本；写缓存失效只在有写入后的首次请求发生，热路径 1.5ms。
- 启动对账 100× 从「9.2s 同步 + 13 万行日志（真实运行 16MB）」变为异步分批约 11s 后台执行、只输出 21 行日志，
  期间健康检查可正常响应。
- 首屏静态：CSS 146.6KB→28.0KB(gzip)、JS 209.3KB→57.7KB，并改为一年 immutable 缓存。

## 升级步骤（增量，保留数据）

1. 备份现有 compose/Dockerfile/源码到 `_backup-<时间戳>`，touch `.maintenance`。
2. 上传源码 tar 就地解压；`Dockerfile.incremental` 以 `FROM tk-selector:1.26.1` 为基础 COPY `server`、`public`、
   `package.json`、`docker-entrypoint.sh`。
3. `docker build -f Dockerfile.incremental -t tk-selector:1.27.0 .`；compose 镜像改为 `1.27.0`；
   `docker compose up -d --no-build tk-selector`。
4. 验收：`healthy`、`/api/version`=1.27.0、数据计数不变、日志出现 `[db] 回填... / FTS / ANALYZE` 后正常启动、
   `/api/videos`、`/api/dashboard`、搜索、gzip 头正常；删除 `.maintenance`。
5. 分批重检历史失败体检（见下），观察 `errors.log` 与容器 CPU。

## 历史失败体检分批重检

v1.27.0 只修复了体检逻辑，不会自动重跑历史 `qc_status='failed'`。在容器内按批处理（建议夜间，每批 10–20 条）：

```sh
# 查看待重检数量（15–75 秒区间、旧 timeout bug 命中的记录）
docker exec tk-selector node -e "const D=require('better-sqlite3');const db=new D('/data/app.db');
const rows=db.prepare(\"SELECT id FROM videos WHERE space='daily' AND qc_status='failed' AND duration*4000 > 60000 AND duration*4000 < 300000 LIMIT 10\").all();
for (const r of rows) db.prepare(\"UPDATE videos SET qc_status='pending', qc_score=NULL, qc_flags='' WHERE id=?\").run(r.id);
console.log('requeued', rows.length);"
```

体检队列会按 2 条/轮自动消费；批次之间观察 `SELECT COUNT(*) FROM videos WHERE qc_status='pending'` 归零后再下一批。

## 回滚

旧镜像 `tk-selector:1.26.1` 保留；如需回滚，恢复 `_backup-*` 里的 `docker-compose.yml` 与源码并把镜像改回 1.26.1。
数据库新增的索引/表/触发器向后兼容，旧代码可正常运行（无需删除）。
