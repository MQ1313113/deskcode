@echo off
chcp 65001 >nul
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo 未检测到 Node.js（需要 20 或更高版本），请安装后重试。
  pause
  exit /b 1
)
if not exist node_modules (
  echo 首次运行：按经典预览版独立 lock 安装依赖...
  call npm ci --no-audit --no-fund
  if errorlevel 1 exit /b 1
)
echo 正在启动 DeskCodeClassicPreview（经典预览版）...
call npm run build
if errorlevel 1 exit /b 1
call npm run start
