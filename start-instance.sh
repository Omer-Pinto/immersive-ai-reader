#!/usr/bin/env bash
# Launch one isolated instance of the app on custom ports (for parallel worktrees).
#   ./start-instance.sh <BACKEND_PORT> <FRONTEND_PORT>
# Defaults to the canonical 8200 / 6060 if no args given.
#
# Point the backend at the kokoro model files via env, so a fresh worktree
# (which has none of its own) still synthesizes.
# The SQLite library at ~/.immersive_reader is shared across instances (read-mostly).
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BE_PORT="${1:-8200}"
FE_PORT="${2:-6060}"

# The model files are in the main checkout's root (gitignored). A worktree has
# no copy of its own, so look in this folder first, then in the main checkout.
MODELS_DIR="$ROOT"
if [ ! -f "$MODELS_DIR/kokoro-v1.0.onnx" ]; then
  MAIN_CHECKOUT="$(cd "$(git -C "$ROOT" rev-parse --git-common-dir)/.." && pwd)"
  [ -f "$MAIN_CHECKOUT/kokoro-v1.0.onnx" ] && MODELS_DIR="$MAIN_CHECKOUT"
fi
export KOKORO_MODEL_PATH="${KOKORO_MODEL_PATH:-$MODELS_DIR/kokoro-v1.0.onnx}"
export KOKORO_VOICES_PATH="${KOKORO_VOICES_PATH:-$MODELS_DIR/voices-v1.0.bin}"

set -a
# shellcheck disable=SC1091
[ -f "$ROOT/.env" ] && . "$ROOT/.env"
set +a

# shellcheck disable=SC1091
source "$ROOT/scripts/logging.sh"
BE_LOG="$LOG_DIR/backend-$BE_PORT.log"
FE_LOG="$LOG_DIR/frontend-$FE_PORT.log"

echo "Backend  → http://127.0.0.1:$BE_PORT"
cd "$ROOT/backend"
# shellcheck disable=SC1091
source .venv/bin/activate
log_note "$BE_LOG" "=== start-instance.sh: starting the backend"
uvicorn app.server:app --host 127.0.0.1 --port "$BE_PORT" > >(stamp_to "$BE_LOG") 2>&1 &
BACKEND_PID=$!
stopping() {
  echo; echo "Stopping..."
  log_note "$BE_LOG" "=== start-instance.sh is exiting (${1:-exit}): stopping the backend"
  log_note "$FE_LOG" "=== start-instance.sh is exiting (${1:-exit})"
  kill "$BACKEND_PID" 2>/dev/null || true
}
trap 'stopping exit' EXIT
trap 'stopping "signal INT"; trap - EXIT; exit 130' INT
trap 'stopping "signal TERM"; trap - EXIT; exit 143' TERM
trap 'stopping "signal HUP (the terminal or session that started it closed)"; trap - EXIT; exit 129' HUP

echo "Frontend → http://localhost:$FE_PORT (proxy → :$BE_PORT)"
cd "$ROOT"
log_note "$FE_LOG" "=== start-instance.sh: starting the frontend"
VITE_PORT="$FE_PORT" VITE_API_TARGET="http://127.0.0.1:$BE_PORT" npm run dev 2>&1 | stamp_to "$FE_LOG"
