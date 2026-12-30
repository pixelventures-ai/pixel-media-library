#!/usr/bin/env bash
set -euo pipefail

REPO_PATH="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
PNPM_PATH="$(command -v pnpm)"
HOME_DIR="$HOME"
LAUNCH_AGENTS="$HOME_DIR/Library/LaunchAgents"

mkdir -p "$LAUNCH_AGENTS" "$HOME_DIR/.pixel-media"

for NAME in watch export; do
  SRC="$REPO_PATH/scripts/launchd/ai.pixelventures.pixelmedialibrary.${NAME}.plist.template"
  DST="$LAUNCH_AGENTS/ai.pixelventures.pixelmedialibrary.${NAME}.plist"
  sed \
    -e "s|__PNPM_PATH__|$PNPM_PATH|g" \
    -e "s|__REPO_PATH__|$REPO_PATH|g" \
    -e "s|__HOME__|$HOME_DIR|g" \
    "$SRC" > "$DST"
  launchctl unload "$DST" 2>/dev/null || true
  launchctl load "$DST"
  echo "Loaded $DST"
done

echo "Done. Logs in $HOME_DIR/.pixel-media/{watch,export}.log"
