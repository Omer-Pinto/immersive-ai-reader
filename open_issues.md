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

- **#6 seek:** ✅ FIXED — browser-verified live on 6160 (clicking +10 twice goes 27→37→47, accumulates correctly; clamps at ends). Root cause: `totalLoaded` summed chunk durations that were 0 until async probes finished, so every press clamped to 0; plus a `timeupdate` race overwrote the committed position.
- **#8 default range:** ✅ FIXED — browser-verified (book opened at resume page 34, record range pre-fills 34/34, updates on navigation).
- **#8 chapter modes + #12 nav:** ✅ FIXED — chapter helper now targets real chapters (Chapter N / Appendix; front-matter + Parts also boundaries, deduped). Browser-verified: page 34 → chapter 25–58, Next-chapter → 59. Record "Entire chapter" = 25–58, "Rest of chapter" = 34–58 (same helper).
