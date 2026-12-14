# 群晖升级与验收 · v1.24.0

本次提供源码包，需在 NAS 构建镜像或使用已发布的对应镜像。仅重启旧镜像不会更新容器入口。以下操作适用于现有 Compose 项目，示例目录请替换为实际路径。

## 变更前

1. 记录容器名、镜像、端口、卷映射、环境变量、UID/GID 和旧镜像 ID。保留旧镜像与项目目录副本。
2. 在项目根目录创建 `.maintenance` 文件暂停新版看门狗。若装过旧版任务，在 DSM 暂停旧任务。等当前上传、下载和生成任务完成，停止工作台，再备份整个 `data` 卷。确认能恢复 SQLite、原片和 AI 成片。
3. 将 `tk-selector-1.24.0.tar.gz` 解压到独立目录。不要直接覆盖原有项目目录，保留原来的 Compose、环境配置和数据挂载。

## 更新

把解压目录下的 `server`、`public`、`deploy`、`scripts`、`Dockerfile`、`docker-entrypoint.sh`、`package.json` 和 `package-lock.json` 更新到原项目对应位置。注意同步更新公网地址脚本，旧版只用用户 ID 访问接口的方式已停用。

在原 Compose 配置中保留实际端口、卷、UID/GID 和接口配置。构建方式使用 `build: .` 和新标签 `tk-selector:1.24.0`，确认 `restart: unless-stopped`。资源紧张的 NAS 建议设 `MEDIA_CONCURRENCY=1`、`FFMPEG_THREADS=1`、`FFMPEG_NICE=10`。内存限制需结合机器真实负载调整。

使用 Container Manager 重新构建项目，或在原项目目录运行以下命令。以实际映射端口为准。

```sh
docker compose up -d --build tk-selector
docker port tk-selector 8080/tcp
curl -fsS http://127.0.0.1:8899/api/version
curl -fsS http://127.0.0.1:8899/readyz
docker inspect -f '{{.HostConfig.RestartPolicy.Name}} {{.State.Status}} {{.State.Health.Status}}' tk-selector
```

## 验收及回滚

- 确认版本为 1.24.0，就绪返回 `ok=true`，稍后容器为 healthy。重新登录，检查刷新页面、视频播放、评分、下载、体检和转码进度。自建 API 客户端需保留登录 Cookie 和同账号的 `X-User-Id`。
- 按 README 的自动重启章节更新计划任务，确保看门狗与公网地址同步各只有一份。完成后移除维护标记，检查 `logs/watchdog.log` 的心跳与端口响应。建议在独立测试容器演练异常退出、任务中断和维护停机。
- 若健康检查反复失败，先保存容器日志、`data/logs/crash.log` 和看门狗日志，恢复维护标记并停容器，恢复旧代码、旧 Compose 与旧镜像。数据库不兼容时先另存当前卷，再从一致性备份恢复。不要覆盖升级后新增的原片。
- `scripts/nas-upgrade.sh` 适用于已发布到配置仓库、已挂载源码的版本。它只回退文件，不能替代数据备份。本地包未发布前使用上述本地更新流程。
