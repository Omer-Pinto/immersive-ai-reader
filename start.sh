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
# shellcheck disable=SC1091
source "$ROOT/scripts/logging.sh"
BE_LOG="$LOG_DIR/backend-8200.log"
FE_LOG="$LOG_DIR/frontend-6060.log"
cd "$ROOT/backend"
# shellcheck disable=SC1091
source .venv/bin/activate
log_note "$BE_LOG" "=== start.sh: starting the backend"
uvicorn app.server:app --host 127.0.0.1 --port 8200 > >(stamp_to "$BE_LOG") 2>&1 &
BACKEND_PID=$!
stopping() {
  echo; echo "Stopping..."
  log_note "$BE_LOG" "=== start.sh is exiting (${1:-exit}): stopping the backend"
  log_note "$FE_LOG" "=== start.sh is exiting (${1:-exit})"
  kill "$BACKEND_PID" 2>/dev/null || true
}
trap 'stopping exit' EXIT
trap 'stopping "signal INT"; trap - EXIT; exit 130' INT
trap 'stopping "signal TERM"; trap - EXIT; exit 143' TERM
trap 'stopping "signal HUP (the terminal or session that started it closed)"; trap - EXIT; exit 129' HUP

echo "Starting frontend on http://localhost:6060 ..."
cd "$ROOT"
log_note "$FE_LOG" "=== start.sh: starting the frontend"
npm run dev 2>&1 | stamp_to "$FE_LOG"
