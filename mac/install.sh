#!/bin/bash
# Installs the Portlock background service (LaunchDaemon) and the menu bar icon (LaunchAgent).
#   sudo ./install.sh [/path/to/Portlock.app]
# Works with the bash that ships with macOS (3.2).
set -euo pipefail

APP="${1:-/Applications/Portlock.app}"
LABEL="io.github.hanish-tolana.portlock"
TRAY_LABEL="io.github.hanish-tolana.portlock.tray"
SUPPORT_DIR="/Library/Application Support/Portlock"
LOG_DIR="/Library/Logs/Portlock"
DAEMON_PLIST="/Library/LaunchDaemons/$LABEL.plist"
AGENT_PLIST="/Library/LaunchAgents/$TRAY_LABEL.plist"
HERE="$(cd "$(dirname "$0")" && pwd)"

if [ "$(id -u)" -ne 0 ]; then
  echo "Please run this with sudo." >&2
  exit 1
fi
if [ ! -d "$APP" ]; then
  echo "There is no app at $APP" >&2
  exit 1
fi
APP="$(cd "$APP" && pwd -P)"

# The service starts from this path at every boot, so it must be a place that stays: not the
# disk image the app came in, and not the temporary copy macOS runs a freshly downloaded app from.
case "$APP" in
  /Volumes/*|*/AppTranslocation/*|/private/var/folders/*|/var/folders/*|/private/tmp/*|/tmp/*)
    echo "Move Portlock to the Applications folder first, then open it from there and install the service again." >&2
    exit 1
    ;;
esac

# The plist templates ship next to this script; inside the app they live under Resources/mac.
TEMPLATE_DIR="$HERE"
if [ ! -f "$TEMPLATE_DIR/$LABEL.plist" ]; then
  TEMPLATE_DIR="$APP/Contents/Resources/mac"
fi
if [ ! -f "$TEMPLATE_DIR/$LABEL.plist" ] || [ ! -f "$TEMPLATE_DIR/$TRAY_LABEL.plist" ]; then
  echo "Cannot find the plist templates next to this script or in the app." >&2
  exit 1
fi

# Let the app and its helper run without the Gatekeeper quarantine flag.
xattr -dr com.apple.quarantine "$APP" 2>/dev/null || true
HELPER="$APP/Contents/Resources/app.asar.unpacked/mac/portlock-helper"
if [ -f "$HELPER" ]; then
  chmod 755 "$HELPER"
fi

mkdir -p "$SUPPORT_DIR" "$LOG_DIR"
chown root:wheel "$SUPPORT_DIR" "$LOG_DIR"
chmod 700 "$SUPPORT_DIR"
chmod 755 "$LOG_DIR"

# Put the real app path into the plists. Escape the characters sed treats specially in a replacement.
ESCAPED_APP="$(printf '%s' "$APP" | sed -e 's/[\\&|]/\\&/g')"
sed -e "s|__APP__|$ESCAPED_APP|g" "$TEMPLATE_DIR/$LABEL.plist" > "$DAEMON_PLIST"
sed -e "s|__APP__|$ESCAPED_APP|g" "$TEMPLATE_DIR/$TRAY_LABEL.plist" > "$AGENT_PLIST"
chown root:wheel "$DAEMON_PLIST" "$AGENT_PLIST"
chmod 644 "$DAEMON_PLIST" "$AGENT_PLIST"
plutil -lint "$DAEMON_PLIST" "$AGENT_PLIST" >/dev/null

# (Re)start the service. Stopping the old one takes a moment; starting the new one before it is
# gone fails, so wait for it, then try a few times.
launchctl bootout "system/$LABEL" 2>/dev/null || true
tries=0
while launchctl print "system/$LABEL" >/dev/null 2>&1 && [ "$tries" -lt 20 ]; do
  sleep 0.5
  tries=$((tries + 1))
done
launchctl enable "system/$LABEL" 2>/dev/null || true
started="no"
tries=0
while [ "$tries" -lt 5 ]; do
  if launchctl bootstrap system "$DAEMON_PLIST" 2>/dev/null || launchctl print "system/$LABEL" >/dev/null 2>&1; then
    started="yes"
    break
  fi
  sleep 1
  tries=$((tries + 1))
done
if [ "$started" != "yes" ]; then
  echo "The service was installed but did not start. Restart the Mac, or run this again." >&2
  exit 1
fi
launchctl kickstart "system/$LABEL" 2>/dev/null || true

# Start the menu bar icon for the person at the console, if someone is logged in.
CONSOLE_UID="$(stat -f %u /dev/console)"
if [ "$CONSOLE_UID" -ge 500 ]; then
  launchctl bootout "gui/$CONSOLE_UID/$TRAY_LABEL" 2>/dev/null || true
  if ! launchctl bootstrap "gui/$CONSOLE_UID" "$AGENT_PLIST" 2>/dev/null; then
    echo "The menu bar icon will appear at the next login." >&2
  fi
fi

echo "Portlock is installed. Service: $LABEL  Logs: $LOG_DIR"
