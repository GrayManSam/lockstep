#!/usr/bin/env bash
# Runs the tests, then builds dist/lockstep-<version>.zip.
set -euo pipefail
cd "$(dirname "$0")/.."

VERSION="$(node -p "require('./manifest.json').version")"
OUT="dist/lockstep-${VERSION}.zip"

node --test tests/extension.test.mjs
python3 -m unittest discover -s tests

rm -rf dist
mkdir -p dist
zip -r -q "$OUT" \
  manifest.json background.js popup.html popup.css popup.js \
  options.html options.css options.js lib icons LICENSE \
  -x '*.DS_Store'
echo "-> $OUT ($(du -h "$OUT" | cut -f1))"
