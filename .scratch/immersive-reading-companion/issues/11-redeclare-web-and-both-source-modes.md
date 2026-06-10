# 11 — Re-declare the Web and Both source modes

Status: needs-triage
Type: AFK

## Parent

`docs/PRD.md` (Grounding toggle / Action engine). Related: `07-ask-grounding-toggle`, `10-expert-agent-for-web-content`.

## Decision so far

The **Web** and **Both** source radios are **disabled in the UI** (only **Book**
works) until these modes are properly specified. This issue holds the spec work.

## Why they were disabled — the current design is too thin to work well

Today (see `src/core/llm.ts`) the only thing we add to the user's question for
Web/Both is a one-line "cite your web sources" sentence, plus attaching the
OpenAI Responses API `web_search` tool. The search itself is driven entirely by
the model's agentic tool use — we never pass an explicit query. Concretely:

1. **Web-only throws away the book context.** The book passage is NOT sent in
   Web mode, so a question like "what are the latest results?" has no anchor —
   "latest results *on what*?" The question must be fully self-contained or the
   search drifts. There's no link between what you're reading and what it searches.

2. **No steering at all.** There's no instruction to actually use the tool, and
   no guidance on query formulation, recency, number/quality of sources, or how
   to reconcile web findings with the book. We rely 100% on the model's default
   tool-use heuristics — it usually searches when a question clearly benefits,
   but it is neither guaranteed nor shaped.

3. **Both + empty box is incoherent.** Empty box = the summarise instruction
   ("summarise the following passage"), but `web_search` is also attached —
   "summarise this passage" and "search the web" pull in different directions
   with nothing reconciling them.

## What to design (refine during triage)

- What Web means relative to Position: does it always carry the book passage as
  context for the query even when the *answer* comes from the web? (Likely yes.)
- Query formulation: do we synthesise a query from passage + question, or keep
  it agentic but instruct it explicitly to search and how?
- Both: how to blend book + web in the answer, and how to cite each.
- Recency / source count / citation format expectations.
- Likely pairs with `10` — Web/Both may route to a specialised "expert" agent
  rather than the general summariser used for Book.

## Acceptance criteria (draft)

- [ ] Spec written for Web and Both (inputs sent, search steering, blending, citations)
- [ ] Prompts/tools updated in `llm.ts` accordingly
- [ ] Web/Both radios re-enabled in the AI panel
- [ ] Empty-box semantics defined for every source

## Notes

Raised 2026-06-08 after the user pushed on "how would the LLM know what to search
if all you add is a citation sentence?" — a fair critique; points 1–3 above are
the verbatim basis.
