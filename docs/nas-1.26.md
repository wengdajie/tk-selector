# 群晖增量升级与验收 · v1.26.0（含 v1.25.0 拍摄道具）

本次只有源码与静态资源变更：**依赖无变化、无删除文件、无数据库破坏性迁移**（仅新增 `props` 表）。
沿用增量路径，不重新构建基础镜像，不改 `data` 卷。

## 变更前

1. 创建 `.maintenance` 暂停看门狗；把 `docker-compose.yml` 与现有 `server`、`public`、`scripts`、`deploy`、`Dockerfile`、`Dockerfile.incremental`、`docker-entrypoint.sh`、`package*.json` 备份到 `_backup-<时间戳>`。
2. 确认现有容器健康，`/api/version` 为旧版本。

## 增量构建

以本机现有 `tk-selector:1.24.0` 为基础，只覆盖源码与入口（秒级出镜像，无需外网拉取）：

```dockerfile
FROM tk-selector:1.24.0
WORKDIR /app
COPY server ./server
COPY public ./public
COPY package.json ./
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN sed -i "s/\r$//" /usr/local/bin/docker-entrypoint.sh \
 && chmod +x /usr/local/bin/docker-entrypoint.sh \
 && chown -R app:app /app/server /app/public /app/package.json
```

```sh
docker build --network=none -f Dockerfile.incremental -t tk-selector:1.26.0 .
```

`docker-compose.yml` 的 `image` 改为 `tk-selector:1.26.0`，保留端口、卷、UID/GID 与环境变量：

```sh
docker compose up -d --no-build tk-selector
```

## 验收

- `curl -fsS http://127.0.0.1:8899/api/version` → `"version":"1.26.0"`；`/healthz`、`/readyz` 返回 `ok=true`；容器为 `healthy`。
- 数据抽屉：`videos` / `users` / `downloads` / `props`（新表）行数与升级前一致（`props` 初始为 0）。
- 浏览器硬刷新（`app.css?v=1.26.0`、`app.js?v=1.26.0`）：
  - 桌面与移动端、亮/暗主题下，侧边栏与底部导航均出现「拍摄道具」入口，可登记/编辑/删除道具与上传照片；
  - 移动端顶栏为单行、不遮挡内容，搜索默认收起为图标，底部导航为 5 项 + 「更多」。
- 退出登录后移动端不显示底部导航；重新登录后恢复。

## 回滚

恢复 `_backup-<时间戳>` 中的文件与旧 `image` 标签，`docker compose up -d --no-build tk-selector` 后重启容器。
`props` 表为新增表，旧版本不会读取；如需彻底回退可保留或删除该表，不影响其他数据。数据目录未做迁移，无需恢复卷。
