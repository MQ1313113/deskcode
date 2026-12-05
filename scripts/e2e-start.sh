#!/usr/bin/env bash
# 在无界面环境（xvfb）中启动 DeskCode，并开放 CDP 端口供自动化测试使用。
# 隔离：HOME / userData 均指向临时目录，不会影响真实的 ~/.claude。
set -e
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
export HOME=/tmp/dc-home
export DESKCODE_USERDATA=/tmp/dc-userdata
# KEEP_DATA=1：保留上一次的用户数据（用来测试“重启后”的行为，例如更新结果提示）
if [ -z "$KEEP_DATA" ]; then rm -rf "$HOME" "$DESKCODE_USERDATA"; fi
mkdir -p "$HOME/.claude/projects" "$DESKCODE_USERDATA/data"
mkdir -p /tmp/proj1 /tmp/proj2
printf "export function greet(name: string) {\n  return 'hello ' + name\n}\n" > /tmp/proj1/hello.ts
rm -f /tmp/proj1/notes.md
[ -d /tmp/proj2/.git ] || (cd /tmp/proj2 && git init -q && echo "# demo" > README.md && git add . && git -c user.email=a@b -c user.name=t commit -qm init)
# 预置一条"终端里创建过"的历史会话
[ -d /tmp/fakehome/.claude/projects/-tmp-proj1 ] && cp -r /tmp/fakehome/.claude/projects/-tmp-proj1 "$HOME/.claude/projects/" || true
if [ -z "$KEEP_DATA" ]; then
cat > "$DESKCODE_USERDATA/data/settings.json" <<JSON
{ "setupDone": ${SETUP_DONE:-true}, "claudePath": "${CLAUDE_PATH:-}", "theme": "${THEME:-light}", "extraEnv": "ANTHROPIC_BASE_URL=http://127.0.0.1:8787\nANTHROPIC_API_KEY=sk-ant-fake" }
JSON
# SETTINGS_EXTRA：追加/覆盖设置（JSON 对象字符串）
if [ -n "$SETTINGS_EXTRA" ]; then
  node -e 'const f=process.argv[1];const fs=require("fs");const s=JSON.parse(fs.readFileSync(f,"utf8"));Object.assign(s,JSON.parse(process.env.SETTINGS_EXTRA));fs.writeFileSync(f,JSON.stringify(s))' "$DESKCODE_USERDATA/data/settings.json"
fi
fi
cd "$ROOT"
[ -n "$APP_BIN" ] || APP_BIN="node_modules/.bin/electron ."
exec xvfb-run -a -s "-screen 0 1440x900x24" $APP_BIN --no-sandbox --disable-gpu --remote-debugging-port=9333 --force-device-scale-factor=1
