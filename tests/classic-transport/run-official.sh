#!/bin/sh
set -eu
# Build ONLY classicTransport into a disposable directory before masking /home.
REPO=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
CLI=${CLASSIC_TEST_CLI:-/tmp/deskcode-cli-compat/cli/node_modules/@anthropic-ai/claude-code-linux-x64/claude}
RUN=$(mktemp -d /tmp/classic-transport-official.XXXXXX)
mkdir -p "$RUN/home" "$RUN/work" "$RUN/config" "$RUN/build"
"$REPO/node_modules/.bin/tsc" --ignoreConfig --outDir "$RUN/build" --strict --skipLibCheck --esModuleInterop --target ES2022 --module Node16 --moduleResolution Node16 --types node "$REPO/src/main/classicTransport.ts"
cp "$REPO/tests/classic-transport/official.cjs" "$RUN/official.cjs"
cp "$(node -p 'process.execPath')" "$RUN/node"
echo "Official CLI isolated evidence: $RUN"
# New network namespace: loopback only. Real /home and /root are masked; all
# credentials, configs, project data, output and recordings are synthetic.
exec env -i PATH=/usr/bin:/bin HOME="$RUN/home" RUN="$RUN" CLI="$CLI" FULL_ACCESS_QA="${FULL_ACCESS_QA:-0}" LANG=C.UTF-8 /usr/bin/unshare -Urnmpf --mount-proc /bin/sh -c '
set -eu
mount --make-rprivate /
mount -t tmpfs -o mode=755 tmpfs /home
mount -t tmpfs -o mode=700 tmpfs /root
for d in /etc/claude-code /run/user; do
  if [ -d "$d" ]; then mount -t tmpfs -o mode=755 tmpfs "$d"; fi
done
ip link set lo up
cd "$RUN/work"
if [ "$FULL_ACCESS_QA" = 1 ]; then
  exec unshare --user --map-user=1000 --map-group=1000 "$RUN/node" "$RUN/official.cjs"
fi
exec "$RUN/node" "$RUN/official.cjs"
'
