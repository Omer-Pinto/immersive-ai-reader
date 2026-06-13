# Open Issues

Running list of features to add and bugs to fix, captured while actively using the app. Newest items get appended at the bottom.

Status legend: `[ ]` open · `[~]` in progress · `[x]` done

---

## 1. Active page indicator in the contents list
`[ ]` feature

The contents/outline list should highlight the entry that holds the **current page** with a distinct background. The highlight must move whenever the current page changes:

- Manual navigation — scrolling, "go to page".
- Voice playback advancing forward into a different page.

The active entry should stay in sync with wherever the reader currently is.

## 2. Narration skips titles and sub-titles
`[ ]` bug

The narration does not read the title and sub-titles — only body text. This should be fixed so titles/sub-titles are read.

Additionally, once a title is read:

- There must be a **pause between the title and the first paragraph line**.
- Today, when a title is read it sometimes blends into the body — sounding like the first 4–5 words of the first sentence rather than a standalone heading.

## 3. Record narration to an audio file
`[ ]` feature

Add a **Record** function on the right panel. It lets the user pick a range of pages to record narration for, and produces an audio file with those pages narrated exactly as they would sound during dynamic playback.

Purpose: listen on the go — driving, running, etc. — when the laptop isn't nearby.

## 4. Seek controls during playback are hard to use
`[ ]` feature / UX

Using the scrollbar during playback is inconvenient — it jumps in irregular intervals and is extremely hard to control. Add relative seek buttons:

- **−20, −10, −5, +5, +10, +20 seconds.**

Behavior:

- Clamp at boundaries. E.g. at the 10th second, **−20** goes to the start (0s).
- If only 46 seconds are loaded and you click **+10** at the 40th second, it moves to the end (+6s, the end of what's loaded).

**Do not remove any existing controls** — these are additive.

## 5. Multi-page text selection looks and feels bad
`[ ]` bug / UX

Selecting text across multiple pages renders poorly: it shades large regions of multiple pages with selection color for no reason (see screenshot). The actual text picked for the "selected text" feature may be correct, but the visual selection paints whole pages / gutters / footer lines (e.g. page number "28", "Chapter 1: An Introduction to Large Language Models") and empty page margins.

The selection highlight should tightly follow only the selected text, not flood entire page areas across the page boundary.
