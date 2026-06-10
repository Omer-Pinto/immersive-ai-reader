# PRD — Immersive AI Reading Companion (v1)

> Glossary: see [CONTEXT.md](../CONTEXT.md). Decisions: see [docs/adr/](./adr/).
> Tracker not configured — this PRD lives on disk. Label intent: `ready-for-agent`.

## Problem Statement

I value deep technical books, but I keep abandoning them. Not because the material is bad — because I hit a stretch of 10–15 pages I don't have the time, energy, or will for *today*. I stop, "for a few days" becomes forever, and a good book dies at page 200. I can't skim a dense technical book well as a human, so I have no way to keep momentum across the boring or hard stretch. This is **micro-abandonment**, and existing tools don't fix it: NotebookLM/ChatGPT *digest* a whole book in one shot (and the quality is mush on a 700-page book) — they don't *accompany* me as I actually read through it.

## Solution

A web app that is a real **Reader** — it renders my actual PDF and owns my **Position** — with an AI **Companion** woven into it. By default it's just a PDF reader (zero AI, zero cost). When I'm stuck, I can, from where I am: get a **summary of the next N** paragraphs/pages/chapter so I can judge skip-or-read; have the next N **narrated** so my eyes can rest; **explain** a paragraph or a figure; or **ask** a question with a **grounding toggle** (answer from the book vs. from outside knowledge, since the book may be old). The promise: **devour** serious books progressively instead of one-shot summarizing them.

## User Stories

1. As a reader, I want to open a PDF and immediately read it like a normal reader, so that nothing is between me and the book.
2. As a reader, I want zero AI calls (and zero cost) until I explicitly ask for an AI action, so that idle reading is free and private.
3. As a reader, I want the app to know my current page/position, so that every AI action can operate on "from here."
4. As a reader, I want the app to render figures, code, and equations faithfully (real PDF), so that a technical book stays worth reading.
5. As a reader, I want a navigable chapter/page map built on open (from the PDF outline, no LLM), so that I can jump around.
6. As a reader stuck before a boring stretch, I want a summary of the next N paragraphs/pages/chapter, so that I can decide whether to read it carefully or skip it.
7. As a reader, I want to choose the granularity N (paragraphs, pages, or chapter) for summarize and narrate, so that I control the dose.
8. As a tired reader, I want the next N narrated aloud from my position, so that I can rest my eyes and still progress.
9. As a reader, I want a speed dial on narration, so that I can pace it to my attention.
10. As a reader, I want narration to use a local/free voice by default, so that I'm not paying per page.
11. As a reader, I want to explain this paragraph, so that I can get past a dense passage without quitting.
12. As a reader, I want to explain this figure/diagram, so that visual material isn't a dead end.
13. As a reader, I want to ask a free-form question about what I'm reading, so that I can resolve confusion in place.
14. As a reader, I want a grounding toggle on Ask (from the book vs. from outside knowledge), so that I can get either the author's view or a modern/broader one when the book is old.
15. As a reader, I want AI actions to process only the window near my position, so that quality stays sharp and cost stays proportional to what I actually read.
16. As a reader, I want to bring my own LLM API key, so that I control cost and provider.
17. As a reader, I want the app to work offline as a plain reader, so that connectivity isn't required to read.
18. As a returning reader, I want my position remembered per document, so that I resume where I left off.
19. As a reader with both books and articles, I want both to be first-class PDFs, so that I use one tool for both.
20. As a reader, I want an AI action that's slow or failing to never block plain reading, so that the book is always usable.

## Implementation Decisions

- **Platform:** Web app. PDF rendering + positioned text extraction via **PDF.js**; narration playback via Web Audio / browser speech. (ADR-0004)
- **Reader owns position:** the app renders the real PDF and tracks current page/position; all actions are parameterized by Position + a window (next N at chosen granularity). (ADR-0001)
- **Hybrid PDF model:** render the real PDF page for fidelity; separately extract a **positioned text layer** (text + bounding boxes) to feed summarize/explain/ask and any highlighting. (ADR-0002)
- **Lazy, opt-in AI:** opening a document does **no** LLM/voice work beyond non-LLM structure parsing (PDF outline + page tree → chapter/page map). All semantic work is on-demand and position-local. (ADR-0003)
- **No per-word narration sync in v1:** narration plays from position with at most coarse (page/paragraph) highlighting; the "yellow marker" karaoke sync is deferred. (ADR-0005)
- **Local-first TTS:** Web Speech API first; local neural (Kokoro/Piper) if voice quality demands; paid cloud TTS only as a fallback. (ADR-0005)
- **Cloud LLM, BYO key, for comprehension:** the four text/image actions use a cloud LLM (Claude) with the user's own key; image-explain needs multimodal. Fully-local LLM is a later toggle. (ADR-0006)
- **Action set (all four ship in v1):** summarize-next-N, narrate-next-N, explain (paragraph or image), ask (with grounding toggle).
- **Proposed seams / modules:**
  - **Reader surface** — renders PDF, owns Position, exposes "current position + window selection."
  - **Document structure parser** — PDF outline/page tree → chapter/page map (deterministic, no LLM).
  - **Text-extraction module** — given a page range, returns positioned text in reading order.
  - **Action engine** — single highest-level seam: `(action, position, window, options) → result`. Routes to LLM adapter (summarize/explain/ask) or TTS adapter (narrate). Grounding toggle is an option here.
  - **LLM adapter** — wraps the cloud provider + BYO key.
  - **TTS adapter** — wraps Web Speech / local neural / cloud fallback.

## Testing Decisions

- **Test external behavior, not implementation.** Assert on what a reader observes (a summary of the right page range; narration starting from the right position; an explanation grounded in the selected source), not on prompt internals or provider calls.
- **Highest seam = the Action engine.** Drive it with `(action, position, window, options)` and a real sample technical PDF, assert the result corresponds to the correct window and grounding. LLM/TTS adapters are stubbed at their boundary so tests are deterministic and free.
- **Text-extraction module** gets its own tests against a known sample PDF: given a page range, assert the extracted text is in correct reading order and excludes gutters/footnotes appropriately. This is the riskiest unit and deserves direct coverage.
- **Structure parser** tested against PDFs with and without an embedded outline (assert graceful behavior when no TOC exists — no fabrication on open).
- No prior art in-repo (greenfield); these become the reference patterns.

## Out of Scope

- Per-word "yellow marker" synchronized narration (ADR-0005, later).
- Native macOS / PDFKit build (ADR-0004, later option).
- Fully-local LLM (ADR-0006, later toggle).
- Whole-book upfront digestion, embeddings, podcast/deck generation (the NotebookLM trap — explicitly rejected, ADR-0003).
- Cross-book / cross-chapter "compare X and Y" questions needing a global index.
- Notes/knowledge-base capture, flashcards/spaced-repetition (downstream; a Revu-like module could consume extracted concepts later).
- Project/app connection mode (deprioritized by the user).
- Non-PDF formats (EPUB, DRM'd Kindle).

## Further Notes

- **First build step is a throwaway spike**, before any product code: load a real stuck book, render it via PDF.js, and extract positioned text for a page range. The entire plan rides on PDF.js producing clean text + bounding boxes from real technical PDFs. If clean → proceed. If garbage → reconsider PDFKit (ADR-0004) before investing further.
- Open implementation details intentionally left for build time: exact N-granularity selector UX, the grounding-toggle UI affordance, and the position-memory store.
