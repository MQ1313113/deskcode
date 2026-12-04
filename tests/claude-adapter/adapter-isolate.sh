#!/bin/sh
set -eu
ROOT="${DESKCODE_ADAPTER_ROOT:?test root required}"
exec /usr/bin/env -i PATH=/usr/bin:/bin ROOT="$ROOT" /usr/bin/unshare -Urnmpf --mount-proc /bin/sh -c '
set -eu
mount --make-rprivate /
mount -t tmpfs -o mode=755 tmpfs /home
mount -t tmpfs -o mode=700 tmpfs /root
for d in /etc/claude-code /run/user; do
  if [ -d "$d" ]; then mount -t tmpfs -o mode=755 tmpfs "$d"; fi
done
ip link set lo up
cd "$ROOT/work"
exec /usr/bin/env -i PATH=/usr/bin:/bin HOME="$ROOT/home" CLAUDE_CONFIG_DIR="$ROOT/home/.claude" LANG=C.UTF-8 LC_ALL=C.UTF-8 TMPDIR="$ROOT" USER=adapter LOGNAME=adapter "$@"
' adapter-isolated "$@"
