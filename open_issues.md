# Open Issues

Running list of features to add and bugs to fix, captured while actively using the app. Newest items get appended at the bottom.

Status legend: `[ ]` open · `[~]` in progress · `[x]` done

All work lands on branch `bug-fixes-and-new-features` (live on port 6160) and is merged to `main` only after testing.

---

## Round 1

## 1. Active page indicator in the contents list
`[x]` done — merged on 6160

The contents/outline list highlights the entry holding the current page; the highlight follows manual scroll, "go to page", and voice playback advancing into a new page.

## 2. Narration skips titles and sub-titles
`[x]` done — merged on 6160 (titles/sub-titles now narrated, with a pause before the first body line)

Follow-up refinements raised during testing → see **#10** (say "Title" before headings + stronger pause).

## 3. Record narration to an audio file
`[x]` done — merged on 6160 (Record button + page range → downloadable WAV, reusing the live narration pipeline)

Enhancements requested during testing → see **#8** (default to current page; chapter modes).

## 4. Seek controls during playback are hard to use
`[~]` partially done — buttons added but buggy → reopened as **#6**

The −20/−10/−5/+5/+10/+20s buttons were added (existing controls preserved), but they don't behave correctly. See **#6**.

## 5. Multi-page text selection looks and feels bad
`[~]` improved but not resolved → remaining issues tracked as **#7**

The page-flooding is fixed (selection no longer paints whole pages/gutters/footers). Remaining problems → see **#7**.

---

## Round 2 — testing feedback (2026-06-13)

> **Global rule:** anything added to narration must apply equally to recording. There should be **no audible difference** between live in-app narration and a recording of the same pages — they are used interchangeably.

