#!/bin/bash
set -euo pipefail
: "${RUN:?需要隔离目录}"
/usr/bin/Xvfb -displayfd 3 -screen 0 1500x1000x24 -nolisten tcp -ac 3> "$RUN/display.txt" > "$RUN/logs/xvfb.txt" 2>&1 &
xpid=$!
cleanup(){ kill "$xpid" 2>/dev/null || true; wait "$xpid" 2>/dev/null || true; }
trap cleanup EXIT INT TERM
for ((n=0;n<100;n++)); do [[ ! -s "$RUN/display.txt" ]] || break; kill -0 "$xpid"; sleep .1; done
[[ -s "$RUN/display.txt" ]] || { echo 'Xvfb 超时'; exit 1; }
export DISPLAY=":$(cat "$RUN/display.txt")"
export NODE_PATH="$RUN/runtime-deps" DESKCODE_USERDATA="$RUN/userData"
for phase in main restart; do
 export DC_PHASE="$phase"
 echo "启动独立 Electron 进程：$phase"
 /usr/bin/timeout --kill-after=5s 150s "$RUN/runtime-deps/electron/dist/electron" --no-sandbox --disable-gpu "$RUN/harness"
done
