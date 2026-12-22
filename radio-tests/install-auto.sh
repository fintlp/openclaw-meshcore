#!/bin/sh
# Run the radio tests of this clone unattended (macOS, LaunchAgent).
#
#   sh radio-tests/install-auto.sh            install or update
#   sh radio-tests/install-auto.sh --remove   remove
#
# Run it as the user that runs the OpenClaw gateway. It writes one LaunchAgent
# and nothing else. It starts every 30 minutes and usually finds nothing to do:
# a full run follows each plugin update, a short one a day later.
set -eu
umask 077
cd "$(dirname "$0")/.."
REPO="$(pwd -P)"
if [ -d radio-tests/meshcore ]; then PLUGIN=meshcore; else PLUGIN=meshtastic; fi
LABEL="ai.openclaw.radio-tests.$PLUGIN"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
WORK="$HOME/openclaw-radio-tests"
CONFIG="$WORK/$PLUGIN.json"
DOMAIN="gui/$(id -u)"

[ "$(uname)" = "Darwin" ] || { echo "This installer is for macOS." >&2; exit 1; }

if [ "${1:-}" = "--remove" ]; then
  launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
  rm -f "$PLIST"
  echo "Removed $LABEL. Reports stay in $WORK/results."
  exit 0
fi

[ -f "$CONFIG" ] || { echo "Missing $CONFIG. See radio-tests/RUNBOOK.md, one-time setup." >&2; exit 1; }
[ -f node_modules/tsx/dist/cli.mjs ] || { echo "Run npm ci in $REPO first." >&2; exit 1; }
NODE="$(command -v node)" || { echo "node not found" >&2; exit 1; }
OPENCLAW="$(command -v openclaw)" || { echo "openclaw not found" >&2; exit 1; }
AGENT_PATH="$(dirname "$OPENCLAW"):$(dirname "$NODE"):/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

echo "Checking the config:"
"$NODE" node_modules/tsx/dist/cli.mjs "radio-tests/$PLUGIN/auto.ts" --config "$CONFIG" --check

esc() { printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'; }
mkdir -p "$HOME/Library/LaunchAgents"
cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$(esc "$NODE")</string>
    <string>$(esc "$REPO")/node_modules/tsx/dist/cli.mjs</string>
    <string>$(esc "$REPO")/radio-tests/$PLUGIN/auto.ts</string>
    <string>--config</string>
    <string>$(esc "$CONFIG")</string>
  </array>
  <key>WorkingDirectory</key><string>$(esc "$REPO")</string>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>$(esc "$AGENT_PATH")</string></dict>
  <key>StartInterval</key><integer>1800</integer>
  <key>ProcessType</key><string>Background</string>
  <key>Umask</key><integer>63</integer>
  <key>StandardOutPath</key><string>$(esc "$WORK")/auto-$PLUGIN.log</string>
  <key>StandardErrorPath</key><string>$(esc "$WORK")/auto-$PLUGIN.log</string>
</dict>
</plist>
EOF
plutil -lint "$PLIST" >/dev/null
launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
i=0
until launchctl bootstrap "$DOMAIN" "$PLIST" 2>/dev/null; do
  i=$((i + 1))
  [ "$i" -lt 5 ] || { echo "launchctl could not load $PLIST" >&2; exit 1; }
  sleep 1
done
echo "Installed $LABEL. It looks every 30 minutes whether a run is due."
echo "Pause both suites: touch $WORK/state/auto.off    Resume: remove that file."
