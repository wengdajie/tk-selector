#!/bin/sh
# tk-selector 容器看门狗（群晖 DSM 用，root 每 2 分钟跑一次）
#
# 解决的三种「Docker 自己不会管」的异常：
#   1) 进程还在但卡死（事件循环阻塞/死锁）→ 健康检查连续失败 → 重启容器
#   2) Docker daemon 重启后容器停在 created（曾经出现过）→ 拉起
#   3) 隧道容器意外停止 → 拉起（否则公网地址/缩略图全断）
#
# 维护前在项目根目录创建 .maintenance，结束维护后删除。
set -u
PATH=/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:$PATH
export PATH
DIR=${TK_DIR:-$(CDPATH= cd "$(dirname "$0")/.." && pwd -P)}
[ -n "$DIR" ] || exit 1
D=${TK_DOCKER:-docker}
C=${TK_NAME:-tk-selector}
T=${TK_TUNNEL:-tk-tunnel}
LOG=$DIR/logs/watchdog.log
FAILFILE=$DIR/logs/.watchdog-fail
TS=$(date '+%Y-%m-%d %H:%M:%S')

mkdir -p "$DIR/logs" 2>/dev/null

# 日志轮转：超过 256KB 只留后 128KB，避免长期占盘
if [ -f "$LOG" ] && [ "$(wc -c < "$LOG" 2>/dev/null || echo 0)" -gt 262144 ]; then
  tail -c 131072 "$LOG" > "$LOG.tmp" 2>/dev/null && mv "$LOG.tmp" "$LOG"
fi

say() { echo "[$TS] $*" >> "$LOG"; }

[ ! -e "$DIR/.maintenance" ] || exit 0
bounded() {
  if command -v timeout >/dev/null 2>&1; then timeout "$@"
  else
    shift
    "$@"
  fi
}
LOCK=$DIR/logs/.watchdog-lock
if ! mkdir "$LOCK" 2>/dev/null; then
  pid=$(cat "$LOCK/pid" 2>/dev/null || echo 0)
  if [ "$pid" != 0 ] && kill -0 "$pid" 2>/dev/null; then exit 0; fi
  # SIGKILL 或重启遗留的锁，避免两个并发启动者同时获取。
  [ -n "$(find "$LOCK" -maxdepth 0 -mmin +3 2>/dev/null)" ] || exit 0
  rm -f "$LOCK/pid"
  rmdir "$LOCK" && mkdir "$LOCK" || exit 0
fi
echo $$ > "$LOCK/pid"
trap 'rm -f "$LOCK/pid"; rmdir "$LOCK"' EXIT
dock() { bounded 30 "$D" "$@"; }
dock info >/dev/null 2>&1 || { say "Docker 服务不可用"; exit 1; }
APP_PORT=${TK_PORT:-$(dock port "$C" 8080/tcp 2>/dev/null | head -1 | awk -F: '{print $NF}')}
curl_health() {
  # 注意：curl 失败时 -w 本身就会输出 000，再加 || echo 会拼成 000000
  [ -n "$APP_PORT" ] && command -v curl >/dev/null || { echo "unknown"; return; }
  code=$(curl -s -o /dev/null -w '%{http_code}' -m 8 "http://127.0.0.1:$APP_PORT/healthz" 2>/dev/null)
  [ -n "$code" ] || code=000
  echo "$code"
}

# 15 分钟内最多执行 3 次恢复，避免反复中断启动或升级。
recover() {
  [ ! -e "$DIR/.maintenance" ] || return 0
  history=$DIR/logs/.watchdog-restarts
  touch "$history" || exit 1
  now=$(date +%s)
  awk -v cutoff="$((now - 900))" '$1 > cutoff' "$history" 2>/dev/null > "$history.tmp"
  mv "$history.tmp" "$history" || exit 1
  if [ "$(wc -l < "$history")" -ge 3 ]; then
    say "恢复次数超限，需检查容器日志"
    exit 1
  fi
  echo "$now" >> "$history"
  say "执行 $1，原因 $2"
  dock "$1" "$C" >> "$LOG" 2>&1 || { say "恢复命令失败"; exit 1; }
  if [ -z "$APP_PORT" ]; then
    APP_PORT=$(dock port "$C" 8080/tcp 2>/dev/null | head -1 | awk -F: '{print $NF}')
  fi
  tries=0
  while [ "$tries" -lt 4 ]; do
    sleep 3
    if [ "$(curl_health)" = 200 ]; then
      say "服务已恢复"
      rm -f "$FAILFILE"
      return 0
    fi
    tries=$((tries + 1))
  done
  say "恢复后仍未通过检查，等待下一轮"
  exit 1
}

if ! dock inspect "$C" >/dev/null 2>&1; then
  say "无法读取容器 $C，检查名称与部署状态"
  exit 1
fi
snapshot=$(dock inspect -f '{{.State.Status}} {{.State.ExitCode}} {{.State.OOMKilled}} {{if .State.Health}}{{.State.Health.Status}} {{.State.Health.FailingStreak}}{{else}}none 0{{end}}' "$C") || exit 1
read -r state code oom health streak <<EOF
$snapshot
EOF
case "$state" in
  created) recover start created ;;
  exited)
    if [ "$oom" = true ]; then
      recover start OOMKilled
    else
      case "$code" in
        0|137|143) say "已停止 exit=$code，可能为人工停止，未拉起" ;;
        *) recover start "异常退出 exit=$code" ;;
      esac
    fi
    ;;
  running)
    if [ "$health" = unhealthy ] && [ "$streak" -ge 3 ]; then
      case "$(curl_health)" in
        200) say "镜像异常但 HTTP 正常，暂不重启" ;;
        *) recover restart "健康检查已失败 $streak 次" ;;
      esac
    elif [ "$health" = none ]; then
      case "$(curl_health)" in
        200) rm -f "$FAILFILE" ;;
        unknown) say "缺少端口映射或 curl，跳过 HTTP 检查" ;;
        *)
          n=$(cat "$FAILFILE" 2>/dev/null || echo 0)
          n=$((n + 1))
          echo "$n" > "$FAILFILE"
          if [ "$n" -ge 3 ]; then recover restart "HTTP 连续失败 $n 次"; fi
          ;;
      esac
    else
      rm -f "$FAILFILE"
    fi
    ;;
  restarting|dead) say "容器状态 $state，请检查启动日志" ;;
esac

# ---------- 隧道容器（存在才管） ----------
if dock inspect "$T" >/dev/null 2>&1; then
  tstate=$(dock inspect -f '{{.State.Status}}' "$T" 2>/dev/null)
  if [ "$tstate" = "exited" ] || [ "$tstate" = "created" ]; then
    say "隧道容器状态=$tstate，执行 start"
    dock start "$T" >> "$LOG" 2>&1 || { say "隧道拉起失败"; exit 1; }
    # 隧道重启会换域名，顺带跑一次自愈（脚本内部幂等）
    [ -f "$DIR/deploy/update-public-base.sh" ] && bounded 60 sh "$DIR/deploy/update-public-base.sh" >> "$LOG" 2>&1
  fi
fi

# ---------- 心跳 ----------
# 每小时最多一条：没有故障时日志否则永远是空的，无法确认 cron 是否真在跑
BEAT=$DIR/logs/.watchdog-beat
NOW=$(date +%s)
LAST=$(cat "$BEAT" 2>/dev/null || echo 0)
if [ $((NOW - LAST)) -ge 3600 ]; then
  echo "$NOW" > "$BEAT" 2>/dev/null
  say "心跳：容器=${state:-?} 健康=${health:-?} /healthz=$(curl_health)"
fi

exit 0
