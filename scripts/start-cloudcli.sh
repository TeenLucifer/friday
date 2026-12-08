#!/usr/bin/env bash
#
# FRIDAY Workbench startup script for macOS / Linux.
#
# Supported environment variables (all optional):
#   WORKSPACES_ROOT  Workspace root for repos & file tree (default: "$HOME/workbench")
#   WORKBENCH_ROOT   Task workbench root for tasks/_friday (default: "$WORKSPACES_ROOT")
#   SERVER_PORT      HTTP backend port                     (default: "3001")
#   HOST             Bind address                          (default: "127.0.0.1")
#   FRIDAY_DATA_DIR  Data/config directory override        (optional; defaults to ~/.friday with ~/.cloudcli fallback)
#   DATABASE_PATH    SQLite auth/session DB path override  (optional; resolved automatically by server when unset)
#   AUTO_BUILD       Set to "0" to skip auto `npm run build` when dist/ is missing (default: "1")
#
# Quick start:
#   chmod +x scripts/start-cloudcli.sh
#   ./scripts/start-cloudcli.sh
#
# macOS launchd (background daemon on login):
#   Save the plist below to ~/Library/LaunchAgents/com.cloudcli.workbench.plist
#   (replace /path/to/claudecodeui and /Users/<you>), then run:
#     launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/com.cloudcli.workbench.plist
#     launchctl kickstart -k "gui/$(id -u)/com.cloudcli.workbench"
#
#   <?xml version="1.0" encoding="UTF-8"?>
#   <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
#   <plist version="1.0">
#   <dict>
#     <key>Label</key><string>com.cloudcli.workbench</string>
#     <key>ProgramArguments</key>
#     <array>
#       <string>/bin/bash</string>
#       <string>/path/to/claudecodeui/scripts/start-cloudcli.sh</string>
#     </array>
#     <key>EnvironmentVariables</key>
#     <dict>
#       <key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
#       <key>WORKSPACES_ROOT</key><string>/Users/YOU/workbench</string>
#       <key>SERVER_PORT</key><string>3001</string>
#       <key>HOST</key><string>127.0.0.1</string>
#     </dict>
#     <key>RunAtLoad</key><true/>
#     <key>KeepAlive</key><true/>
#     <key>StandardOutPath</key><string>/Users/YOU/.cloudcli/logs/server.out.log</string>
#     <key>StandardErrorPath</key><string>/Users/YOU/.cloudcli/logs/server.err.log</string>
#   </dict>
#   </plist>

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

export WORKSPACES_ROOT="${WORKSPACES_ROOT:-$HOME/workbench}"
export WORKBENCH_ROOT="${WORKBENCH_ROOT:-$WORKSPACES_ROOT}"
export SERVER_PORT="${SERVER_PORT:-3001}"
export HOST="${HOST:-127.0.0.1}"
AUTO_BUILD="${AUTO_BUILD:-1}"

if ! command -v node >/dev/null 2>&1; then
  echo "[friday] Error: node is not installed or not in PATH." >&2
  exit 1
fi

mkdir -p "$WORKSPACES_ROOT" "$WORKBENCH_ROOT/tasks"
if [ -n "${DATABASE_PATH:-}" ]; then
  export DATABASE_PATH
  mkdir -p "$(dirname "$DATABASE_PATH")"
fi

CLI_ENTRY="$APP_ROOT/dist-server/server/modules/cli/cli.js"
CLIENT_ENTRY="$APP_ROOT/dist/index.html"

if [ ! -f "$CLI_ENTRY" ] || [ ! -f "$CLIENT_ENTRY" ]; then
  if [ "$AUTO_BUILD" = "0" ]; then
    echo "[friday] Missing build output ($CLI_ENTRY or $CLIENT_ENTRY)." >&2
    echo "[friday] Run 'cd \"$APP_ROOT\" && npm install && npm run build' first." >&2
    exit 1
  fi
  if [ ! -d "$APP_ROOT/node_modules" ]; then
    echo "[friday] node_modules not found. Run 'cd \"$APP_ROOT\" && npm install && npm run build' first." >&2
    exit 1
  fi
  echo "[friday] Build output missing; running 'npm run build' in $APP_ROOT..."
  (cd "$APP_ROOT" && npm run build)
fi

cd "$APP_ROOT"
echo "[friday] Starting FRIDAY Workbench on http://${HOST}:${SERVER_PORT}"
echo "[friday] WORKSPACES_ROOT=${WORKSPACES_ROOT} WORKBENCH_ROOT=${WORKBENCH_ROOT}${DATABASE_PATH:+ DATABASE_PATH=${DATABASE_PATH}}"
exec node "$CLI_ENTRY" start "$@"
