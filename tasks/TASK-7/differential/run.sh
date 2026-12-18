#!/bin/sh
set -e
cd /work
./node_modules/.bin/esbuild /opt/pilot-diff/check.ts --bundle --platform=node --format=esm --log-level=error --outfile=/tmp/pilot-diff-check.mjs
node /tmp/pilot-diff-check.mjs
