#!/bin/bash
# DeskCode 一键安装 / 升级（macOS，仅 Apple 芯片 M 系列）
#
# 用法（在“终端”里粘贴回车即可）：
#   curl -fsSL https://raw.githubusercontent.com/MQ1313113/deskcode/main/scripts/install-mac.sh | bash
#
# 做的事：从 GitHub Releases 下载最新的 mac 包 → 校验 SHA256 → 退出正在运行的 DeskCode →
#         安装到“应用程序” → 打开。通过终端下载的文件不会被打上“来自互联网”的隔离标记，
#         所以不会出现“已损坏”或“无法验证开发者”的提示。你的任务记录和设置不受影响。
#
# 网络不好时：断了会自动重连并从断点接着下；直连 GitHub 太慢（持续 20 秒低于约 256 KB/s）会自动改用加速线路继续下载，
# 加速线路也不理想时再回到直连慢慢下完（只要还有数据就不放弃）。
# 不管从哪条线路下载，都会用 GitHub 官方发布页上的 SHA256SUMS.txt 校验，对不上就不会安装。
#   DESKCODE_MIRRORS="https://ghfast.top/ https://gh-proxy.com/"   自定义加速线路（空格分隔，设为 none 则只用直连）
set -euo pipefail

REPO="${DESKCODE_REPO:-MQ1313113/deskcode}"
DEST="${DESKCODE_DEST:-/Applications}"
APP="$DEST/DeskCode.app"
MIRRORS="${DESKCODE_MIRRORS:-https://ghfast.top/ https://gh-proxy.com/ https://gh-proxy.org/ https://ghproxy.net/}"
[ "$MIRRORS" = "none" ] && MIRRORS=""

say() { printf '\033[1;38;5;173m▸\033[0m %s\n' "$*"; }
die() { printf '\033[1;31m✗\033[0m %s\n' "$*" >&2; exit 1; }

[ "$(uname -s)" = "Darwin" ] || die "这个脚本只用于 macOS。Windows 请下载 DeskCode-<版本>-win-x64-setup.exe。"
[ "$(uname -m)" = "arm64" ] || die "DeskCode 目前只支持 Apple 芯片（M 系列）的 Mac。"

TMP="$(mktemp -d -t deskcode)"
trap 'rm -rf "$TMP"' EXIT

say "查询最新版本…"
TAG=""
if JSON="$(curl -fsSL -H 'Accept: application/vnd.github+json' "https://api.github.com/repos/$REPO/releases/latest" 2>/dev/null)"; then
  TAG="$(printf '%s' "$JSON" | grep -o '"tag_name": *"[^"]*"' | head -1 | sed 's/.*"\([^"]*\)"$/\1/')"
fi
if [ -z "$TAG" ]; then
  # GitHub API 偶尔会限流，改用网页地址的跳转拿版本号
  LOC="$(curl -fsSI "https://github.com/$REPO/releases/latest" | tr -d '\r' | awk 'tolower($1)=="location:"{print $2}' | tail -1)"
  TAG="${LOC##*/}"
fi
[ -n "$TAG" ] && [ "$TAG" != "latest" ] || die "没能获取到最新版本，请检查网络后重试，或到 https://github.com/$REPO/releases 手动下载。"
VER="${TAG#v}"
ZIP="DeskCode-$VER-mac-arm64.zip"
BASE="https://github.com/$REPO/releases/download/$TAG"

# 下载一个地址，保留已下载的部分（-C - 断点续传）。
#   strict：持续 20 秒低于 256 KB/s 就放弃这条线路（用来挑一条快的）
#   relaxed：只有完全没有数据超过 60 秒才放弃（兜底，慢也要下完）
MIN_SPEED="${DESKCODE_MIN_SPEED:-262144}"
fetch() {
  if [ "$3" = strict ]; then
    curl -fL --connect-timeout 15 --speed-limit "$MIN_SPEED" --speed-time "${DESKCODE_SLOW_SECS:-20}" -C - --progress-bar -o "$2" "$1"
  else
    curl -fL --connect-timeout 15 --speed-limit 1 --speed-time "${DESKCODE_STALL_SECS:-60}" -C - --progress-bar -o "$2" "$1"
  fi
}
# 一条线路试 N 次（每次都从断点接着下）
try_source() {
  local url="$1" mode="$2" times="$3" n
  for n in $(seq 1 "$times"); do
    if fetch "$url" "$TMP/$ZIP" "$mode"; then return 0; fi
    if [ "$n" -lt "$times" ]; then say "连接中断或太慢，2 秒后从断点接着下载（第 $((n + 1))/$times 次）…"; sleep 2; fi
  done
  return 1
}

