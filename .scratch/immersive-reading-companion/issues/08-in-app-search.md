# 08 — In-app text search

Status: done
Type: AFK

## Parent

`docs/PRD.md`

## What to build

Real in-app search over the Document (the browser's Cmd+F can't find PDF text because pages render to canvas). A search box finds all matches across the book, lists them in a results panel with context snippets + page numbers, lets the reader jump to next/previous match (scrolling the Reader to it), and **highlights the matched text in yellow** on the rendered page. Deterministic — no LLM (ADR-0003).

## Acceptance criteria

- [ ] A search box in the app (intercepts Ctrl/Cmd+F so it focuses the in-app search, not the browser's)
- [ ] Searching finds all matches across all pages (case-insensitive), with a match count (e.g. "3 / 27")
- [ ] A results list/preview shows every match with a text snippet and its page number; clicking a result jumps to it
- [ ] Next/Prev cycle through matches, scrolling the Reader so the current match is in view
- [ ] The current match is highlighted in yellow on the page (overlay positioned via the PDF text bounding box, mapped through the render scale)
- [ ] Scanning a 400+ page book stays responsive (progressive/cached extraction); no whole-book LLM work
- [ ] Reading and the other panels keep working

## Blocked by

- `01-reader-skeleton`

## Comments

- 2026-06-08 (search-UX pass): The floating results list was removed — it rendered unreadably in a narrow corner. Feedback is now the always-visible match count + the on-page yellow highlight. The highlight is a tight sub-rect of the matched substring (not the whole text item / TOC line). Search streams matches and jumps to the FIRST hit immediately (count shows "1 / N…" while the background scan continues); the per-page setTimeout(0) was removed. Jumps are now instant (no smooth-scroll "enumerate" across the whole book). Files: src/core/search.ts, src/render/search-bar.ts, src/render/renderer.ts (scrollToPage default = "instant").
