# 10 — Fine-tune an expert agent for web-grounded answers

Status: needs-triage
Type: AFK

## Parent

`docs/PRD.md` (Action engine / LLM adapter; relates to the Source grounding toggle, issue 07)

## Context

The AI panel now has one box (empty = summarise the current window, text = ask)
and a **Source** control: Book / Web / Both (see `src/core/llm.ts`).

- **Book** summarisation/answering is *extractive-ish*: the model is handed the
  exact passage and asked to compress or answer from it. A capable **general**
  model does this well — it's not creating new knowledge, just restating.
- **Web** (and **Both**) is different: the model goes out via `web_search`,
  reads sources, and **synthesises new content** the book doesn't contain.
  That is a content-creation task where quality, sourcing discipline, and
  faithfulness matter much more — a job better suited to a tuned **expert**
  rather than a general assistant.

## What to explore

- Whether to route Web / Both requests to a dedicated, fine-tuned (or
  system-prompt-specialised) "research/expert" agent, while Book stays on a
  general model.
- What "expert" means here: prompt specialisation vs. fine-tune vs. a tool/RAG
  pipeline with stricter citation requirements.
- The Web grounding spec is still open (see CONTEXT.md "Grounding toggle"):
  define what Web/Both should actually do (search depth, citation format,
  how book + web are blended in Both) before committing to a model strategy.

## Acceptance criteria (draft — refine during triage)

- [ ] Decision recorded (likely an ADR) on Book=general vs Web/Both=expert routing
- [ ] Web/Both grounding behaviour specified (search, citation, blending)
- [ ] Per-source model/agent selection wired through the Action engine
- [ ] Faithfulness/citation quality bar defined and checked

## Notes

Raised by the user on 2026-06-08 while unifying the Ask/Summarise UI: "summary
can be done by a general agent, but when we ask stuff from the web an agent
creating new content should be an expert."
