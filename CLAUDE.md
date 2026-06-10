# Immersive AI Reading Companion

A web app that **accompanies** you through long technical PDFs (books + articles) to beat micro-abandonment — not a one-shot digester. Reader-first: renders the real PDF, owns your position, AI is opt-in per action.

- Domain glossary: `CONTEXT.md`
- Decisions: `docs/adr/` (read before changing anything in the area)
- Current plan: `docs/PRD.md`

## Architecture & running

Full-stack, local-first (ADR-0008):
- **Frontend**: vanilla TS + Vite (`src/`), served on `:6060`. Two views — Library (`src/render/library.ts`) and Reader — switched in `src/main.ts`.
- **Backend**: Python FastAPI (`backend/app/`), on `:8200`; Vite proxies `/api/*` → backend. Owns the SQLite Library, stored PDFs, cover thumbnails, resume positions, full-book search, text extraction, and **neural streaming TTS** (kokoro-onnx). API client: `src/core/api.ts`.

Run both with **`./start.sh`** (backend in background + Vite in foreground). Backend deps: `backend/.venv` (`pip install -r backend/requirements.txt`); the kokoro model files (`kokoro-v1.0.onnx`, `voices-v1.0.bin`, gitignored) are symlinked from the sibling repo. Backend tests: `backend/.venv/bin/python -m pytest -m "not slow"` (slow = real synthesis). Frontend: `npm test` (Vitest) + `npm run test:e2e` (Playwright). Verify real interactions in-browser, don't trust green tests.

## Agent skills

### Issue tracker

Issues/PRDs live as local markdown under `.scratch/<feature>/`. See `docs/agents/issue-tracker.md`.

### Triage labels

Five canonical roles, default strings (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context (`CONTEXT.md` + `docs/adr/` at root). See `docs/agents/domain.md`.
