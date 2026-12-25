# tk-selector v1.29.0 发布与验证说明

## 背景（过夜观察）

v1.28.0 的夜间自动补检首夜成绩：**85 条补检全部 done（0 失败）**，`qc done 931→1016`、`failed 379→294`、`qcRetryLeft 363→278`；容器 `healthy / restarts=0`，`errors.log` 无新增。

同时排查剩余失败时发现两类遗留：

1. **79 条 `duration=0` 素材**（Dec 2–22 早期 ffprobe 瞬时失败入库、当时还没有 `meta_failed` 标记）：字段 `duration/width/height/codec/fps` 为空，其中 8 条体检 `failed`、70 条 `done`（done 的体检分是在 duration=0 下算的，口径失真）。
2. **5 条整数时长体检失败**（15–75s，`duration*4000` 为整数，瞬时资源不足）不在 v1.28 的「非整数」补检条件里。

## 代码改动

- **新增 `server/lib/metarepair.js`**
  - 候选：`space='daily' AND (duration IS NULL OR duration=0) AND COALESCE(meta_failed,0)=0`
  - 节流：`META_REPAIR_ENABLED`（默认 1）、`META_REPAIR_GAP_MS`（默认 300000，最小 60s）、`META_REPAIR_START_HOUR`/`END_HOUR`（默认 0/7，可跨零点）
  - 流程：`media.probe(abs, { priority: 'low' })` → 成功则更新 `duration/width/height/codec/pix_fmt/fps/has_audio`，并置 `qc_status='pending', qc_flags='', qc_score=NULL, qc_retries=qc_retries+1`（体检重算一次）；失败/文件缺失则 `meta_failed=1`；节流时间戳存 `meta.meta_repair_at`
  - 由 `server/index.js` 在 qcworker 之后 `start()`；存储时间戳后即使重启也不会连发
- **`server/lib/media.js`**：`probe(file, { priority })` 支持把 probe 槽优先级设为 `low`（上传等默认 `high`）
- **`server/lib/qcworker.js`**：补检候选去掉 `duration*4000 <> CAST(...)` 条件（保留 15–75s、`qc_retries=0`、`qcfailed`、`meta_failed=0`）
- **`server/routes/stats.js`**：`qcRetryLeft` 同步放宽；新增 `metaBroken`
- **`scripts/verify-scripts.mjs`**：测试服务 env 加 `QC_RETRY_ENABLED=0`、`META_REPAIR_ENABLED=0`（避免跨小时/跨环境干扰，后台维护逻辑改为在测试进程内显式调用验证）；新增/调整 6 条断言

## 预期效果

- 79 条零时长素材字段补全（时长/分辨率/编码恢复，前端不再显示未知时长）；其中 8 条 failed 进体检重算；70 条 done 也重算一次修正口径。
- 补检候选：278（浮点 bug）+ 5（整数失败）+ 约 6（修复后成为 failed 的零时长）≈ 289 条；每晚 `QC_RETRY` 约 84 条 + `META_REPAIR` 约 84 条（两条定时并行，均夜间低峰），全部消化约 2 晚，实际受限于体检单条 40–60 秒串行队列。
- 若某零时长文件真实损坏：probe 失败 → `meta_failed=1`，不再重试；若体检再失败：`qc_retries=1`，不再循环。

## 验证

- `node scripts/verify-scripts.mjs`：**490 通过 / 0 失败**（新增/调整：整数时长补检命中、10s 越界不补检、已补检不重复、元数据修复补全+重排体检、缺失文件标 meta_failed、无候选返回 empty、stats.metaBroken 递减与字段类型）
- `node scripts/verify-recovery.mjs`：通过
- 部署后手动触发 1 条生产 `maybeRepair` 验证（放全天窗口）→ 检查元数据字段与 `qc_status=pending` → 等体检完成后确认 `done`。

## 部署（NAS 增量）

备份 → 上传解压 → `Dockerfile.incremental FROM tk-selector:1.28.0` 构建 `tk-selector:1.29.0` → compose 标签改 1.29.0 → `up -d --no-build` → 验收 `/api/version`、数据计数、`metaBroken`、`qcRetryLeft`、健康状态与启动日志。
回滚：compose 改回 `tk-selector:1.28.0` 后 `up -d --no-build`（无新列、完全兼容）。
