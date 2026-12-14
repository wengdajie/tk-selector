#!/bin/sh
set -e

PUID="${PUID:-1000}"
PGID="${PGID:-1000}"

if [ "$(id -u)" = "0" ]; then
  # 对齐群晖 NAS 上的用户/用户组，避免挂载目录写不进去
  if [ "$PGID" != "$(id -g app)" ]; then
    groupmod -o -g "$PGID" app 2>/dev/null || echo "[entry] 组 ID 调整失败，保留现有 ID"
  fi
  if [ "$PUID" != "$(id -u app)" ]; then
    usermod -o -u "$PUID" app 2>/dev/null || echo "[entry] 用户 ID 调整失败，保留现有 ID"
  fi

  mkdir -p "$DATA_DIR" "$MEDIA_DIR" 2>/dev/null || true
  # 已授权的数据卷无需每次递归遍历原片。
  if [ "${FIX_PERMISSIONS:-auto}" = "always" ] || ! gosu app sh -c '
    for p in "$DATA_DIR" "$MEDIA_DIR" "$DATA_DIR/app.db" "$DATA_DIR/tmp" "$MEDIA_DIR/proxies"; do
      [ ! -e "$p" ] || [ -w "$p" ] || exit 1
    done'; then
    chown -R app:app "$DATA_DIR" || echo "[entry] 数据目录授权失败，请检查挂载权限"
  fi

  echo "[entry] 以 app($(id -u app):$(id -g app)) 运行"
  exec gosu app "$@"
fi

exec "$@"
