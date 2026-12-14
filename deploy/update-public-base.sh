#!/bin/sh
# 选片台 · 公网地址一键自愈（Cloudflare 快速隧道）
# 快速隧道的 trycloudflare.com 域名在容器重启后会变；本脚本会：
#   1) 隧道停了就先拉起；2) 从日志读取新域名；3) 验证域名可达；4) 写进系统设置。
# 用法：sudo sh update-public-base.sh
# 建议：在 NAS 的计划任务里每 10 分钟跑一次（或隧道重启后手动跑一次）。
set -e
# 群晖 SSH / 任务计划这类非交互 shell 的 PATH 里没有 /usr/local/bin，docker 会找不到
PATH=/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin
export PATH
C=${TK_NAME:-tk-selector}
T=${TK_TUNNEL:-tk-tunnel}
DIR=${TK_DIR:-$(CDPATH= cd "$(dirname "$0")/.." && pwd -P)}
[ ! -e "$DIR/.maintenance" ] || exit 0

if ! docker inspect "$T" >/dev/null 2>&1; then
  echo "[x] 找不到容器 $T"
  exit 1
fi

STATUS=$(docker inspect -f '{{.State.Status}}' "$T")
if [ "$STATUS" != "running" ]; then
  echo "[..] $T 当前状态 $STATUS，正在启动"
  docker start "$T" >/dev/null
fi

URL=""
i=0
while [ "$i" -lt 20 ]; do
  URL=$(docker logs --tail 200 "$T" 2>&1 | grep -o 'https://[a-z0-9-]*\.trycloudflare\.com' | tail -1)
  [ -n "$URL" ] && break
  i=$((i + 1))
  sleep 2
done
if [ -z "$URL" ]; then
  echo "[x] 没在 $T 日志里找到公网地址，请检查隧道容器日志"
  exit 1
fi

if ! curl -fsS -m 10 "$URL/healthz" >/dev/null 2>&1; then
  echo "[x] $URL 暂时不可达，稍后重试"
  exit 1
fi

# 通过容器内的设置模块更新，避免以管理员 ID 模拟登录。
docker exec -u app "$C" node -e '
  const settings = require("/app/server/lib/settings");
  const url = process.argv[1];
  if (!/^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/.test(url)) process.exit(1);
  if (settings.get("notify_public_base") !== url) settings.set("notify_public_base", url);
  console.log("[ok] 公网地址已同步");
' "$URL"
