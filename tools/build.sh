#!/usr/bin/env bash
# Runs the tests, then builds dist/lockstep-<version>.zip.
set -euo pipefail
cd "$(dirname "$0")/.."

VERSION="$(node -p "require('./manifest.json').version")"
OUT="dist/lockstep-${VERSION}.zip"

node --test tests/extension.test.mjs tests/services.test.mjs tests/signins.test.mjs
python3 -m unittest discover -s tests

rm -rf dist
mkdir -p dist
zip -r -q "$OUT" \
  manifest.json background.js popup.html popup.css popup.js \
  options.html options.css options.js lib icons LICENSE \
  -x '*.DS_Store'
echo "-> $OUT ($(du -h "$OUT" | cut -f1))"

# Chrome Web Store upload: the same files, but the store assigns its own ID and
# refuses a manifest "key", so drop it. The unpacked build keeps it (fixed ID).
STORE="dist/lockstep-${VERSION}-store.zip"
stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT
unzip -q "$OUT" -d "$stage"
node -e '
  const fs = require("fs"), p = process.argv[1];
  const m = JSON.parse(fs.readFileSync(p, "utf8"));
  delete m.key;
  fs.writeFileSync(p, JSON.stringify(m, null, 2) + "\n");
' "$stage/manifest.json"
(cd "$stage" && zip -r -q -X - .) > "$STORE"
echo "-> $STORE ($(du -h "$STORE" | cut -f1)), for the Chrome Web Store"
