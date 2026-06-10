# 06 — Explain this (paragraph or figure)

Status: ready-for-agent
Type: AFK

## Parent

`docs/PRD.md`

## What to build

Let the reader get past a dense passage or a hard diagram without quitting. Select a paragraph (text) or a figure region (image), send it to a multimodal cloud LLM (per ADR-0006), and show an explanation. Figure explanation relies on sending the rendered region as an image — diagram internals are not extracted as text (the spike confirmed they scatter).

## Acceptance criteria

- [ ] Reader can select a paragraph and get a plain-language explanation grounded in that text
- [ ] Reader can select a figure/diagram region and get an explanation of the image
- [ ] Uses the same BYO-key cloud LLM adapter from the Summarize slice
- [ ] Only the selected paragraph/region is sent — not the whole page or book
- [ ] No AI call until the reader triggers it

## Blocked by

- `04-summarize-next-n`
