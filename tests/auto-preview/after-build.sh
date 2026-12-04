#!/bin/bash
set -uo pipefail
: "${DC_AUTO_APP:?Set built product root}"
: "${DC_AUTO_ELECTRON:?Set Electron executable}"
: "${DC_AUTO_CLI:?Set official independent CLI executable}"
ready=${DC_AUTO_BUILD_READY:-/tmp/deskcode-auto-build-ready}
limit=${DC_AUTO_BUILD_WAIT_SECONDS:-900}
start=$SECONDS
printf 'Prepared independent tests; awaiting coordinator build marker %s (no builds started).\n' "$ready"
while [[ ! -e "$ready" ]]; do
  if (( SECONDS-start >= limit )); then echo 'Build marker not received within finite current-task wait.'; exit 3; fi
  sleep 2
  if (( (SECONDS-start)%30 < 2 )); then printf 'Prepared; coordinator marker still pending (%ss).\n' "$((SECONDS-start))"; fi
done
printf 'Build marker observed; running independent official CLI and fixture Electron acceptance.\n'
cat "$ready"
root=$(cd "$(dirname "$0")" && pwd)
node "$root/run.cjs" electron-official
first=$?
node "$root/run.cjs" electron-fixture
second=$?
printf 'Electron acceptance exits: official=%s fixture=%s\n' "$first" "$second"
if (( first || second )); then exit 1; fi
