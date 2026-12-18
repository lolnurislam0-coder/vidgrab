#!/usr/bin/env bash
set -e
cd "$(dirname "$0")"
echo "Starting VidGrab at http://localhost:${PORT:-3456}"
exec node server.js
