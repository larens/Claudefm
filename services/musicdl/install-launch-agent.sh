#!/bin/sh
set -eu

if [ "$(uname -s)" != "Darwin" ]; then
  echo "This installer is for macOS only."
  exit 1
fi

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
AGENT_DIR="$HOME/Library/LaunchAgents"
PLIST_PATH="$AGENT_DIR/com.claudefm.musicdl.plist"
LOG_PATH="$HOME/Library/Logs/ClaudefmMusicDL.log"
TEMPLATE_PATH="$SCRIPT_DIR/com.claudefm.musicdl.plist.template"

chmod +x "$SCRIPT_DIR/start.sh"
mkdir -p "$AGENT_DIR" "$(dirname "$LOG_PATH")"

sed \
  -e "s|__START_SCRIPT__|$SCRIPT_DIR/start.sh|g" \
  -e "s|__LOG_PATH__|$LOG_PATH|g" \
  "$TEMPLATE_PATH" >"$PLIST_PATH"

launchctl bootout "gui/$(id -u)/com.claudefm.musicdl" 2>/dev/null || true
attempt=0
until launchctl bootstrap "gui/$(id -u)" "$PLIST_PATH"; do
  attempt=$((attempt + 1))
  if [ "$attempt" -ge 5 ]; then
    echo "Failed to load MusicDL LaunchAgent. Check $PLIST_PATH" >&2
    exit 1
  fi
  sleep 1
done

sleep 2
if curl -fsS --max-time 5 http://127.0.0.1:3001/health; then
  printf "\nMusicDL LaunchAgent installed and running.\n"
else
  printf "\nLaunchAgent installed, but MusicDL is not healthy yet. Check %s\n" "$LOG_PATH" >&2
  exit 1
fi
