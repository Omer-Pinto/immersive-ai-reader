# Immersive AI Reading Companion

A web app that **accompanies** you through long technical PDFs (books + articles) to beat micro-abandonment — not a one-shot digester. Reader-first: renders the real PDF, owns your position, AI is opt-in per action.

- Domain glossary: `CONTEXT.md`
- Decisions: `docs/adr/` (read before changing anything in the area)
- Current plan: `docs/PRD.md`

## Product view

- Mac-only web app. No mobile or live "in the car" mode; offline/away-from-desk listening is served only by Record → MP3.
- No reading history — only a single resume position per book (no log of pages read, skipped, or revisited).
- The LLM Companion runs **any user-written prompt over any user-selected part of the book** (pages or selected text), not just summarize/Q&A. It replaces copy-pasting large passages to/from ChatGPT.
- Design constraints: user stays in control, AI is opt-in per action (no autonomous behavior), chapter/sub-chapter is the semantic unit (not the page), LLM calls stay bounded and cost-aware.
- Long-term direction: persist Companion notes across the whole Library and turn them into reusable knowledge (graph nodes / RAG). Aspirational, not planned work.

## IMPORTANT — communication discipline

**a. In the CLI: be punctual and to-the-point.** Say what you did / are about to do in the fewest clear lines — lead with the decision or result. Do **not** post a wall of text after every tool/agent loop: it creates fatigue and buries the one line the user needs to catch a wrong move before it happens. Terse, not cryptic — short enough to read, complete enough to act on. **Avoid heavy technical jargon, and don't write in a way that assumes the reader knows every detail of the code.** When technical detail is genuinely needed, lead with a plain-language summary anyone can follow, then put the specifics separately under a line like *"More notes for the implementing agent: …"*.

**b. In markdown docs (handoffs, ADRs, …) and GitHub issues: keep them short.** No walls of text. A doc that runs hundreds of lines and gets rewritten every commit is unreadable, un-maintainable, and wastes tokens for nothing. Write only what a human will actually read; reference other files by path instead of duplicating them; favor a few tight lines over paragraphs.

## Architecture & running

Full-stack, local-first (ADR-0008):
- **Frontend**: vanilla TS + Vite (`src/`), served on `:6060`. Two views — Library (`src/render/library.ts`) and Reader — switched in `src/main.ts`.
- **Backend**: Python FastAPI (`backend/app/`), on `:8200`; Vite proxies `/api/*` → backend. Owns the SQLite Library, stored PDFs, cover thumbnails, resume positions, full-book search, text extraction, and **neural streaming TTS** (kokoro-onnx). API client: `src/core/api.ts`.

Run both with **`./start.sh`** (backend in background + Vite in foreground). The app must never live inside a Claude Code session (it dies when the session closes): an agent starts it detached and on the Tailscale address, never on localhost — `(VITE_HOST=100.90.251.7 nohup ./start.sh >/dev/null 2>&1 &)`. Backend deps: `backend/.venv` (`pip install -r backend/requirements.txt`); the kokoro model files (`kokoro-v1.0.onnx`, `voices-v1.0.bin`, gitignored) are symlinked from the sibling repo. Backend tests: `backend/.venv/bin/python -m pytest -m "not slow"` (slow = real synthesis). Frontend: `npm test` (Vitest) + `npm run test:e2e` (Playwright). Verify real interactions in-browser, don't trust green tests.

## Logs

Read the logs **only when the owner asks about the app's state or reports a bug** (it fell, hung, a narration / AI action failed). Then open them before reading code or guessing, and do not answer "no trace" without having looked. Do not read them for any other task.

- Where: `~/.immersive_reader/logs/` — `backend-<port>.log` and `frontend-<port>.log` (8200 / 6060 for the main app). Every line has a time; match it to when the owner says it happened.
- What is in them: every request with its status, Python tracebacks, `browser reported [narration]: …` (what the page itself saw fail, sent through `POST /client-log`), and `=== start.sh is exiting (…)` with the reason (a signal, a closed terminal or session).
- Written by `scripts/logging.sh`, sourced by `start.sh` and `start-instance.sh`. A new kind of failure in the browser should report itself with `reportClientError()` (`src/core/api.ts`) so it lands there too.

## Parallel multi-agent workflow (how we ship batches of fixes)

The task list lives in **GitHub Issues** (`gh issue list`). It is the source of truth for what is open; the old `open_issues.md` file is retired.

To execute a batch, use **git worktrees + parallel expert sub-agents** against a **designated integration branch** (the "test main" the user picks, e.g. `enhance_reader`), kept separate from `master`/6060:

1. **Integration branch in its own worktree**, created OUTSIDE the repo (sibling dir) so `master`/6060 stays untouched. Run it on **dedicated ports (never 6060/8200)** via `./start-instance.sh <BACKEND_PORT> <FRONTEND_PORT>` (vite.config reads `VITE_PORT`/`VITE_API_TARGET`; the kokoro model path is wired by that script). Convention so far: integration on **6160/8260**.
2. **One feature worktree per independent task**, branched off the integration branch, assigned to an **expert sub-agent** (`typescript-pro`, `python-pro`, `ui-designer`, …). Split tasks so **no two agents touch the same file** — that's the only hard constraint for safe parallelism.
3. As each agent finishes: merge its branch into the integration branch, **gate it** (`npm run build`, `npm test`, backend `pytest -m "not slow"`), then **verify the REAL behavior in a browser** (Playwright/MCP) — do NOT trust green tests or UI numbers (e.g. the narration seek-bar value lied; verify the actual audio). Prune the feature worktree (keep the branch).
4. Update the GitHub issue yourself when work lands (comment / close); don't let sub-agents open or close issues.
5. **Merging the integration branch → `master` is the USER's decision, never the model's.** Each round merges a large amount of content; the user must test it on the integration port and **explicitly approve** before anything lands on `master`. Do NOT merge to `master` on your own judgement, no matter how green the tests are — wait for an explicit "merge it" / "approved". Until then, keep work on the integration branch and 6060 untouched.

Gotchas learned the hard way: kill instances by **exact port** (`lsof -ti tcp:PORT | xargs kill`), never broad `pkill` (it killed the user's 6060); sub-agents sometimes claim they committed but didn't — verify with `git log`; `git add -A` can stage the `backend/.venv` symlink (gitignored); the running app can stop on its own when a background session ends — if 6060 goes dark, just restart it with `./start.sh` (or `./start-instance.sh <backend_port> <frontend_port>` for a non-default port).

**Parked, needs the owner's decisions first:** the chapter-timeline narration rebuild (GitHub issue #1). Don't start it unless asked.

To kick off a new batch, tell the agent: *"spawn worktrees as in CLAUDE.md with `<branch>` as the integration branch to merge into."*

## Agent skills

### Issue tracker

GitHub Issues on this repo (`gh issue …`). See `docs/agents/issue-tracker.md`.

### Triage labels

Five canonical roles, default strings (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context (`CONTEXT.md` + `docs/adr/` at root). See `docs/agents/domain.md`.
