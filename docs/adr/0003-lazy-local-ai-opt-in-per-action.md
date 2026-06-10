# Lazy-local AI, opt-in per action

No LLM/voice call happens unless the reader actively requests an AI action (narrate, skim, summarize a paragraph/page/chapter, explain an image, ask). With no request, the app is a plain PDF reader and spends zero tokens — no ambient processing, no upfront digestion.

On open, the only work done is **non-LLM structure parsing**: read the PDF's embedded outline and page tree to build a navigable chapter/page map. No chapter glosses, no summaries, no embeddings upfront. Everything semantic is lazy and position-local, generated only on request.

When an AI action *is* requested, the model processes only the window local to the reader's **position** (e.g. "the next 10 pages"), with full attention on that window plus a lightweight running memory of what's been read. We rejected whole-book-upfront digestion because it is precisely what degrades incumbents' quality on long (700-page) books — the model never sees more than a smeared thin slice — and because it bills for pages the reader may skip.

Navigation structure (TOC, chapter boundaries, page map) is built **without an LLM** by parsing the PDF's embedded outline and page tree. If a PDF lacks an embedded TOC, we do not fabricate one on import; boundaries are worked out lazily the moment the reader asks to skim or skip.

Consequence accepted for v1: questions needing the *whole* book at once ("compare chapter 2 and chapter 19") are weak, since there is no global index. The core loop is local, so this is acceptable; a retrieval index can be added later if cross-book questions prove to matter.
