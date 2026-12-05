#!/bin/bash
# DeskCode 一键启动（macOS）：双击即可。首次会自动安装依赖，需要已安装 Node.js 20+。
cd "$(dirname "$0")" || exit 1

if ! command -v node >/dev/null 2>&1; then
  echo "未检测到 Node.js（需要 20 或更高版本）。"
  echo "即将为你打开下载页，安装完成后请再次双击本文件。"
  open "https://nodejs.org/zh-cn/download" 2>/dev/null
  read -n 1 -s -r -p "按任意键退出…"
  exit 1
fi

# 国内网络下载 Electron 较慢时使用镜像（已自行设置过则不覆盖）
export ELECTRON_MIRROR="${ELECTRON_MIRROR:-https://npmmirror.com/mirrors/electron/}"

if [ ! -d node_modules ]; then
  echo "首次运行：正在安装依赖（约 1~3 分钟）…"
  npm install --no-audit --no-fund || { echo "依赖安装失败，请检查网络后重试。"; read -n 1 -s -r -p "按任意键退出…"; exit 1; }
fi

echo "正在启动 DeskCode…"
npm run build >/dev/null 2>&1 || npm run build
exec npm run start