## 6. Relative seek buttons are broken
`[!]` REOPENED — first attempt did not work; still stuck (see #16)

- Clicking a button jumps to an arbitrary position regardless of the number of seconds on the button.
- Pressing the same button several times in a row is ignored from the 2nd press onward — e.g. clicking +10 twice leaves you on the same second.

Expected: each click moves exactly ±N seconds from the current position, every time, clamped to [start, end of loaded audio]. Do not remove existing controls.

## 7. Text selection is still not smooth + wrong page attribution
`[x]` done — merged on 6160 (rAF-throttled repaint + `pp.N–M` multi-page label)

- Selecting text is jerky: the highlight gets "stuck" and then jumps forward as you keep dragging down. It should track the cursor smoothly like a normal document selection.
- When the selection spans multiple pages, the "picked" status still reports "picked X on page Y" using only the **first** page Y. It should reflect the true span (e.g. multiple pages / a page range), not just the first page.

## 8. Recording: smarter page selection
`[!]` REOPENED — first attempt did not work (see #16)

1. The page range suggested for recording should default to the **current page**, not page 1.
2. Add recording scope options beyond an explicit range:
   - **Rest of chapter** — record from the current page to the end of the current chapter.
   - **Entire chapter** — record the whole current chapter.

## 9. Narration should include figure/image caption text
`[x]` done — merged on 6160 (captions now narrated in reading order; refine pause in #15)

Figure/table caption text (e.g. "Figure 2-2. High-level view of a language model and its input prompt.") is currently ignored by narration. It should be read. (Currently the extraction pipeline explicitly excludes captions.) Must also apply to recording (see global rule).

## 10. Say "Title" before each heading + stronger pause
`[x]` done — merged on 6160 ("Title." prefix + 0.6s silence). Pause still too small / want distinct voice → #15

Before reading any title/sub-title, narrate the word "Title" so the listener knows a heading is coming. The current pause after a heading is too small and still sounds like the heading runs into the first sentence — strengthen the separation. Must also apply to recording (see global rule).

## 11. Table of contents should be a collapsible tree
`[x]` done — merged on 6160 (chapters-only default; current path auto-expands; manual disclosure toggles; active highlight intact)

The left-hand contents list is currently shown fully expanded, which makes it unreadable. Render it as a proper **tree**:

- Default view shows **chapters only** (top level collapsed).
- Only the **current** chapter is expanded — and within it, expanded only **up to and including the current sub-chapter**, not every sub-chapter in that chapter.
- Expansion follows the reader's position (same current-page signal as **#1**): as the current page moves into a different chapter/sub-chapter, the tree re-collapses others and opens the path to where you are.
- Entries should still be clickable to navigate, and the active entry stays highlighted (#1).

---

## Round 3 — testing feedback (2026-06-13)

> **Chapter definition** (shared by #12 and #16, as shipped): a "chapter" = a **real chapter** (entries matching `Chapter N` / `Appendix`), plus front-matter and Parts as additional boundaries (deduped when a Part shares a chapter's start page). A chapter spans from its start page to the page before the next boundary (last runs to book end). Implemented once in `src/core/chapters.ts` and used by both features.

## 12. Next / previous chapter buttons
`[x]` done — browser-verified on 6160 (from p34: Next→p59 Chapter 2, Prev→p25 Chapter 1; steps real chapters, not Parts)

Add **Next chapter** and **Previous chapter** buttons next to the existing Next / Previous (page) controls. They jump to the **start** of the next / previous chapter. Example: viewing the middle of chapter 7 → Previous chapter goes to the start of chapter 6, Next chapter to the start of chapter 8.

> Note: first attempt stepped through top-level Parts (p34 → Part II). Fixed so a "chapter" = a real chapter (Chapter N / Appendix), with front-matter and Parts also as boundaries.

## 13. Skins / color schemes
`[x]` done — 13 schemes (Midnight Blue default, Light, Sepia, Solarized L/D, Dracula, Nord, Gruvbox, Monokai, One Dark, Tokyo Night, Catppuccin, GitHub) via a Themes menu; persisted

Add selectable themes — not just light/dark, but multiple full color schemes. The current dark blue is nice but tiring after a while. Offer **at least 10** schemes, preferably well-known ones (e.g. Light, Sepia, Solarized Light/Dark, Dracula, Nord, Gruvbox, Monokai, One Dark, Tokyo Night, Catppuccin, GitHub). Pick via a **single button** that opens a sub-menu of schemes; persist the choice.

## 15. Bigger pause + maybe distinct voice for titles & figures
`[x]` done — 1.1s pause after headings, 1.0s around captions; titles read in a distinct voice (af_bella), captions in another (af_sky); applies to recording too

The pause between a figure caption and the surrounding text is still too small — make it bigger. Same for between a title and the first paragraph line. Consider using a **different narrator voice** for titles and for figure captions, to set them apart (exploratory — not certain). Applies to recording too (global rule).

## 16. Re-fix #6 (seek) and #8 (record defaults + chapter modes)
`[x]` done — all three browser-verified on 6160

- **#6 seek:** ⚠️ NOT actually fixed — still broken during real playback (verified only while paused last time, which hid the bug). Reopened as **#24**.
- **#8 default range:** ✅ FIXED — browser-verified (book opened at resume page 34, record range pre-fills 34/34, updates on navigation).
- **#8 chapter modes + #12 nav:** ✅ FIXED — chapter helper now targets real chapters (Chapter N / Appendix; front-matter + Parts also boundaries, deduped). Browser-verified: page 34 → chapter 25–58, Next-chapter → 59. Record "Entire chapter" = 25–58, "Rest of chapter" = 34–58 (same helper).

---

## Round 4 — `enhance_reader` (2026-06-13)

## 17. Clickable links — in the page text AND the table of contents
`[x]` done on `enhance_reader`/6160 (PDF annotation layer: internal→goToPage, external→new tab; selection intact)

Hyperlinks are currently disabled. Re-enable them: links inside the PDF text (e.g. URLs, cross-references) and links in the table of contents should be clickable and navigate (internal links jump to the page; external links open). The TOC links are especially useful.

## 18. Narrate code blocks — slowly, with symbol expansion
`[x]` done — code now narrated at 0.72× with symbol expansion (= → equals, calls → "of"); applies to recording

Code blocks are currently skipped by narration (they were deliberately excluded). Now they SHOULD be read, and **slowly**. Ideally expand symbols/structure so code is intelligible by ear: `=` → "equals", function calls read with their parameter list, etc. (Exact approach TBD — may need a code-aware text transform before TTS.) Applies to recording too.

## 19. Narration text normalization (numbers, identifiers, plurals)
`[x]` done — 800,000→eight hundred thousand; transformers.pipeline→"transformers dot pipeline"; GPU(s)→GPUs (live-verified)

The TTS reads some normal text in weird ways. Examples:
- `800,000` → "eight hundred, comma, zero zero zero" (should be "eight hundred thousand").
- `transformers.pipeline` → "transformers" [long pause] "pipeline" (the `.` is read as a sentence break).
- `GPU(s)` → "GEE PEE YOU … S" (the `(s)` plural is mishandled).
Likely needs a normalization pass over the text before it reaches the local TTS (numbers, dotted identifiers, parenthetical plurals, etc.).

## 20. Title voice bug — some titles literally say "voice af_bella title"
`[x]` done — tokenizer now splits on every voice boundary; independently verified 0 chunks leak the marker (two-consecutive-heading case)

The distinct-voice feature works for figure captions and SOME titles, but other titles literally speak the marker — "voice af_bella title" — instead of switching voice. So the voice-tag wasn't reliably parsed/stripped for all heading chunks (it leaks into synthesis as literal text). #15 was declared done without verifying the audio for every title. Fix so EVERY heading uses the alternate voice and never speaks the tag.

## 21. PDF page stays white under dark themes
`[x]` done — per-theme `--pdf-filter` (dark themes invert the canvas); pure CSS

When a dark theme is selected, the rendered PDF page itself stays white. Make the page respect the theme where sensible (e.g. a per-theme canvas filter / dimming for dark schemes). May not be perfectly possible (inverting images looks odd) — investigate and do what looks good; keep it optional/sane.

## 22. Themes — more interesting schemes, fewer plain ones
`[x]` done — 11 curated schemes (Midnight Blue unchanged + default); dropped 3 plain, added High Contrast

Too many plain-dark and plain-white themes. **Keep Midnight Blue exactly as is — it stays the default, do not alter or remove it.** Replace/augment the plainer ones with more interesting, distinctive schemes.

## 23. Show the open book's name
`[x]` done — book title shown in the reader header (truncates gracefully)

The name of the currently-open book should appear somewhere in the reader UI, displayed nicely, so it's clear what book is open.

## 24. Seek buttons STILL broken (3rd attempt)
`[x]` done — browser-verified DURING playback (presses accumulate, no longer stuck). Root cause: totalLoaded clamp fired against unprobed chunks. Note: seeking far into not-yet-buffered audio lands at the buffered boundary.

The relative-seek buttons still don't work in real use: same stuck behavior. Previous fixes verified only while paused; the bug occurs **during playback** (and likely when a seek crosses a chunk boundary). Must be diagnosed against real playback and verified by clicking the actual button **while audio is playing**, including a seek that crosses chunks.

## 25. Fuzzy search (exploratory)
`[x]` done — Fuse.js fallback when exact search finds nothing (count shows `~fuzzy`)

Consider adding fuzzy matching to search (there are libraries for this, e.g. Fuse.js). Evaluate whether it improves the full-book search UX; implement if it makes sense.

---

## Round 5 — testing feedback on `enhance_reader` (2026-06-13)

## 26. Seek buttons STILL broken (4th/5th attempt)
`[~]` REVERTED to simple baseline — proper fix deferred to #32.

Five incremental attempts to make seeking reliable across the streamed per-chunk audio all failed in real use (repeats / stops during playback). Per decision: kept the +/- buttons wired to a basic best-effort relativeSeek, deleted all the cross-chunk spaghetti, and deferred the real fix to the Web Audio rewrite (#32). The buttons work for simple cases; precise cross-chunk seeking awaits #32.

Real symptoms during playback:
- Skipping +10s makes the narration **repeat the text starting just after the first skip** (it loops back).
- Skipping +20s in the middle of the range **stops ~12s later** instead of playing continuously.
The bug is in the actual chunked-audio playback after a seek (continuity / chunk-advance), NOT the displayed position. Must verify by monitoring real audio over time after a seek — does it play continuously forward from the target without repeating or stopping?

## 27. Fuzzy search doesn't work — constant results
`[~]` REVERTED / REMOVED — fuzzy search removed entirely; search is back to exact-only (fuse.js dependency dropped). Can revisit later if wanted.

Fuzzy search returns the same constant results regardless of the query. Either fix it properly (and document how to use it with examples) or remove it entirely.

## 28. Let the user control the PDF page background (decouple from theme)
`[x]` done — header control: Page background White / Dark / Sepia, independent of theme, persisted.

The per-theme PDF filter only ever makes the page black or white (not theme-colored), and tying it to the theme is confusing. Instead, give the user an explicit control for the **PDF page background (e.g. White / Dark / Sepia)**, independent of the UI theme. Persist it.

## 29. Theme quality — faithful palettes + readability (UX expert)
`[x]` done — canonical palettes (Dracula/Nord/Solarized/Gruvbox/Tokyo Night/Catppuccin/…); Play button + controls now WCAG-AA in all 11 themes. Midnight Blue unchanged + default.

Non-default themes are mixed: they don't faithfully match the famous schemes they claim, and about half produce **unreadable text — especially the narration Play button**. Bring in UI/UX expertise: make each non-default theme a faithful, readable palette with proper contrast on ALL controls (play/stop/seek/record buttons, inputs, panels). **Keep Midnight Blue exactly as-is and as the default.**

## 30. Keep the app name AND show the book title; fix header spacing
`[x]` done — header shows app name + book title (truncates); spacing tightened.

Adding the book title removed the "Immersive AI Reading Companion" app name — that's the main app name and should stay. Show BOTH the app name and the current book title, laid out nicely. Also there's too much empty space between the Themes button and the search box — fix the header spacing.

## 31. Code narration — own experimental effort (PARKED, isolated)
`[~]` parked — must live on its OWN branch (e.g. `experiment-code-narration`), NOT mixed into `enhance_reader`/round work

Current state: kokoro TTS reads the real code text verbatim with symbol expansion at 0.72× speed (no comprehension — kokoro is pure TTS, not an LLM).

Decisions from review:
- **Promising direction (experimental):** a small **local code-capable LLM** that *explains a code block in English* instead of spelling out syntax. Note: this breaks the project's hard "narrate the author's real text, no paraphrasing" rule — so it must be **code-only and opt-in**, and it needs a real model in the loop (not kokoro). Keep it fully isolated from real fixes.
- Verbatim tweaks (only if we stay verbatim): expand more symbols (`==`, `->`, `=>`, `:`, `[]`, `_`); keep reading calls intelligibly (`f(a, b=1)`→"f of a, b equals 1"); **do NOT add structure/indentation pauses**; **speed UP** — 0.72× is already annoyingly slow.

Do not start until explicitly requested; when started, branch off master, separate from `enhance_reader`.

## 32. Reliable narration seek via a Web Audio timeline (standalone, deferred)
`[~]` parked — own branch, own effort (like #31), NOT mixed into round work

The relative-seek buttons keep breaking because a page is played as MANY separate per-chunk `<audio>` files stitched together in JS; seeking across them is race-prone (5 failed attempts). Playing a page as one file is a no-go (it would force a ~2-minute wait before narration starts — the chunking exists precisely for fast start).

The correct fix: keep the fast chunk-by-chunk start, but drive playback through the **Web Audio API** — decode each chunk into an AudioBuffer placed on ONE continuous timeline owned by us. Seeking = jump our own playhead clock to T and reschedule from the right buffer → exact, no file-stitching races. `decodeAudioData` handles the TTS's WAV directly, so NO backend change is needed. (MediaSource is out: browsers don't accept raw WAV via MSE.)

Scope: a real rewrite of the narration playback engine in `narration-panel.ts` (decode/schedule buffers, gapless chunk advance, pause/resume, speed, page-advance). Keep the existing +/- buttons; they become trivial native seeks. Verify by watching real audio play continuously through several seeks (incl. right after start before buffering). Do NOT start until explicitly requested; branch off master, isolated.

---

## Round 6 — UI/UX overhaul (2026-06-14)

> **Hard constraint for this whole round:** do NOT lose ANY existing control or piece of information — including the "missing OpenAI API key" message. This is a **reorganization / restyle**, not a feature removal. Reorder and restyle only.
>
> Note: most of these touch the reader header / control bar / `src/index.html` and overlap heavily, so they are NOT all cleanly parallelizable — group/sequence the header+control-bar ones, keep the panel/AI refactors (`toc-panel.ts`, `summary-panel.ts`) separate.

## 33. Contents as a left slide-in side panel
`[ ]` feature / UX

The table of contents should be a **left side panel that is closed by default** and opened by clicking an icon (e.g. a list/contents icon). It slides in from the left; click again / a close affordance hides it. Keep the existing TOC tree behavior (#11) and active-page highlight (#1) inside it. Files: `src/render/toc-panel.ts`, `src/index.html`, `src/main.ts`.

## 34. AI Companion as a right slide-in side panel
`[ ]` feature / UX

Same treatment for the AI Companion ("ask/summarize") panel: a **right side panel, closed by default**, opened via an icon. Files: `src/render/summary-panel.ts`, `src/index.html`, `src/main.ts`.

## 35. AI Companion panel — UI/UX refactor
`[ ]` bug / UX

The AI Companion panel itself looks like a mess — everything is written in one block with no rows, grouping, or color. Refactor it into a clean, well-structured UI (clear rows/sections, sensible spacing and color/hierarchy). **Keep every part**, including the missing-API-key message (it's important) — just present it properly. Files: `src/render/summary-panel.ts`.

## 36. Browser-style search (Ctrl+F to open, ESC to close)
`[ ]` feature / UX

The search box + up/down (prev/next match) buttons should NOT be always visible. They appear only when **Ctrl/Cmd+F** is pressed and disappear on **ESC**. Model it on a browser's in-page find bar: a small popup with a text input (empty, or prefilled from the current mouse selection), a match counter (`0/0`, `1/2`, …), up/down arrows to step matches, and an **×** to close. Keep all existing search functionality. Files: `src/render/search-bar.ts`, `src/index.html`, `src/main.ts`.

## 37. Theme + page-color in one icon menu; color swatches; better library picker
`[ ]` feature / UX

Collapse the Themes control and the PDF page-background control (#28) into a **single button with an icon** (sun/appearance icon) that pops up the options. The page-background choices (**White / Dark / Sepia**) should be **square color swatch buttons, not text** — the current text buttons look bad. The theme picker in the **Library** view should likewise be shown better than plain text. Files: `src/render/theme.ts`, `src/index.html`, `src/render/library.ts`.

## 38. Consolidate the control bar to ~2 rows
`[ ]` UX

The narration/reader controls currently span ~3 rows. With the panels (#33/#34), search (#36), and appearance (#37) moved out, consolidate to about **1 control row + 1 audio row**. **Do not remove any control** — only reorder/regroup. Files: `src/index.html`, `src/render/narration-panel.ts`.

## 39. Record as a red round record button (icon, not text)
`[ ]` UX

Replace the text "⏺ Record" with the familiar **round red record button** (no text), with **"Record"** as a tooltip (`title`/`aria-label`). Keep the record range/scope controls reachable. Files: `src/render/narration-panel.ts`, `src/index.html`.
