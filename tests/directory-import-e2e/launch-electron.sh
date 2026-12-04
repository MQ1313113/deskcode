#!/bin/bash
set -euo pipefail
: "${RUN:?isolated run required}"
/usr/bin/Xvfb -displayfd 3 -screen 0 1500x1000x24 -nolisten tcp -ac 3> "$RUN/display.txt" > "$RUN/logs/xvfb.txt" 2>&1 &
xpid=$!
cleanup(){ kill "$xpid" 2>/dev/null || true; wait "$xpid" 2>/dev/null || true; }
trap cleanup EXIT INT TERM
for ((n=0;n<100;n++)); do
  [[ ! -s "$RUN/display.txt" ]] || break
  kill -0 "$xpid" 2>/dev/null || { cat "$RUN/logs/xvfb.txt"; exit 1; }
  sleep .1
done
[[ -s "$RUN/display.txt" ]] || { echo 'Xvfb timeout'; exit 1; }
export DISPLAY=":$(cat "$RUN/display.txt")"
export NODE_PATH="$RUN/runtime-deps"
# Two separate Electron processes use the same independent userData for real restart persistence.
for phase in import reopen; do
  echo "ELECTRON PHASE $phase"
  DC_DIRECTORY_PHASE="$phase" /usr/bin/timeout --kill-after=5s 180s "$RUN/runtime-deps/electron/dist/electron" --no-sandbox --disable-gpu "$RUN/app"
done
