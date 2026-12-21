#!/usr/bin/env bash
set -euo pipefail

# Installs Erebus Unattended WebRTC Host as a macOS LaunchAgent (Aqua GUI session)
# so it starts automatically on login and stays online 24/7 with 0% idle CPU.

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
URL="https://erebus.yuchu.me"
ROOM="desktop"
AGENT="primary"
PROFILE="balanced-1080p"
LABEL="$(scutil --get ComputerName 2>/dev/null || hostname -s)"
TOKEN="${EREBUS_TOKEN:-}"
UNINSTALL=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --url) URL="$2"; shift 2 ;;
    --room) ROOM="$2"; shift 2 ;;
    --agent) AGENT="$2"; shift 2 ;;
    --profile) PROFILE="$2"; shift 2 ;;
    --label) LABEL="$2"; shift 2 ;;
    --token) TOKEN="$2"; shift 2 ;;
    --uninstall) UNINSTALL=1; shift ;;
    *) echo "Unknown arg: $1" >&2; exit 1 ;;
  esac
done

PLIST="$HOME/Library/LaunchAgents/me.yuchu.erebus.remote-host.plist"
LOG_DIR="$HOME/Library/Logs/erebus-remote-host"

if [[ "$UNINSTALL" -eq 1 ]]; then
  launchctl bootout "gui/$(id -u)" "$PLIST" 2>/dev/null || true
  rm -f "$PLIST"
  echo "Uninstalled $PLIST"
  exit 0
fi

if [[ -z "$TOKEN" && -f "$REPO_ROOT/.secrets" ]]; then
  TOKEN="$(node -e "const s=JSON.parse(require('fs').readFileSync('$REPO_ROOT/.secrets','utf8')); process.stdout.write(s.EREBUS_TOKEN||'');")"
fi

if [[ -z "$TOKEN" ]]; then
  echo "Error: pass --token <EREBUS_TOKEN> or set EREBUS_TOKEN env var" >&2
  exit 1
fi

NODE_BIN="$(command -v node)"
FFMPEG_DIR="$(dirname "$(command -v ffmpeg || echo /opt/homebrew/bin/ffmpeg)")"
PATH_ENV="$FFMPEG_DIR:$(dirname "$NODE_BIN"):/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"

echo "Installing host dependencies and compiling macOS CoreGraphics input helper..."
npm --prefix "$SCRIPT_DIR" install --no-audit --no-fund
npm --prefix "$SCRIPT_DIR" run build:macos-input

mkdir -p "$HOME/Library/LaunchAgents" "$LOG_DIR"

cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>me.yuchu.erebus.remote-host</string>
  <key>LimitLoadToSessionType</key>
  <string>Aqua</string>
  <key>ProgramArguments</key>
  <array>
    <string>${NODE_BIN}</string>
    <string>${SCRIPT_DIR}/src/index.mjs</string>
    <string>--url</string>
    <string>${URL}</string>
    <string>--room</string>
    <string>${ROOM}</string>
    <string>--agent</string>
    <string>${AGENT}</string>
    <string>--label</string>
    <string>${LABEL}</string>
    <string>--profile</string>
    <string>${PROFILE}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${PATH_ENV}</string>
    <key>EREBUS_TOKEN</key>
    <string>${TOKEN}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${LOG_DIR}/stdout.log</string>
  <key>StandardErrorPath</key>
  <string>${LOG_DIR}/stderr.log</string>
</dict>
</plist>
EOF

chmod 600 "$PLIST"
launchctl bootout "gui/$(id -u)" "$PLIST" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"

echo "Installed & started me.yuchu.erebus.remote-host!"
echo "  URL:   $URL/remote (room: $ROOM)"
echo "  Logs:  $LOG_DIR/stdout.log"
echo ""
echo "macOS Permissions (System Settings -> Privacy & Security):"
echo "  Because launchd runs node as the TCC responsible process for child binaries:"
echo "  1. Accessibility / Device Control & Data Access (设备控制和数据访问): add ${NODE_BIN}"
echo "  2. Screen Recording (if separate on your macOS version): add ${NODE_BIN}"
echo "  Then restart the LaunchAgent: launchctl kickstart -k gui/\$(id -u)/me.yuchu.erebus.remote-host"
