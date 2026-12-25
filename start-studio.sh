#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
PORT="${PORT:-4102}"
echo "Starting Mr. Bean Music Space Studio on http://localhost:${PORT} ..."
exec node studio/server.mjs