say "下载 DeskCode $VER …"
VIA=""
DONE=""
USED_MIRROR=""
if try_source "$BASE/$ZIP" strict 2; then DONE=1; fi
if [ -z "$DONE" ]; then
  for m in $MIRRORS; do
    say "直连 GitHub 太慢或连不上，改用加速线路 ${m#https://} 接着下载…"
    USED_MIRROR=1
    if try_source "${m}${BASE}/${ZIP}" strict 1; then VIA="$m"; DONE=1; break; fi
  done
fi
if [ -z "$DONE" ]; then
  say "没有找到更快的线路，继续用直连慢慢下载（不会重新开始）…"
  if try_source "$BASE/$ZIP" relaxed 3; then DONE=1; VIA=""; fi
fi
if [ -z "$DONE" ]; then
  for m in $MIRRORS; do
    say "再试加速线路 ${m#https://}…"
    USED_MIRROR=1
    if try_source "${m}${BASE}/${ZIP}" relaxed 2; then VIA="$m"; DONE=1; break; fi
  done
fi
[ -n "$DONE" ] || die "下载失败（直连和加速线路都不行）。请检查网络 / 代理后重新运行这条命令，或到 https://github.com/$REPO/releases 手动下载 .dmg。"

# 校验值只从 GitHub 官方地址获取（不经过加速线路）
WANT=""
for n in 1 2 3; do
  if curl -fsSL --connect-timeout 15 --max-time 60 -o "$TMP/SHA256SUMS.txt" "$BASE/SHA256SUMS.txt" 2>/dev/null; then
    WANT="$(grep " $ZIP\$" "$TMP/SHA256SUMS.txt" | awk '{print $1}' | head -1)"
    break
  fi
  sleep 2
done
GOT="$(shasum -a 256 "$TMP/$ZIP" | awk '{print $1}')"
if [ -n "$WANT" ]; then
  [ "$WANT" = "$GOT" ] || die "文件校验不通过（下载不完整或被篡改），已停止安装。请重新运行这条命令。"
  say "SHA-256 校验通过${VIA:+（经加速线路 ${VIA#https://} 下载）}"
elif [ -n "$USED_MIRROR" ]; then
  die "文件有部分经加速线路下载，但没能从 GitHub 获取官方校验值，为安全起见已停止安装。请稍后重试。"
else
  say "没能获取校验文件，跳过校验（文件直接来自 GitHub）"
fi

say "解压…"
/usr/bin/ditto -x -k "$TMP/$ZIP" "$TMP/x"
[ -d "$TMP/x/DeskCode.app" ] || die "压缩包里没有 DeskCode.app"

if /usr/bin/pgrep -x DeskCode >/dev/null 2>&1; then
  say "先退出正在运行的 DeskCode…"
  /usr/bin/osascript -e 'tell application id "com.deskcode.app" to quit' >/dev/null 2>&1 || true
  for _ in $(seq 1 20); do /usr/bin/pgrep -x DeskCode >/dev/null 2>&1 || break; sleep 0.5; done
  /usr/bin/pkill -x DeskCode >/dev/null 2>&1 || true
  sleep 0.5
fi

SUDO=""
if [ ! -w "$DEST" ] || { [ -e "$APP" ] && [ ! -w "$APP" ]; }; then
  say "安装到 $DEST 需要管理员权限，请输入开机密码（输入时不显示）："
  SUDO="sudo"
fi

say "安装到 $APP …"
$SUDO rm -rf "$APP"
$SUDO /usr/bin/ditto "$TMP/x/DeskCode.app" "$APP"
$SUDO /usr/bin/xattr -dr com.apple.quarantine "$APP" >/dev/null 2>&1 || true
if [ -n "$SUDO" ]; then $SUDO /usr/sbin/chown -R "$(id -un)":staff "$APP" >/dev/null 2>&1 || true; fi

say "完成，正在打开 DeskCode $VER"
/usr/bin/open "$APP"
