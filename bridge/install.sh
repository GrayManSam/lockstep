#!/usr/bin/env bash
# Installs the cswap bridge native messaging host for Chrome, Chromium and Brave
# on Linux and macOS. Re-run after updating the extension. --uninstall removes it.
#
#   bridge/install.sh [--extension-id ID]... [--uninstall]
set -euo pipefail

HOST_NAME="io.github.graymansam.lockstep"
OLD_HOST_NAME="com.claude_account_switcher.cswap_bridge" # before the Lockstep name
# Every copy of Lockstep (lib/ids.js has the same list): the GitHub copy, fixed by
# the "key" in manifest.json, and the Chrome Web Store copy, whose ID the store set.
GITHUB_ID="gnchncfdfflcghlhhccjdlgjkmjfgcba"
STORE_ID="edkkekeommhnneecpbpmkbegggemifmb" # Chrome Web Store
EXTENSION_IDS=("$GITHUB_ID")
[ -n "$STORE_ID" ] && EXTENSION_IDS+=("$STORE_ID")
UNINSTALL=0

while [ $# -gt 0 ]; do
  case "$1" in
    --extension-id) EXTENSION_IDS+=("$2"); shift 2 ;; # another build, e.g. your own fork
    --uninstall) UNINSTALL=1; shift ;;
    -h|--help) sed -n '2,6p' "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

for id in "${EXTENSION_IDS[@]}"; do
  if ! [[ "$id" =~ ^[a-p]{32}$ ]]; then
    echo "not an extension ID: $id" >&2
    exit 2
  fi
done
ORIGINS="$(printf '"chrome-extension://%s/", ' "${EXTENSION_IDS[@]}")"
ORIGINS="${ORIGINS%, }"

SRC_DIR="$(cd "$(dirname "$0")" && pwd)"

case "$(uname -s)" in
  Darwin)
    SHARE="$HOME/Library/Application Support/lockstep"
    HOST_DIRS=(
      "$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts"
      "$HOME/Library/Application Support/Chromium/NativeMessagingHosts"
      "$HOME/Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts"
    )
    ;;
  Linux)
    SHARE="${XDG_DATA_HOME:-$HOME/.local/share}/lockstep"
    CONF="${XDG_CONFIG_HOME:-$HOME/.config}"
    HOST_DIRS=(
      "$CONF/google-chrome/NativeMessagingHosts"
      "$CONF/chromium/NativeMessagingHosts"
      "$CONF/BraveSoftware/Brave-Browser/NativeMessagingHosts"
    )
    ;;
  *)
    echo "Use bridge/install.ps1 on Windows." >&2
    exit 2
    ;;
esac

# Remove the bridge as it was registered before the Lockstep name, if it is there.
OLD_SHARE="$(dirname "$SHARE")/claude-account-switcher"
remove_old() {
  for dir in "${HOST_DIRS[@]}"; do
    rm -f "$dir/$OLD_HOST_NAME.json"
  done
  rm -rf "$OLD_SHARE"
}

if [ "$UNINSTALL" = 1 ]; then
  for dir in "${HOST_DIRS[@]}"; do
    rm -f "$dir/$HOST_NAME.json"
  done
  rm -rf "$SHARE"
  remove_old
  echo "Removed the cswap bridge."
  exit 0
fi

PYTHON="$(command -v python3 || true)"
[ -n "$PYTHON" ] || { echo "python3 not found" >&2; exit 1; }
CSWAP="$(command -v cswap || true)"
[ -n "$CSWAP" ] || echo "warning: cswap is not on PATH; the bridge will look in ~/.local/bin" >&2
FIRSTCHAIR="$(command -v firstchair || true)"  # optional: the ChatGPT and Grok tabs follow it

mkdir -p "$SHARE"
install -m 0644 "$SRC_DIR/cswap_bridge.py" "$SHARE/cswap_bridge.py"

# Browsers start hosts with a minimal environment, so pin the interpreter,
# cswap and First Chair here. -I keeps Python from importing anything from the working directory.
LAUNCHER="$SHARE/cswap-bridge"
{
  echo '#!/bin/sh'
  [ -n "$CSWAP" ] && printf 'export CSWAP_BIN=%q\n' "$CSWAP"
  [ -n "$FIRSTCHAIR" ] && printf 'export FIRSTCHAIR_BIN=%q\n' "$FIRSTCHAIR"
  printf 'exec %q -I %q "$@"\n' "$PYTHON" "$SHARE/cswap_bridge.py"
} > "$LAUNCHER"
chmod 0755 "$LAUNCHER"

MANIFEST="$(printf '{\n  "name": "%s",\n  "description": "cswap bridge for Lockstep",\n  "path": "%s",\n  "type": "stdio",\n  "allowed_origins": [%s]\n}\n' \
  "$HOST_NAME" "$LAUNCHER" "$ORIGINS")"

remove_old

installed=0
for dir in "${HOST_DIRS[@]}"; do
  # Only browsers that exist: their config folder is already there.
  parent="$(dirname "$dir")"
  [ -d "$parent" ] || continue
  mkdir -p "$dir"
  printf '%s' "$MANIFEST" > "$dir/$HOST_NAME.json"
  echo "  $dir/$HOST_NAME.json"
  installed=$((installed + 1))
done

if [ "$installed" = 0 ]; then
  echo "No Chrome, Chromium or Brave profile folder found." >&2
  exit 1
fi
echo "Installed the cswap bridge for Lockstep ${EXTENSION_IDS[*]} (launcher: $LAUNCHER)."
echo "Reload the extension (or restart the browser) to connect."
