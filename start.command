#!/bin/bash
# DeskCodeClassicPreview 源码启动；不访问正式版安装或用户数据。
set -e
cd "$(dirname "$0")" || exit 1
if ! command -v node >/dev/null 2>&1; then
  echo "未检测到 Node.js（需要 20 或更高版本），请安装后重试。"
  exit 1
fi
if [ ! -d node_modules ]; then
  echo "首次运行：按经典预览版独立 lock 安装依赖…"
  npm ci --no-audit --no-fund
fi
echo "正在启动 DeskCodeClassicPreview（经典预览版）…"
npm run build
exec npm run start
