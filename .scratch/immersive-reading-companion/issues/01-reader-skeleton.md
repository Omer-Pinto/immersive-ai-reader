# 01 — Reader skeleton: open and render a PDF

Status: done
Type: AFK

## Parent

`docs/PRD.md`

## What to build

The tracer-bullet Reader: open a local PDF Document and read it like a normal reader. Render pages faithfully with PDF.js (figures/code/equations intact) in a **continuous vertical scroll** (not a page-turner — pages stack and the reader scrolls through them naturally), lazy-rendering pages as they near the viewport so a 400+ page book stays responsive. The app owns the reader's current Position, derived from whichever page is currently in view; "go to page" scrolls to that page. No AI, no tokens spent — this is a plain reader (per ADR-0003).

## Acceptance criteria

- [ ] Can open a local PDF file (book or article) and see it rendered
- [ ] **Continuous vertical scroll** through the whole book (no click-per-page turning)
- [ ] Pages lazy-render as they approach the viewport; a 400+ page book stays responsive
- [ ] Current Position (page) reflects the page currently in view; a "go to page" control scrolls to it
- [ ] The empty-state prompt disappears once a Document is loaded (no overlap with the page)
- [ ] Figures, code blocks, and equations render faithfully (real PDF, per ADR-0002)
- [ ] The app exposes the current Position (page) for later actions to consume
- [ ] Opening and reading spends zero LLM/network tokens

## Blocked by

None - can start immediately.
