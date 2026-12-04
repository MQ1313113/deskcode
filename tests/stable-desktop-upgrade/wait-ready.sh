#!/bin/bash
set -euo pipefail
cd /home/ubuntu/deskcode-classic
start=$SECONDS
while [[ ! -f /tmp/dc042/build.ready ]]; do
 if (( SECONDS-start >= 1080 )); then
  printf '%s\n' '未在准备后十八分钟内收到 /tmp/dc042/build.ready；未使用旧/预览 out，正式桌面升级验收未执行。' > /tmp/dc042/desktop-issue.txt
  printf '%s\n' '{"passed":false,"blocked":true,"reason":"正式 0.4.2 构建标记等待超时；未测试旧或预览 out"}' > /tmp/dc042/desktop-upgrade.result.json
  exit 2
 fi
 printf '等待正式 /tmp/dc042/build.ready；已等 %s 秒\n' "$((SECONDS-start))"
 sleep 15
done
sleep 1
node tests/stable-desktop-upgrade/run.cjs official
