# tk-selector v1.28.0 发布与验证说明

## 目标（P1 收尾，按 v1.27 实测结果取真正有收益、低风险的两项）

1. **并发槽优先级**：避免后台体检把播放转码/上传缩略图堵在 FIFO 后面（低配 NAS 上 `MEDIA_CONCURRENCY=1`）。
2. **历史失败体检自动补检**：v1.27 修复了 timeout 浮点 bug，但生产库仍有 ~370 条旧失败记录；改为夜间低峰、限额、只补检一次，无需人工分批。

## 代码改动

- `server/lib/ffspawn.js`：`makeSlot` 改为 `{high, low}` 两级队列，`withSlot(work, { priority })`，默认 `high`；名额释放时先给高优先级。导出 `makeSlot` 供测试。
- `server/lib/qc.js`、`server/lib/phash.js`：体检解码与抽帧传 `{ priority: 'low' }`。
- `server/db.js`：迁移 `videos.qc_retries INTEGER NOT NULL DEFAULT 0`。
- `server/lib/qcworker.js`：新增 `maybeAutoRetry()` / `inRetryWindow()`；在 20s 定时 tick 空闲时（无正处理、无 pending、在时间窗口内、距上次 ≥ `QC_RETRY_GAP_MS`）选一条
  `space='daily' AND qc_status='failed' AND meta_failed=0 AND qc_retries=0 AND qc_flags='qcfailed' AND duration>15 AND duration<75 AND duration*4000 <> CAST(duration*4000 AS INTEGER)` 的最旧 bug 命中记录 → `qc_status='pending', qc_retries+1`，并记录 `meta.qc_retry_at`。
  环境变量：`QC_RETRY_ENABLED`（默认 1）、`QC_RETRY_GAP_MS`（默认 300000）、`QC_RETRY_START_HOUR`（默认 0）、`QC_RETRY_END_HOUR`（默认 7）。
- `server/routes/stats.js`：`/api/stats` 增加 `qcFailed`、`qcRetryLeft`。

## P1 评估后未做的项（附证据）

| 计划项 | 结论 | 证据 |
|---|---|---|
| VAAPI 硬件转码 | **不可用，未启用** | 宿主 `/dev/dri/renderD128` 存在，镜像内 ffmpeg 有 `h264_vaapi`；但临时容器映射设备后 `Failed to initialise VAAPI connection: -1 (unknown libva error)`（缺 Intel media 驱动）。需重建镜像装驱动，且 Celeron 驱动支持不确定，故不做。 |
| QC 单次解码合并 pHash | **收益太小，未改** | 体检本身就是一次 ffmpeg 解码跑完 blackdetect/freezedetect/cropdetect/ebur128；pHash 只是 3 次 `-ss` 短抽帧（每帧只解到目标帧），与整段解码比可忽略；合并会改变抽样时间点、破坏与历史 hash 的可比性。 |
| 代理按需/分级 | **已是按需** | `proxy.queue` 只在播放接口与手动转码触发，无预生成；`needsProxy` 仅对非 H.264/10bit/超 1080/高码率生成。 |
| 1–2 字短词搜索 | **保留 LIKE 回退** | FTS5 trigram 需要 ≥3 字符；1–2 字走 LIKE。生产规模（1.3k–8k 行）为毫秒级；100× 合成下约 3.5s 属于已知边界，列入后续（如需可加 bigram 索引或 worker）。 |
| 仪表盘冷路径 195ms（100× 合成） | 可接受 | 热路径 1.5ms；生产规模下冷路径约十毫秒级。 |

## 验证

- `node scripts/verify-scripts.mjs`：**484 通过 / 0 失败**（新增 9 条：优先级顺序、qc/phash 低优先级、迁移列、窗口判定、自动补检幂等与候选筛选、stats 字段）。
- `node scripts/verify-recovery.mjs`：通过。
- 生产验证（部署后）：手动触发一次 `maybeAutoRetry`（放全天窗口）→ 该记录变 `pending` → 队列处理后变 `done`（说明已修复可成功重检），其余由夜间自动完成。

## 部署（NAS 增量）

```sh
# 备份 → 解压 → 增量构建（FROM tk-selector:1.27.0）→ compose image 改 1.28.0 → up -d --no-build
# 验收：/api/version=1.28.0、healthy、qc_retries 列存在、数据计数一致、qcFailed/qcRetryLeft 可查
```

回滚：把 `docker-compose.yml` 的 image 改回 `tk-selector:1.27.0` 后 `docker compose up -d --no-build tk-selector`（旧镜像保留；新增列向后兼容）。

## 夜间补检观察

- 每小时约 12 条（间隔 5 分钟、单条 40–60 秒），7 小时夜窗约 70–80 条/晚；生产 ~370 条预计 5–6 个夜晚消化完。
- 想加快：`QC_RETRY_GAP_MS=180000`（间隔 3 分钟）；想更保守：`QC_RETRY_START_HOUR=1 QC_RETRY_END_HOUR=6`。观察 `/api/stats` 的 `qcRetryLeft` 下降、`qcFailed` 下降即可。
