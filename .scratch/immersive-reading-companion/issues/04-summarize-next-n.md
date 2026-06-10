# 04 — Summarize next N

Status: done
Type: AFK

## Parent

`docs/PRD.md`

## What to build

The hero momentum action. From the current Position, the reader picks a granularity N (next paragraphs / pages / chapter) and gets a summary, so they can judge skip-or-read. This slice carries the core AI plumbing the later actions reuse: extract positioned text for the local window (validated by the PDF.js spike), a cloud LLM adapter (Claude) using the reader's own API key (per ADR-0006), and processing only the position-local window — never the whole book (per ADR-0003).

## Acceptance criteria

- [ ] Reader can choose N as paragraphs, pages, or a chapter, relative to current Position
- [ ] The text for that window is extracted in correct reading order and sent to the LLM
- [ ] Reader can enter and store their own LLM API key locally (BYO key)
- [ ] A readable summary of the chosen window is shown
- [ ] Only the selected window is processed — no whole-book ingestion, no upfront pass
- [ ] No AI call happens until the reader triggers this action

## Blocked by

- `01-reader-skeleton`

## Comments

- 2026-06-08: Folded into one unified AI panel (with issue 07). A single textarea: empty box = summarise (built-in prompt), typed text = ask. The window is chosen by Granularity: Page (N pages from Position, marked orange) or Selected text (native browser highlight, mirrored by a persistent blue overlay). A Chapter window was tried and removed (a whole chapter is too much text). Visual on-page marking replaced the begin/end text citation. Files: src/render/summary-panel.ts, src/core/llm.ts.
