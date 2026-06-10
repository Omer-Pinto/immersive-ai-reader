# 12 — Text selection robustness on scrambled-text PDFs

Status: needs-triage
Type: AFK

## Parent

`docs/PRD.md` (Reader surface — "current position + window selection"). Related: ADR-0002 (positioned text layer).

## Observation

Native text selection over the PDF.js text layer is **clean on some books and
over-captures on others** — it depends entirely on the source PDF, not on a
uniform bug. Confirmed by the user: a clean born-digital book selects fine; an
OceanofPDF re-export of "Hands-On ML" over-captures (worse when dragging upward).

## Why

Selection walks the text layer in **DOM order** between press and release. For
clean exports DOM order ≈ visual reading order, so selection is crisp. For
scanned/OCR'd, multi-column, or re-exported PDFs the spans land in the DOM out
of visual order, so a drag grabs everything between two spans in DOM order —
much more than the visual rectangle swept.

## Already done (partial)

Added the pdfjs viewer's selection-boundary plumbing to our bare `TextLayer`:
an `.endOfContent` backstop + a `selecting` class toggled on pointer down/up
(src/render/renderer.ts). This fixes empty-gap drags but **cannot** fix
genuinely out-of-order spans.

## What to consider

- Re-sort the text layer spans by visual position (y then x) before/at render so
  DOM order matches reading order, making selection track the visual sweep.
  Trade-offs: must not break the alignment of spans over the canvas glyphs, and
  reading-order sorting of complex layouts (columns, footnotes) is itself hard.
- Alternatively, derive the picked text from the selection's geometry (client
  rects) intersected with span boxes, rather than `Selection.toString()`.

## Acceptance criteria (draft)

- [ ] Selection text matches the visual sweep on a known scrambled-text PDF
- [ ] No regression on clean PDFs or on span/canvas alignment

## Notes

The "Picked N chars: start … end" readout in the AI panel was added so the user
can see selection boundaries and detect over-capture; keep it.
