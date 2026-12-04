#!/usr/bin/env bash
# 只启动隔离的经典预览窗口；不配置模型 HTTP，不读真实 HOME。
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BASE="$(mktemp -d /tmp/deskcode-classic-launch-XXXXXX)"
export HOME="$BASE/home"
export DESKCODE_USERDATA="$BASE/userData"
export XDG_CONFIG_HOME="$BASE/config"
export XDG_CACHE_HOME="$BASE/cache"
mkdir -p "$HOME" "$DESKCODE_USERDATA" "$XDG_CONFIG_HOME" "$XDG_CACHE_HOME"
unset ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN ANTHROPIC_BASE_URL OPENAI_API_KEY
trap 'rm -rf -- "$BASE"' EXIT
cd "$ROOT"
xvfb-run -a -s '-screen 0 1440x900x24' node_modules/.bin/electron . --no-sandbox --disable-gpu --remote-debugging-port="${CDP_PORT:-9333}" --force-device-scale-factor=1
