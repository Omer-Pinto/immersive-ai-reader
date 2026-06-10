# PDF-first, hybrid render + positioned text layer

The corpus is PDF-only (technical books and articles). We render the real PDF page for fidelity — paging, paragraphs, code, and figures exactly as the author laid them out — and separately extract a **positioned text layer** (text with bounding-box coordinates) so the read-along highlight and skim/summarize features have clean, position-mapped text to work with.

We rejected EPUB-first. EPUB would give word-level highlight sync and clean text extraction for free, but it mangles the exact diagrams, code, and equations that make a *technical* book worth reading — betraying the core genre. The trade-off we accept: word-by-word "karaoke" sync is hard on PDF, so v1 highlights at the **line/sentence** level, not word level. Word-level sync is a later refinement.
