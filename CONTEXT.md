# Immersive AI Reading Companion

A companion for *progressively* reading long technical books — it accompanies the reader through the book in flow, helping maintain momentum so serious books actually get finished, rather than digesting a whole book in one shot.

## Language

**Companion**:
The product's core stance — an AI that reads *alongside* the user, moving through a book progressively at the reader's current position, helping sustain momentum. It accompanies; it does not pre-digest the whole book.
_Avoid_: summarizer, assistant, tutor

**Micro-abandonment**:
The failure mode the product exists to prevent — a reader stalls on a small stretch of pages they lack the time/energy/will for *today*, stops, and never resumes. The companion's job is to get the reader across that gap in the moment.
_Avoid_: churn, drop-off

**Devour**:
Reading a long book end-to-end progressively over many sessions (the target behaviour), as opposed to one-shot digestion of the whole book into a summary/podcast/deck.
_Avoid_: consume, process

**Reader**:
The app itself as a rendering surface — it displays the actual book content (text, code, figures) and owns the reader's current **position**. The AI is woven into this surface, not floated beside an external reader.
_Avoid_: viewer, sidecar

**Position**:
The reader's current location in the book, owned by the Reader. All in-flow actions (narrate, summarize, skim, skip) operate relative to it — e.g. "summarize the next 10 pages from here."

**Narration**:
On-demand audio reading of the text from the reader's current position, with a speed dial. v1 plays streamed TTS with coarse (page/paragraph) highlighting. The synchronized per-word "yellow marker" is deferred (see ADR-0005).
_Avoid_: TTS, audiobook

**Grounding toggle**:
A control on the **Ask** action that selects where the answer comes from: *from the book* (answer only from the document's content near the reader's position) vs *from outside* (the model's general knowledge — used when the book is old or the reader wants a broader view).
_Avoid_: source mode, RAG switch

**Document**:
A single PDF the reader is working through — either a long technical **book** or a shorter **article**. Both are first-class; the corpus is PDF-only.
_Avoid_: file, upload, PDF (when referring to the thing being read)
