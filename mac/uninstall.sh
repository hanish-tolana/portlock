#!/bin/bash
# Removes the Portlock service and menu bar icon and undoes every rule it set.
#   sudo ./uninstall.sh [/path/to/Portlock.app] [--purge]
# --purge also deletes the settings, the event log and the service logs.
# Works with the bash that ships with macOS (3.2).
set -euo pipefail

APP="/Applications/Portlock.app"
PURGE="no"
for arg in "$@"; do
  case "$arg" in
    --purge) PURGE="yes" ;;
    *) APP="$arg" ;;
  esac
done

LABEL="io.github.hanish-tolana.portlock"
TRAY_LABEL="io.github.hanish-tolana.portlock.tray"
SUPPORT_DIR="/Library/Application Support/Portlock"
LOG_DIR="/Library/Logs/Portlock"
DAEMON_PLIST="/Library/LaunchDaemons/$LABEL.plist"
AGENT_PLIST="/Library/LaunchAgents/$TRAY_LABEL.plist"
SOCKET="/var/run/portlock.sock"

if [ "$(id -u)" -ne 0 ]; then
  echo "Please run this with sudo." >&2
  exit 1
fi

# Stop the service first so it does not put the rules back while we undo them.
launchctl bootout "system/$LABEL" 2>/dev/null || true

# Undo every rule: disks mounted again, radios and network services back on, AirDrop allowed.
SERVICE="$APP/Contents/Resources/app.asar.unpacked/service/index.cjs"
if [ -x "$APP/Contents/MacOS/Portlock" ] && [ -f "$SERVICE" ]; then
  if ! ELECTRON_RUN_AS_NODE=1 "$APP/Contents/MacOS/Portlock" "$SERVICE" --cleanup; then
    echo "Could not undo every rule. Check Wi-Fi, Ethernet, Bluetooth and AirDrop in System Settings." >&2
  fi
else
  echo "The app is not at $APP, so the rules could not be undone automatically." >&2
fi

CONSOLE_UID="$(stat -f %u /dev/console)"
if [ "$CONSOLE_UID" -ge 500 ]; then
  launchctl bootout "gui/$CONSOLE_UID/$TRAY_LABEL" 2>/dev/null || true
fi

rm -f "$DAEMON_PLIST" "$AGENT_PLIST" "$SOCKET"

if [ "$PURGE" = "yes" ]; then
  rm -rf "$SUPPORT_DIR" "$LOG_DIR"
fi

echo "Portlock has been removed. You can now drag $APP to the Trash."
