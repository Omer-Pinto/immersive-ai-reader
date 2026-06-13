#!/usr/bin/env bash
# Launch one isolated instance of the app on custom ports (for parallel worktrees).
#   ./start-instance.sh <BACKEND_PORT> <FRONTEND_PORT>
# Defaults to the canonical 8200 / 6060 if no args given.
#
# The kokoro model files live in the sibling `with_grill` repo; point the backend
# at them via env so a fresh worktree (which lacks the symlinks) still synthesizes.
# The SQLite library at ~/.immersive_reader is shared across instances (read-mostly).
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BE_PORT="${1:-8200}"
FE_PORT="${2:-6060}"

MODELS_DIR="/Users/omerpinto/code/home/immersive_ai_reader_companion/with_grill"
export KOKORO_MODEL_PATH="${KOKORO_MODEL_PATH:-$MODELS_DIR/kokoro-v1.0.onnx}"
export KOKORO_VOICES_PATH="${KOKORO_VOICES_PATH:-$MODELS_DIR/voices-v1.0.bin}"

set -a
# shellcheck disable=SC1091
[ -f "$ROOT/.env" ] && . "$ROOT/.env"
set +a

echo "Backend  → http://127.0.0.1:$BE_PORT"
cd "$ROOT/backend"
# shellcheck disable=SC1091
source .venv/bin/activate
uvicorn app.server:app --host 127.0.0.1 --port "$BE_PORT" &
BACKEND_PID=$!
trap 'echo; echo "Stopping..."; kill "$BACKEND_PID" 2>/dev/null || true' EXIT INT TERM

echo "Frontend → http://localhost:$FE_PORT (proxy → :$BE_PORT)"
cd "$ROOT"
VITE_PORT="$FE_PORT" VITE_API_TARGET="http://127.0.0.1:$BE_PORT" npm run dev
