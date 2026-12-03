#!/usr/bin/env bash
# Entered by run.mjs through unshare -Urnm, AFTER xvfb-run has created its socket.
set -euo pipefail
ROOT=$1
PROJECT=$2
PHASE=$3
mount --make-rprivate /
# Mount the real freshly-built application read-only before hiding the real home.
mount --bind "$PROJECT" "$ROOT/app"
mount -o remount,bind,ro "$ROOT/app"
mount --bind "$ROOT/blocked-home" /home/ubuntu
# Network namespace has no configured interfaces/routes. Keep Unix X11 sockets.
# HOME, XDG, credentials and proxies are supplied by a curated env in run.mjs.
cd "$ROOT"
exec "$ROOT/app/node_modules/electron/dist/electron" --no-sandbox --disable-gpu \
  "$ROOT/launcher" "$PHASE"
