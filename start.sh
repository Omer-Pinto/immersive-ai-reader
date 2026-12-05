#!/usr/bin/env bash
# Launch the Immersive AI Reading Companion: backend (background) + frontend (foreground).
# Ctrl-C stops both. Backend on :8200, frontend (Vite) on :6060.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "Starting backend on http://127.0.0.1:8200 ..."
# Load any vars in .env into the BACKEND process. (The AI Companion needs none:
# it uses Claude Code's own login on this Mac, ADR-0012.)
set -a
# shellcheck disable=SC1091
[ -f "$ROOT/.env" ] && . "$ROOT/.env"
set +a
cd "$ROOT/backend"
# shellcheck disable=SC1091
source .venv/bin/activate
uvicorn app.server:app --host 127.0.0.1 --port 8200 &
BACKEND_PID=$!
trap 'echo; echo "Stopping..."; kill "$BACKEND_PID" 2>/dev/null || true' EXIT INT TERM

echo "Starting frontend on http://localhost:6060 ..."
cd "$ROOT"
npm run dev
