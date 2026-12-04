#!/bin/sh
set -eu
REPO=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
BUILD=$(mktemp -d /tmp/classic-transport-build.XXXXXX)
trap 'rm -rf "$BUILD"' EXIT HUP INT TERM
"$REPO/node_modules/.bin/tsc" --ignoreConfig --outDir "$BUILD" --strict --skipLibCheck --esModuleInterop --target ES2022 --module Node16 --moduleResolution Node16 --types node "$REPO/src/main/classicTransport.ts"
CLASSIC_TRANSPORT_BUILD="$BUILD/classicTransport.js" node --test "$REPO/tests/classic-transport/transport.test.cjs"
