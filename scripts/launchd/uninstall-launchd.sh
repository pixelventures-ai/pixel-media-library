#!/usr/bin/env bash
set -euo pipefail

LAUNCH_AGENTS="$HOME/Library/LaunchAgents"

for NAME in watch export; do
  DST="$LAUNCH_AGENTS/ai.pixelventures.pixelmedialibrary.${NAME}.plist"
  if [ -f "$DST" ]; then
    launchctl unload "$DST" 2>/dev/null || true
    rm -f "$DST"
    echo "Unloaded and removed $DST"
  fi
done
