#!/bin/sh
# 选片台 · 在线升级（从 GitHub 拉最新源码 → 覆盖 → 重启容器）
# 群晖用法（任务计划，用户选 root）：
#   curl -fsSL https://raw.githubusercontent.com/wengadajie/tk-selector/main/scripts/nas-upgrade.sh -o /tmp/up.sh && sh /tmp/up.sh
# 可用环境变量覆盖：TK_DIR / TK_REPO / TK_BRANCH / TK_PORT
set -e

DIR=${TK_DIR:-/volume1/docker/tk/tk-selector}
REPO=${TK_REPO:-wengadajie/tk-selector}
BRANCH=${TK_BRANCH:-main}
NAME=${TK_NAME:-tk-selector}
PORT=${TK_PORT:-$(docker port "$NAME" 8080/tcp 2>/dev/null | head -1 | awk -F: '{print $NF}')}

echo "================ 选片台 · 在线升级 ================"
echo "仓库      $REPO@$BRANCH"
echo "目标目录  $DIR"

[ -d "$DIR" ] || { echo "✗ 目录不存在：$DIR"; exit 1; }

# 0. 检查容器是否挂载了源码目录（决定改完要不要构建）
MOUNTS=$(docker inspect -f '{{range .Mounts}}{{.Source}} {{end}}' "$NAME" 2>/dev/null || true)
CODE_MOUNTED=0
case "$MOUNTS" in
  *"$DIR/server"*) CODE_MOUNTED=1 ;;
esac
echo "源码挂载  $([ "$CODE_MOUNTED" = "1" ] && echo '已挂载（改完重启即可）' || echo '未挂载（改完需要重新构建镜像）')"

# 仅覆盖项目文件，保留 NAS 的 Compose、.env、挂载和数据目录。
WORK=$(mktemp -d)
BACKUP=$WORK/backup
mkdir "$BACKUP" "$WORK/src"
echo "升级备份目录 $BACKUP"

# 2. 下载
URL="https://codeload.github.com/$REPO/tar.gz/refs/heads/$BRANCH"
echo "② 下载 $URL"
curl -fsSL --retry 3 --connect-timeout 15 "$URL" -o "$WORK/source.tgz"

# 3. 解压（不碰 data）
SRC=$WORK/src
tar -xzf "$WORK/source.tgz" -C "$SRC" --strip-components=1
[ -f "$SRC/server/index.js" ] && [ -f "$SRC/public/index.html" ] && [ -f "$SRC/package.json" ] || exit 1
if [ "$CODE_MOUNTED" = 1 ]; then
  [ -n "$PORT" ] || { echo "未找到端口映射，请设置 TK_PORT"; exit 1; }
  docker exec -i "$NAME" node -e '
    const installed = require("/app/package.json").dependencies;
    const next = JSON.parse(require("fs").readFileSync(0,"utf8")).dependencies;
    if (Object.keys(next).some(k => next[k] !== installed[k])) process.exit(1);
  ' < "$SRC/package.json" || { echo "依赖变化或容器不可用，请重新构建镜像"; exit 1; }
fi
copy_files() {
  for item in public server package.json package-lock.json Dockerfile docker-entrypoint.sh deploy scripts; do
    if [ -e "$1/$item" ]; then cp -R "$1/$item" "$2/" || return 1; fi
  done
}
rollback() {
  echo "升级未通过，恢复旧版文件"
  copy_files "$BACKUP" "$DIR"
  if [ "$CODE_MOUNTED" = 1 ]; then docker restart "$NAME" >/dev/null; fi
  exit 1
}
mkdir "$DIR/.maintenance" || { echo "正在维护或无权限，跳过升级"; exit 1; }
trap 'rmdir "$DIR/.maintenance"' EXIT
copy_files "$DIR" "$BACKUP"
copy_files "$SRC" "$DIR" || rollback
echo "③ 已更新源码，保留部署配置"

# 4. 版本
VER=$(grep -o '"version": *"[^"]*"' "$DIR/package.json" | head -1 | tr -d ' ')
echo "④ 当前文件版本 $VER"

# 5. 生效
if [ "$CODE_MOUNTED" = "1" ]; then
  echo "⑤ 重启容器…"
  docker restart "$NAME" >/dev/null || rollback
  tries=0
  while [ "$tries" -lt 20 ]; do
    sleep 3
    if curl -fsS -m 4 "http://127.0.0.1:$PORT/readyz" | grep -q '"ok":true'; then
      echo "工作台已就绪"
      exit 0
    fi
    tries=$((tries + 1))
  done
  rollback
else
  echo "⑤ 容器未挂载源码，需要重新构建镜像才会生效："
  echo "   Container Manager → 项目 → 停止 → 构建"
fi
echo "=================================================="
