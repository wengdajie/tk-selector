#!/bin/sh
# tk-selector 开机钩子：确保两条运维 crontab 始终存在
# （DSM 重启或从「任务计划」界面增删任务时会重生成 /etc/crontab，手工条目会被抹掉）
# 安装位置：/usr/local/etc/rc.d/S99tk-crontab.sh（chmod +x）
BK='# tk-selector: 运维任务（看门狗 + 公网地址自愈）'

changed=0

ensure() {
  # $1 = 匹配关键字，$2 = 完整 crontab 行
  if ! grep -q "$1" /etc/crontab 2>/dev/null; then
    [ "$changed" = "0" ] && printf '\n%s\n' "$BK" >> /etc/crontab
    printf '%s\n' "$2" >> /etc/crontab
    changed=1
  fi
}

# 每 2 分钟：容器卡死/未启动 → 自动重启或拉起
ensure 'deploy/watchdog.sh' '*/2	*	*	*	*	root	/volume1/docker/tk/tk-selector/deploy/watchdog.sh'
# 每 10 分钟：Cloudflare 快速隧道换域名 → 自动写回公网地址
ensure 'deploy/update-public-base.sh' '*/10	*	*	*	*	root	/volume1/docker/tk/tk-selector/deploy/update-public-base.sh'

[ "$changed" = "1" ] && { systemctl restart crond 2>/dev/null || true; }
exit 0
