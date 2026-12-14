#!/usr/bin/env bash
# Make executable once: chmod +x start.sh
set -euo pipefail

cd "$(dirname "$0")/web-app"

mode="${1:-prod}"

if ! command -v node >/dev/null 2>&1; then
  echo "Node.js was not found. Install the current LTS from https://nodejs.org/ and try again." >&2
  exit 1
fi

if ! command -v npm >/dev/null 2>&1; then
  echo "npm was not found. Install the current LTS from https://nodejs.org/ and try again." >&2
  exit 1
fi

if [[ ! -d node_modules ]]; then
  echo "Installing dependencies..."
  npm install
fi

case "$mode" in
  prod|production)
    echo "Building PLab..."
    npm run build
    port="${PORT:-8788}"
    echo
    echo "PLab (production)"
    echo "  http://localhost:${port}"
    echo
    echo "The server prints LAN addresses on startup. Press Ctrl+C to stop."
    echo
    export PORT="$port"
    exec npm start
    ;;
  dev|development)
    echo
    echo "PLab (development)"
    echo "  Controller: http://localhost:5178"
    echo "  API / media / WebSocket: port 8788"
    echo
    echo "The server prints LAN addresses on startup. Press Ctrl+C to stop."
    echo
    exec npm run dev
    ;;
  *)
    echo "Usage: $(basename "$0") [prod|dev]" >&2
    echo "  prod (default)  build and serve on PORT (default 8788)" >&2
    echo "  dev             Vite on 5178 + API on 8788" >&2
    exit 1
    ;;
esac
