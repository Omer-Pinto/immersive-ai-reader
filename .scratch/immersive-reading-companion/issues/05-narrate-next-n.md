# 05 — Narrate next N

Status: done
Type: AFK

## Parent

`docs/PRD.md`

## What to build

On-demand audio Narration from the current Position so the reader can rest their eyes and keep moving. v1 uses local-first TTS (browser Web Speech API to start; local neural like Kokoro/Piper if voice quality demands — per ADR-0005), with a speed dial and coarse (page/paragraph) highlighting of what's being read. No per-word "yellow marker" sync in v1. No LLM involved — this is independent of the Summarize action.

## Acceptance criteria

- [x] Reader can start Narration from the current Position over a chosen stretch (paragraphs/pages)
- [x] Audio plays via local TTS with no paid cloud call by default
- [x] A speed dial adjusts narration pace
- [x] The currently-narrated page/paragraph is highlighted coarsely (no per-word marker)
- [x] Narration can be paused/stopped, and reading continues normally

## Blocked by

- `01-reader-skeleton`

## Notes for the implementer (2026-06-08)

Reusable seams now in the codebase from the search/AI work:
- **Position**: `reader.position.page` + `reader.goToPage(n)` (src/core/reader.ts). The renderer (src/render/renderer.ts) owns scroll and exposes `goToPage`, `markPageRange(start,end)`, `clearPageMarks`, `onSelection`, `clearSelection` via InitReaderResult, wired into panels through src/main.ts (`view` controls).
- **Window text**: `extractPageWindow({pdf,startPage,numPages})` (src/core/text-extraction.ts) → reading-order text for a page range. Reuse for "narrate next N".
- **Control panel pattern**: src/render/summary-panel.ts shows how to inject a side panel and wire it to the reader. Narration controls (play / pause / stop + speed dial) can follow the same pattern.
- **Coarse "currently narrating" highlight**: reuse the per-page overlay pattern (.page-mark / .selection-mark in renderer.ts) for page/paragraph highlighting — NO per-word sync (ADR-0005).
- No LLM (ADR-0003/0005). Web Speech API first; local neural (Kokoro/Piper) only if quality demands; paid cloud TTS only as fallback.

## Implementation (2026-06-08)

- **`src/core/narration.ts`** — headless, DOM-free narrator. `SpeechEngine` interface (the audio backend, injected), `splitIntoChunks()` (sentence-ish chunks ≤220 chars — sidesteps the Chrome long-utterance truncation bug), and `createNarrator()` state machine (idle/playing/paused) that sequences page-by-page, fires `onPageStart(page)` for the coarse highlight, and supports `setRate` (restarts the current chunk so the new pace is heard immediately). A generation token ignores stale callbacks after stop/rate-change.
- **`src/render/narration-panel.ts`** — slim control bar under the nav (inside the reader column): Play / Pause / Stop, "N page(s) from here", and a speed dial (0.5–2.0×). Default backend is the browser **Web Speech API**; overridable via `window.__narrationEngine` (the seam a local-neural voice would use, and what E2E drives). Extracts each page separately (reuses `extractPageWindow`) so the highlight tracks page-by-page.
- **`src/render/renderer.ts`** — added `markNarrating(page)`/`clearNarrating()` + green `.narrate-mark` band (distinct from the orange AI-summary mark). Narration also calls `goToPage` so the reader follows along.
- **Wiring**: `src/main.ts` injects the bar after the AI panel.
- **Verified live** on the real app (:6060) against the actual Web Speech API via Playwright: utterances fire with the correct per-page text + rate, highlight tracks and follow-scrolls, pause halts advancement, resume continues, stop cancels + clears. Tests: `tests/unit/narration.test.ts` (14) + `tests/e2e/narration.spec.ts` (10).
