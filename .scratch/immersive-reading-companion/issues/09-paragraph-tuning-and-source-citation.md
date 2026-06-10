# 09 — Paragraph tuning + LLM source-span citation

Status: done
Type: AFK

## Parent

`docs/PRD.md`

## What to build

Two refinements to the AI panel (#4/#7):

1. **Paragraph segmentation tuning.** The current heuristic mis-segments — e.g. it treats a page title/heading as the first paragraph. A paragraph should be a contiguous block of text bounded by whitespace (a blank vertical gap), matching how a human reads "a paragraph." Headings should not be silently merged into the following body as one block, and the body paragraph boundaries should land on real whitespace breaks.

2. **Source-span citation in answers.** The model must prefix its summary/answer with the exact part of the book it relied on, e.g.: *Based on this part of the book: "<start text> … <end text>"* — and, when the Web source contributed, note the web sources too. Then the actual summary/answer follows. Implemented via the prompt/instruction sent to the model.

## Acceptance criteria

- [ ] Paragraph granularity segments on whitespace breaks; a leading heading is not treated as a body paragraph (verified on a real technical page)
- [ ] The model's response begins with the book span it used, quoting start…end text
- [ ] When Source is Web or Both, the response also notes the web source(s) used
- [ ] Existing AI-panel behavior (modes, sources, model dropdown) unchanged otherwise

## Blocked by

- `04-summarize-next-n`

## Comments

- 2026-06-08: REVERSED by user direction. Paragraph granularity was removed entirely (it segmented unreliably and treated figure captions as paragraphs). The "Based on this part of the book: <first> … <last>" source-span citation was also removed — it was unreliable (returned chapter titles as the "end") and is replaced by on-page colour marks (orange page band; blue text selection). extractParagraphWindow and its tests/fixtures were deleted. Kept for history; both original deliverables were intentionally undone.
