# Open Issues

Running list of features to add and bugs to fix, captured while actively using the app. Newest items get appended at the bottom.

Status legend: `[ ]` open · `[~]` in progress · `[x]` done

> ## ✅ RECORDING (#40–#44) — DONE on `fix_recording`/6160, awaiting merge approval
> Rounds 1–6 are **done and merged to `master`** (live on 6060). Round 7 (the **recording system**) is now **rebuilt and browser-verified on `fix_recording` / port 6160**, pending the user's explicit approval to merge → `master`:
> - **#40** ✅ job-based, **streamed to a file on disk** (no RAM blowup), **MP3** output (~10× smaller; 3 pages ≈ 2.8 MB vs the old ~½ GB WAV), reuses the per-chunk synthesis cache.
> - **#41** ✅ download fixed — server serves a normal file via `FileResponse`; the browser downloads via a plain anchor href (**no in-memory Blob, no `createObjectURL`/`revoke`**). Verified the file actually lands.
> - **#42** ✅ live progress — `Recording page X/Y (Z%)…` polled from a server progress endpoint.
> - **#43** ✅ server-side file save + **stop & keep partial** — stop finishes the in-flight page, finalizes a valid MP3 of everything done so far (verified: 5-page job stopped at page 2 → playable 2-page file).
> - **#44** ✅ Record + all its controls lock while a job runs; re-enable on done/stop/error.
>
> All five verified end-to-end in a real browser (live progress climbing, controls locking, stop-keep-partial, native download of a valid MP3) — not just green tests.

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

> **Status (2026-06-14):** all of #33–#39 are implemented and **browser-verified on `advance_ui_refactor` / port 6160**, then refined per testing feedback. Pending the user's explicit approval to merge the integration branch → `master`. (Header treatment is being reworked separately — see #45.)

## 33. Contents as a left slide-in side panel
`[x]` done — left slide-in via a `≡` icon (far-left), close `×`; tree + active-page highlight kept; first-open highlight bug fixed.

