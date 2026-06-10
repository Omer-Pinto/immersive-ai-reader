# 07 — Ask + grounding toggle

Status: done
Type: AFK

## Parent

`docs/PRD.md`

## What to build

A free-form question box so the reader can resolve confusion in place, with a Grounding toggle that selects the answer source: *from the book* (answer only from the Document's content near Position) vs *from outside* (the model's general knowledge — for when the book is old or a broader view is wanted), per the glossary.

## Acceptance criteria

- [ ] Reader can type a free-form question and get an answer
- [ ] A visible toggle switches between "from the book" and "from outside" grounding
- [ ] "From the book" answers are constrained to the Document's nearby content
- [ ] "From outside" answers use the model's general knowledge
- [ ] Uses the same BYO-key cloud LLM adapter from the Summarize slice
- [ ] No AI call until the reader asks

## Blocked by

- `04-summarize-next-n`

## Comments

- 2026-06-08: Merged into the single-box AI panel — no separate Summarize/Ask modes anymore. Empty box summarises, a typed question asks, both over the same Window (Page / Selected text). Grounding (Source) is Book-only for now: Web and Both are disabled pending a real spec (see issue 11). Files: src/render/summary-panel.ts.
