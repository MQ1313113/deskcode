#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../.."
version="$(node -p 'require("./package.json").version')"
base="/tmp/dc${version//./}"
mkdir -p "$base"
start=$SECONDS
while [[ ! -f "$base/build.ready" ]]; do
 if (( SECONDS-start >= 1080 )); then
  printf '未在准备后十八分钟内收到 %s/build.ready；未使用旧/预览 out，正式桌面升级验收未执行。\n' "$base" > "$base/desktop-issue.txt"
  printf '{"passed":false,"blocked":true,"targetVersion":"%s","reason":"当前正式构建标记等待超时；未测试旧或预览 out"}\n' "$version" > "$base/desktop-upgrade.result.json"
  exit 2
 fi
 printf '等待正式 %s/build.ready；已等 %s 秒\n' "$base" "$((SECONDS-start))"
 sleep 15
done
sleep 1
node tests/stable-desktop-upgrade/run.cjs official
