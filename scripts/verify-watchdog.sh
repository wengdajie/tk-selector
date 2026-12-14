#!/bin/sh
# 在独立临时目录模拟 Docker、HTTP 和等待，不访问宿主机服务。
set -eu
ROOT=$(CDPATH= cd "$(dirname "$0")/.." && pwd -P)
TMP=$(mktemp -d)
export TK_DIR="$TMP" TK_DOCKER="$TMP/mock" TK_PORT=88
trap 'rm -f "$TMP/mock" "$TMP/subject" "$TMP/actions" "$TMP/.maintenance" "$TMP/logs/watchdog.log" "$TMP/logs/.watchdog-restarts" "$TMP/logs/.watchdog-beat" "$TMP/logs/.watchdog-fail"; rmdir "$TMP/logs" "$TMP"' EXIT
cat > "$TMP/mock" <<'EOF'
#!/bin/sh
case "$*" in
  *tk-tunnel*) exit 1 ;;
  *State.Status*) echo "$STATE" ;;
  start*|restart*) echo "$1" >> "$TK_DIR/actions" ;;
  info|inspect*) exit 0 ;;
  *) exit 1 ;;
esac
EOF
chmod +x "$TMP/mock"
cat > "$TMP/subject" <<'EOF'
sleep() { :; }
curl() {
  case "$*" in *127.0.0.1:88/healthz*) ;; *) exit 1 ;; esac
  if [ -s "$TK_DIR/actions" ]; then echo 200; else echo "$HTTP"; fi
}
EOF
cat "$ROOT/deploy/watchdog.sh" >> "$TMP/subject"
check() {
  export STATE="$1" HTTP="$2"
  : > "$TMP/actions"
  status=0
  sh "$TMP/subject" || status=$?
  if [ "$(cat "$TMP/actions")" != "$3" ] || [ "$status" != "${4:-0}" ]; then
    echo "FAIL $STATE HTTP=$HTTP status=$status action=$(cat "$TMP/actions")"
    exit 1
  fi
}
check 'running 0 false unhealthy 4' 200 ''
check 'exited 0 false none 0' 000 ''
check 'exited 143 false none 0' 000 ''
check 'restarting 1 false none 0' 000 ''
touch "$TMP/.maintenance"
check 'exited 1 false none 0' 000 ''
rm "$TMP/.maintenance"
check 'exited 1 false none 0' 000 start
check 'exited 137 true none 0' 000 start
check 'running 0 false unhealthy 4' 000 restart
check 'created 0 false none 0' 000 '' 1
rm "$TMP/logs/.watchdog-restarts"
check 'created 0 false none 0' 000 start
check 'running 0 false none 0' 000 ''
check 'running 0 false none 0' 000 ''
check 'running 0 false none 0' 000 restart
echo 'PASS watchdog (13 scenarios)'
