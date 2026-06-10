# 02 — Chapter/page map from embedded outline

Status: done
Type: AFK

## Parent

`docs/PRD.md`

## What to build

A navigable chapter/page map built by parsing the PDF's embedded outline and page tree — deterministically, with no LLM (per ADR-0003). Show the map (table of contents) and let the reader jump to any chapter/section, updating Position. If a PDF has no embedded outline, show nothing fabricated — degrade gracefully (no map).

## Acceptance criteria

- [ ] On open, the embedded PDF outline is parsed into a chapter/section tree with target pages
- [ ] The reader can click an entry to jump to that location (Position updates)
- [ ] No LLM call is made to build the map
- [ ] A PDF with no embedded outline opens cleanly with no map and no error
- [ ] The reading session is otherwise unaffected (still a plain reader)

## Blocked by

- `01-reader-skeleton`
