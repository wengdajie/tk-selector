#!/bin/sh
# tk-selector 容器看门狗（群晖 DSM 用，root 每 2 分钟跑一次）
#
# 解决的三种「Docker 自己不会管」的异常：
#   1) 进程还在但卡死（事件循环阻塞/死锁）→ 健康检查连续失败 → 重启容器
#   2) Docker daemon 重启后容器停在 created（曾经出现过）→ 拉起
#   3) 隧道容器意外停止 → 拉起（否则公网地址/缩略图全断）
#
# 不处理「exited」：Docker 的 restart: unless-stopped 会自动拉起崩溃进程，
# 且人工 docker stop 的容器不该被脚本反复启动。只有当容器重启策略被改成 no 时才兜底。
set -u

D=/usr/local/bin/docker
C=tk-selector
T=tk-tunnel
DIR=/volume1/docker/tk/tk-selector
LOG=$DIR/logs/watchdog.log
APP_PORT=8899
FAILFILE=/tmp/tk-watchdog.fail
TS=$(date '+%Y-%m-%d %H:%M:%S')

mkdir -p "$DIR/logs" 2>/dev/null

# 日志轮转：超过 256KB 只留后 128KB，避免长期占盘
if [ -f "$LOG" ] && [ "$(wc -c < "$LOG" 2>/dev/null || echo 0)" -gt 262144 ]; then
  tail -c 131072 "$LOG" > "$LOG.tmp" 2>/dev/null && mv "$LOG.tmp" "$LOG"
fi

say() { echo "[$TS] $*" >> "$LOG"; }

[ -x "$D" ] || { say "找不到 docker（$D），跳过本次检查"; exit 0; }
command -v curl >/dev/null 2>&1 || CURLOK=0
: "${CURLOK:=1}"
curl_health() {
  # 注意：curl 失败时 -w 本身就会输出 000，再加 || echo 会拼成 000000
  [ "$CURLOK" = "1" ] || { echo "unknown"; return; }
  code=$(curl -s -o /dev/null -w '%{http_code}' -m 8 "http://127.0.0.1:$APP_PORT/healthz" 2>/dev/null)
  [ -n "$code" ] || code=000
  echo "$code"
}

# ---------- 主容器 ----------
if ! $D inspect "$C" >/dev/null 2>&1; then
  say "容器 $C 不存在，执行 compose up"
  (cd "$DIR" && $D compose up -d >> "$LOG" 2>&1)
  exit 0
fi

state=$($D inspect -f '{{.State.Status}}' "$C" 2>/dev/null)
policy=$($D inspect -f '{{.HostConfig.RestartPolicy.Name}}' "$C" 2>/dev/null)
oom=$($D inspect -f '{{.State.OOMKilled}}' "$C" 2>/dev/null)
health=$($D inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$C" 2>/dev/null)
streak=$($D inspect -f '{{if .State.Health}}{{.State.Health.FailingStreak}}{{else}}0{{end}}' "$C" 2>/dev/null)

case "$state" in
  created)
    say "容器处于 created（Docker 重启后未拉起），执行 start"
    $D start "$C" >> "$LOG" 2>&1
    ;;
  running)
    if [ "$oom" = "true" ]; then
      say "检测到 OOMKilled，重启容器"
      $D restart "$C" >> "$LOG" 2>&1
    elif [ "$health" = "unhealthy" ] && [ "${streak:-0}" -ge 3 ]; then
      # 健康检查已连续失败 ≥3 次（约 90s）；再用 HTTP 确认一次，避免检查本身抖动
      code=$(curl_health)
      if [ "$code" != "200" ]; then
        say "健康检查连续失败 ${streak} 次且 /healthz=$code，重启容器"
        $D restart "$C" >> "$LOG" 2>&1
      else
        say "标记 unhealthy 但 /healthz=200（检查抖动），跳过"
      fi
    elif [ "$health" = "none" ]; then
      # 镜像没有 HEALTHCHECK 时，用连续 3 次 HTTP 失败兜底
      code=$(curl_health)
      if [ "$code" = "200" ]; then
        rm -f "$FAILFILE"
      else
        n=$(cat "$FAILFILE" 2>/dev/null || echo 0)
        n=$((n + 1))
        echo "$n" > "$FAILFILE"
        say "无健康检查，/healthz=$code（连续 $n 次）"
        if [ "$n" -ge 3 ]; then
          say "连续 $n 次无响应，重启容器"
          $D restart "$C" >> "$LOG" 2>&1
          rm -f "$FAILFILE"
        fi
      fi
    else
      rm -f "$FAILFILE"
    fi
    ;;
  exited)
    # 只在容器重启策略被改坏（no）时兜底，避免和人工 stop 打架
    if [ "$policy" = "no" ] || [ -z "$policy" ]; then
      say "容器已退出且重启策略为 ${policy:-空}，执行 start"
      $D start "$C" >> "$LOG" 2>&1
    fi
    ;;
  restarting) : ;;   # Docker 正在自动重启，等待即可
  *) : ;;
esac

# ---------- 隧道容器（存在才管） ----------
if $D inspect "$T" >/dev/null 2>&1; then
  tstate=$($D inspect -f '{{.State.Status}}' "$T" 2>/dev/null)
  if [ "$tstate" = "exited" ] || [ "$tstate" = "created" ]; then
    say "隧道容器状态=$tstate，执行 start"
    $D start "$T" >> "$LOG" 2>&1
    # 隧道重启会换域名，顺带跑一次自愈（脚本内部幂等）
    [ -x "$DIR/deploy/update-public-base.sh" ] && "$DIR/deploy/update-public-base.sh" >> "$LOG" 2>&1
  fi
fi

# ---------- 心跳 ----------
# 每小时最多一条：没有故障时日志否则永远是空的，无法确认 cron 是否真在跑
BEAT=/tmp/tk-watchdog.beat
NOW=$(date +%s)
LAST=$(cat "$BEAT" 2>/dev/null || echo 0)
if [ $((NOW - LAST)) -ge 3600 ]; then
  echo "$NOW" > "$BEAT" 2>/dev/null
  say "心跳：容器=${state:-?} 健康=${health:-?} /healthz=$(curl_health)"
fi

exit 0
