@echo off
chcp 65001 >nul
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo 未检测到 Node.js（需要 20 或更高版本）。
  echo 即将为你打开下载页，安装完成后请再次双击本文件。
  start "" "https://nodejs.org/zh-cn/download"
  pause
  exit /b 1
)

rem 国内网络下载 Electron 较慢时使用镜像（已自行设置过则不覆盖）
if "%ELECTRON_MIRROR%"=="" set "ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/"

if not exist node_modules (
  echo 首次运行：正在安装依赖（约 1~3 分钟）...
  call npm install --no-audit --no-fund
  if errorlevel 1 (
    echo 依赖安装失败，请检查网络后重试。
    pause
    exit /b 1
  )
)

echo 正在启动 DeskCode...
call npm run build
if errorlevel 1 (
  pause
  exit /b 1
)
call npm run start