The table of contents should be a **left side panel that is closed by default** and opened by clicking an icon (e.g. a list/contents icon). It slides in from the left; click again / a close affordance hides it. Keep the existing TOC tree behavior (#11) and active-page highlight (#1) inside it. Files: `src/render/toc-panel.ts`, `src/index.html`, `src/main.ts`.

## 34. AI Companion as a right slide-in side panel
`[x]` done — right slide-in via a `✨` icon, close `×`.

Same treatment for the AI Companion ("ask/summarize") panel: a **right side panel, closed by default**, opened via an icon. Files: `src/render/summary-panel.ts`, `src/index.html`, `src/main.ts`.

## 35. AI Companion panel — UI/UX refactor
`[x]` done — grouped WINDOW / SOURCE / MODEL sections, prominent Run; missing-API-key message kept.

The AI Companion panel itself looks like a mess — everything is written in one block with no rows, grouping, or color. Refactor it into a clean, well-structured UI (clear rows/sections, sensible spacing and color/hierarchy). **Keep every part**, including the missing-API-key message (it's important) — just present it properly. Files: `src/render/summary-panel.ts`.

## 36. Browser-style search (Ctrl+F to open, ESC to close)
`[x]` done — Ctrl/Cmd+F opens its own right-aligned find row (prefilled from selection), ESC closes from anywhere; count + up/down + ×.

The search box + up/down (prev/next match) buttons should NOT be always visible. They appear only when **Ctrl/Cmd+F** is pressed and disappear on **ESC**. Model it on a browser's in-page find bar: a small popup with a text input (empty, or prefilled from the current mouse selection), a match counter (`0/0`, `1/2`, …), up/down arrows to step matches, and an **×** to close. Keep all existing search functionality. Files: `src/render/search-bar.ts`, `src/index.html`, `src/main.ts`.

## 37. Theme + page-color in one icon menu; color swatches; better library picker
`[x]` done — single `☀` Appearance menu with page-bg swatches + theme list; Library uses the same icon (themes-only).

Collapse the Themes control and the PDF page-background control (#28) into a **single button with an icon** (sun/appearance icon) that pops up the options. The page-background choices (**White / Dark / Sepia**) should be **square color swatch buttons, not text** — the current text buttons look bad. The theme picker in the **Library** view should likewise be shown better than plain text. Files: `src/render/theme.ts`, `src/index.html`, `src/render/library.ts`.

## 38. Consolidate the control bar to ~2 rows
`[x]` done — now a single control row: nav + Play; the listen controls appear inline only while playing; Record opens a one-line popover. (Play position nudge = #45.)

The narration/reader controls currently span ~3 rows. With the panels (#33/#34), search (#36), and appearance (#37) moved out, consolidate to about **1 control row + 1 audio row**. **Do not remove any control** — only reorder/regroup. Files: `src/index.html`, `src/render/narration-panel.ts`.

## 39. Record as a red round record button (icon, not text)
`[x]` done — evolved per feedback into a red **"Record"** text button that opens a one-line popover (scope + range + the single round red record dot inside).

Replace the text "⏺ Record" with the familiar **round red record button** (no text), with **"Record"** as a tooltip (`title`/`aria-label`). Keep the record range/scope controls reachable. Files: `src/render/narration-panel.ts`, `src/index.html`.

---

## Round 7 — recording performance (2026-06-14)

## 40. Recording is far too slow and resource-heavy (NEXT to tackle)
`[x]` done on `fix_recording`/6160 — streamed-to-file background job, MP3 output (~10× smaller), reuses the per-chunk synthesis cache. Pending merge approval.

Recording a chapter is painfully slow and hammers the machine. Real case: AI Engineering, chapter 2 = pages 72–135 (**64 pages**) took **~16 min** of synthesis pinned at **~640% CPU (≈6 cores)** and produced a **~½ GB** WAV that then took a long time to download in the browser. There is also **no progress indicator** — the user can't tell how far along they are.

**Root causes (from `backend/app/main.py` `GET /books/{id}/narration/record`):**
- Synthesizes **every page fresh and sequentially** via `_tts.synthesize(...)` — it does **not reuse** the per-chunk synthesis cache that live playback already builds in `~/.immersive_reader/audio_cache`.
- Holds the **entire** range's audio in RAM (`sample_arrays` → one big `np.concatenate`) and returns it as a single **uncompressed WAV** in one buffered `Response` (hence the huge file + slow browser download).
- The request is **synchronous and opaque**: no per-page logging, no progress endpoint, returns only when fully done; if the browser tab closes / the Mac sleeps mid-download, the result is lost.

**Recommendations (roughly in priority order):**
1. **Reuse the synthesis cache** that playback populates, instead of re-synthesizing each page from scratch — likely the single biggest win for pages already listened to.
2. **Stream/write to a file server-side** (write each page as it's synthesized) instead of buffering the whole thing in RAM and shipping one giant blob — removes the memory blowup and the browser-choking download.
3. **Expose progress** — a job/progress readout (pages done / total, ETA) so the user isn't guessing; pairs naturally with (2) as a background job that's downloadable when ready.
4. **Compress the output** (Opus/MP3 ≈ 10× smaller than WAV) so the download is seconds, not minutes.
5. Optionally **parallelize** page synthesis across cores (carefully — it already saturates the CPU; the goal is throughput per page, not just more concurrency).

> Context: the old 50-page record cap was just removed (per user request) — which is what surfaced this at 64 pages. The cap was a band-aid for exactly this slowness; the real fix is the above.

## 41. Recording download stalls / never saves for larger ranges
`[x]` done on `fix_recording`/6160 — server serves the file via `FileResponse`; browser downloads via a plain anchor href (no in-memory Blob, no immediate `revokeObjectURL`). Verified the file actually downloads. Pending merge approval.

The recorded WAV **fails to download** for non-trivial page ranges, even though the server finished. Observed: a 9-page job (book 10, pages 58–66) and a 64-page job (book 11, pages 72–135) — in both the backend returned `200 OK` and went idle, but the browser download **stuck and then disappeared** (no file in `~/Downloads`, no `.crdownload`). A small **5-page** recording downloaded fine.

Not a code regression in the record path: `src/core/api.ts` (`recordNarration`) and the record button's download handler in `narration-panel.ts` are **unchanged** from the working version; the only backend change was removing the 50-page cap. So this is a pre-existing fragility that bigger ranges expose.

Likely cause (tie-in with #40): the whole WAV is delivered as one **giant in-memory Blob** and saved via `URL.createObjectURL` + an anchor `click()`, with `URL.revokeObjectURL` called **immediately** after `click()`. For medium/large blobs this can stall or get dropped — possibly compounded by tab memory pressure after an earlier ~½ GB download attempt in the same tab.

Things to investigate / fix:
- Don't revoke the object URL synchronously right after `click()` (revoke on a delay / after the download starts), and/or use a streamed/file-backed download instead of an in-memory Blob.
- Better: fold into #40 — **stream the audio to a file server-side** and hand the browser a normal file download (or a link), so there's never a giant client-side Blob to choke on. **Compressing** the output (Opus/MP3) also shrinks it ~10×, making the download trivially reliable.
- Add a visible success/fail state so a dropped download doesn't silently vanish.

## 42. Live recording progress (show % to the user)
`[x]` done on `fix_recording`/6160 — UI polls a server progress endpoint and shows `Recording page X/Y (Z%)…` live. Pending merge approval.

Recording takes ages and gives no feedback. While a recording runs, show the user a **live progress percentage** (e.g. pages done / total, or % complete, ideally with an ETA) so they know what's already been captured and how long is left. Requires the backend to report progress (see #40 rec. #3 — a job/progress readout) and the UI to display it. Files: backend record endpoint, `src/render/narration-panel.ts`.

## 43. Server-side file save + accumulating (stoppable, keep partial) recording
`[x]` done on `fix_recording`/6160 — each page is written to the output file as it's synthesized; Stop finishes the in-flight page and finalizes a valid MP3 of everything done so far (verified: 5-page job stopped at page 2 → playable 2-page file). Pending merge approval.

Save the recording **server-side to a file** instead of pushing a giant Blob to the browser (the cause of #41). Preferably **accumulate the WAV as it goes** so the user can **stop a recording mid-way and still keep everything recorded up to the stop point** (write/append each page's audio to the output file as it's synthesized, rather than buffering the whole thing in RAM and only writing at the end). Pairs with #40 (stream-to-file) and #42 (progress). Files: backend record endpoint; UI gets a "stop & keep" affordance.

## 44. Lock the Record button while recording
`[x]` done on `fix_recording`/6160 — Record trigger/submit + scope/range inputs all lock while a job runs; re-enable on done/stop/error (browser-verified). Pending merge approval.

While a recording is in progress, **disable/lock the Record control** so it can't be triggered again — prevents double-record / overlapping requests (which double CPU and confuse the download). Re-enable when the recording finishes or is stopped. Files: `src/render/narration-panel.ts`.

## 45. Header: integrate the app icon + a nicer "book opened" treatment
`[x]` done — verified on 6160 (`advance_ui_refactor`).

Real app icon (`public/icon.png`, swapped to icon2) + wordmark **"IMMERSIVE AI READER"** are **larger and centered** in the header. The open book shows on the **left** as a bigger accent-colored label **"Currently opened book:"** + the **full** book title (no mid-word truncation). ≡/📚 stay far left, ☀/✨ far right. Play button nudged right with a divider so it's clear of "Go to page". Files: `src/index.html`, `src/main.ts`, `src/render/narration-panel.ts`, `public/icon.png`.

## 46. Contents and AI Companion side panels should be symmetric
`[x]` done — verified on 6160.

The left Contents slide-in panel was narrower (260px) than the right AI Companion panel (320px). Both are now **320px** (symmetric). Files: `src/render/toc-panel.ts`.

## 47. Show the app name + icon on the Library page too
`[ ]` UX

The **Library** screen (the first thing the user sees) doesn't show the app branding — only a "📚 Library" heading. Add the app **icon** (`public/icon.png`) and the app **name** ("Immersive AI Reader") to the Library page so the branding is consistent with the reader header (#45). It's weird that the brand only appears once a book is open. Files: `src/render/library.ts` (and reuse the icon asset).

## 48. Flash of the previous book when switching books
`[x]` done — merged to `master` (live on 6060).

When opening a different book, the reader briefly showed the PREVIOUS book's pages while the new PDF loaded. Cause: `openBook()` revealed the reader and fetched the whole PDF before clearing. Fix: a `beginLoading()` step in `renderer.ts` clears the page area and shows a brief "Loading…" the instant a book is picked, BEFORE the fetch — so the old book never shows. (The short "Loading…" the user now sees is correct/expected, not stale content.) Files: `src/main.ts`, `src/render/renderer.ts`.

---

## Round 8 — recording polish + chapter-nav bugs + disk hygiene (2026-06-15)

> Round 7 (recording rewrite #40–#44) was merged to `master` and is live on 6060. The following surfaced while testing it.

## 50. Status line shows a cut-off sentence
`[x]` done — merged to `master` (live on 6060). Status CSS no longer clips (wraps; no ellipsis/nowrap/max-width).

The narration status line truncates mid-sentence — e.g. `Downloaded recording for pages 95–100.` is shown clipped. **Rule: never show a cut-off sentence anywhere, EXCEPT inside the AI Companion panel showing a page summary** (where long, clipped text is expected). Status/toast messages must show in full (wrap, or be short enough to fit). Files: `src/render/narration-panel.ts` (status styling), wherever the status element is clipped via CSS overflow/ellipsis.

## 51. Chapter navigation + record scope range bugs
`[x]` done — merged to `master`. Chapter scopes set BOTH bounds (Entire = start–end, Rest = current–end); Next/Prev-chapter re-derives both (browser-verified 59–94 → 95–130).

Two related bugs in the record range controls:
1. **Next/Previous chapter only updates the lower (from) page** of the record range, not where you actually land — moving between chapters moves "only the first page in the range".
2. Selecting **"Entire chapter"** or **"Rest of chapter"** scope **does not update the upper (to) page** — only the lower bound changes, so the range is wrong. Both bounds must update to the chapter span. Files: `src/render/narration-panel.ts` (`resolveRecordRange`, chapter-span handling), `src/core/chapters.ts`.

## 52. Mutually exclusive Play and Record
`[x]` done — merged to `master`. Play disabled while recording (locks on click, holds throughout, re-enables on finish/stop/error); Record disabled while narration plays. Browser-verified both directions.

Play and Record must not run at once. While **recording**, the **Play** control must be disabled; while **playing**, the **Record** control must be disabled. Re-enable each when the other finishes/stops. (Complements #44, which already locks Record against double-record.) Files: `src/render/narration-panel.ts`.

## 53. Success message: short + green
`[x]` done — merged to `master`. Short green "✓ Saved pages X–Y" that persists (no longer wiped by control refresh).

The download-complete message (e.g. `Downloaded recording for pages 59–94.`) should be a **short, green success message** so it reads clearly as "all OK". Files: `src/render/narration-panel.ts` (status styling / success state).

## 54. Background eviction for recordings + audio cache (disk hygiene)
`[x]` done — merged to `master`. On each record, a daemon thread caps `audio_cache` ≤1 GB and `recordings` ≤100 MB (oldest-first, skips the active job's file). Caps overridable via `AUDIO_CACHE_MAX_BYTES`/`RECORDINGS_MAX_BYTES`. (Note: the immediate-delete-after-download idea was not done; the size cap covers it.)

Neither `~/.immersive_reader/recordings/` nor `~/.immersive_reader/audio_cache/` is ever cleaned — the cache is already ~1.6 GB (2143 chunk files) and recordings accumulate (~53 MB). On **each new recording**, run a **background eviction**:
- **audio_cache**: delete oldest chunk files until the dir is ≤ **1 GB**.
- **recordings**: delete oldest finished (non-active) recordings until the dir is ≤ **100 MB**. Never delete the currently-active job's file.
- Consider **deleting the server-side recording immediately once the browser finishes downloading it** — the file is already in `~/Downloads`, so the backend copy is redundant. (Needs a "download done" signal, or just rely on the eviction cap.)
Files: `backend/app/recording.py` (or a small `backend/app/eviction.py`), `backend/app/tts.py` (cache dir is owned there).

## 55. "Other" blocks (model output / REPL dumps / tensors) are narrated horribly — needs drill-down
`[ ]` bug / needs-drill-down — **CRITICAL**

There's a class of page content that is **none of** {body text, title, code, image/caption}: program OUTPUT / REPL transcripts / generated-text dumps — typically shown on a **grey background** in the PDF. These currently fall through to plain-prose narration and sound terrible: weird sound + weird pace, and it **infects the cadence of the surrounding text** (the odd voice/speed/state appears to bleed into later parts). It also reads **long numeric dumps digit-by-digit**, which is wasteful and pointless.

Repro: Hands-On Large Language Models (Jay Alammar), **pages 62–63 and more** — listen to how the grey-background output is read.

Example of the kind of block that must NOT be read verbatim (a tensor dump — ~200 numbers):
```
tensor([[ 1, 14350, 385, 4876, 27746, 5281, 304, 19235, 363, 278,
25305, 293, 16423, 292, 286, 728, 481, 29889, 12027, 7420,
920, 372, 9559, 29889, 32001, 3323, 622, 29901, 1619, 317,
3742, 406, 6225, 11763, 363, 278, 19906, 292, 341, 728,
481, 13, 13, 29928, 799]], device='cuda:0')
```

Needs its own investigation (drill-down), open questions:
- **Detect** these "output" blocks during extraction (grey-background fill in the PDF? monospaced + non-prose? bracket/number density heuristic?).
- **Decide handling**: skip entirely, OR read a short placeholder (e.g. "Model output."), OR read only the first line / a truncated form. Long numeric/token sequences should be collapsed, never spelled out.
- **Fix the bleed**: ensure whatever voice/speed/state these blocks use cannot leak into the cadence of following body text.
Files: `backend/app/extraction.py` (block classification), `backend/app/tts.py` (handling/voice/speed). Must apply equally to live narration AND recording (global rule from Round 2).
