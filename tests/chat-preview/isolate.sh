#!/usr/bin/env bash
set -euo pipefail
ROOT=$1
PROJECT=$2
PHASE=$3
mount --make-rprivate /
mount --bind "$PROJECT" "$ROOT/app"
mount -o remount,bind,ro "$ROOT/app"
mount --bind "$ROOT/blocked-home" /home/ubuntu
cd "$ROOT"
exec "$ROOT/app/node_modules/electron/dist/electron" --no-sandbox --disable-gpu \
  "$ROOT/launcher" "$PHASE"
