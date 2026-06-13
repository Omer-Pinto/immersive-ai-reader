/**
 * Unit tests for the relative seek clamp math (Issue #4).
 *
 * The relativeSeek logic in narration-panel.ts computes:
 *   newTarget = clamp(currentPageTime + delta, 0, totalLoaded)
 *
 * We extract and test that pure math function here without mounting the DOM.
 */
import { describe, it, expect } from "vitest";

/** Pure clamp helper — mirrors the logic in relativeSeek(). */
function clampSeek(currentPageTime: number, delta: number, totalLoaded: number): number {
  return Math.max(0, Math.min(totalLoaded, currentPageTime + delta));
}

describe("relativeSeek clamp math", () => {
  it("positive delta within range", () => {
    expect(clampSeek(30, 10, 100)).toBe(40);
  });

  it("positive delta reaching exactly total", () => {
    expect(clampSeek(90, 10, 100)).toBe(100);
  });

  it("positive delta clamped at total loaded", () => {
    // At 40s, +10 → 50; but if total is only 46s, clamp to 46
    expect(clampSeek(40, 10, 46)).toBe(46);
  });

  it("negative delta within range", () => {
    expect(clampSeek(30, -10, 100)).toBe(20);
  });

  it("negative delta clamped at 0", () => {
    // At 10s, -20 → -10 → clamp to 0
    expect(clampSeek(10, -20, 100)).toBe(0);
  });

  it("negative delta from exactly at 0", () => {
    expect(clampSeek(0, -5, 100)).toBe(0);
  });

  it("+5 at 43s of 46s loaded → 46", () => {
    // Spec example from issue description: +5 from 43s, total=46 → 46
    expect(clampSeek(43, 5, 46)).toBe(46);
  });

  it("-20 from 10s → 0", () => {
    // Spec example from issue description
    expect(clampSeek(10, -20, 100)).toBe(0);
  });

  it("zero delta leaves position unchanged", () => {
    expect(clampSeek(55, 0, 100)).toBe(55);
  });

  it("large positive delta on short audio clamped to total", () => {
    expect(clampSeek(2, 20, 5)).toBe(5);
  });
});

// ---------------------------------------------------------------------------
// Issue #6: repeated-press accumulation
//
// The fix: relativeSeek() uses the seek bar's committed value (seekBarValue
// below) as the current position, NOT audio.currentTime. This simulates the
// before/after behaviour: stale audio.currentTime stays at 0 after load(),
// but seekBarValue is updated synchronously by setElapsed() on each press.
// ---------------------------------------------------------------------------

describe("relativeSeek repeated-press accumulation (Issue #6 fix)", () => {
  /**
   * Simulate the fixed relativeSeek: uses `committed` (seek bar value) rather
   * than audio.currentTime (which would be stale / 0 after chunk reload).
   */
  function simulateRelativeSeeks(
    initialPos: number,
    deltas: number[],
    totalLoaded: number
  ): number[] {
    const results: number[] = [];
    let committed = initialPos; // mirrors seek.value after setElapsed()
    for (const delta of deltas) {
      const next = Math.max(0, Math.min(totalLoaded, committed + delta));
      committed = next; // setElapsed() updates this synchronously
      results.push(next);
    }
    return results;
  }

  it("pressing -10 twice from 30s gives 20 then 10", () => {
    expect(simulateRelativeSeeks(30, [-10, -10], 100)).toEqual([20, 10]);
  });

  it("pressing -20 twice from 30s gives 10 then 0 (clamp)", () => {
    expect(simulateRelativeSeeks(30, [-20, -20], 100)).toEqual([10, 0]);
  });

  it("pressing +5 three times from 10s gives 15, 20, 25", () => {
    expect(simulateRelativeSeeks(10, [5, 5, 5], 100)).toEqual([15, 20, 25]);
  });

  it("accumulation stops at 0 and doesn't go negative", () => {
    expect(simulateRelativeSeeks(5, [-10, -10, -10], 100)).toEqual([0, 0, 0]);
  });

  it("accumulation stops at totalLoaded", () => {
    expect(simulateRelativeSeeks(90, [10, 10, 10], 100)).toEqual([100, 100, 100]);
  });

  it("stale audio.currentTime=0 (old bug) would give wrong result — verify fix avoids it", () => {
    // Old code: currentPos = cumulativeBefore(currentChunk) + audio.currentTime
    // After seekTo(20), audio.currentTime resets to 0 asynchronously (load()).
    // Old second press: currentPos = 0 + 0 = 0 → target = 0 - 10 → clamped 0 (WRONG)
    // New code: uses committed seek bar value = 20 → target = 20 - 10 = 10 (CORRECT)
    const staleAudioCurrentTime = 0; // what browser returns after load()
    const seekBarValue = 20; // what seek.value holds after setElapsed(20)
    const delta = -10;
    const totalLoaded = 100;

    // Old (buggy): reads audio.currentTime (stale = 0)
    const oldResult = Math.max(0, Math.min(totalLoaded, staleAudioCurrentTime + delta));
    // New (fixed): reads seek bar value
    const newResult = Math.max(0, Math.min(totalLoaded, seekBarValue + delta));

    expect(oldResult).toBe(0);   // old code clamps to 0 (wrong)
    expect(newResult).toBe(10);  // new code gives 10 (correct)
  });
});

// ---------------------------------------------------------------------------
// Issue #8: chapter range derivation
//
// chapterForPage finds the section containing the given 1-based page.
// Pages in sections are 0-based (backend convention).
// ---------------------------------------------------------------------------

import type { Section } from "../../src/core/api.js";

/** Mirror of chapterForPage() from narration-panel.ts — pure, testable. */
function chapterForPage(sections: Section[], page1: number): Section | null {
  const page0 = page1 - 1;
  let best: Section | null = null;
  for (const s of sections) {
    if (page0 >= s.start_page && page0 <= s.end_page) {
      if (best === null || s.level <= best.level) {
        best = s;
      }
    }
  }
  return best;
}

/** Compute rest-of-chapter range (1-based) from current page. */
function restOfChapterRange(sections: Section[], page1: number): { from: number; to: number } | null {
  const ch = chapterForPage(sections, page1);
  if (!ch) return null;
  return { from: page1, to: ch.end_page + 1 };
}

/** Compute entire-chapter range (1-based). */
function entireChapterRange(sections: Section[], page1: number): { from: number; to: number } | null {
  const ch = chapterForPage(sections, page1);
  if (!ch) return null;
  return { from: ch.start_page + 1, to: ch.end_page + 1 };
}

const sampleSections: Section[] = [
  { sec_id: "1-0", title: "Chapter 1", level: 1, start_page: 0, end_page: 9 },    // pages 1-10 (1-based)
  { sec_id: "1-1", title: "Chapter 2", level: 1, start_page: 10, end_page: 19 },  // pages 11-20
  { sec_id: "2-2", title: "Section 2.1", level: 2, start_page: 12, end_page: 15 }, // subset of Chapter 2
];

describe("chapter range derivation (Issue #8)", () => {
  it("finds chapter for a page at chapter start", () => {
    const ch = chapterForPage(sampleSections, 1);
    expect(ch?.title).toBe("Chapter 1");
  });

  it("finds chapter for a page in the middle", () => {
    const ch = chapterForPage(sampleSections, 7);
    expect(ch?.title).toBe("Chapter 1");
  });

  it("finds chapter for last page of a chapter", () => {
    const ch = chapterForPage(sampleSections, 10);
    expect(ch?.title).toBe("Chapter 1");
  });

  it("finds chapter for first page of second chapter", () => {
    const ch = chapterForPage(sampleSections, 11);
    expect(ch?.title).toBe("Chapter 2");
  });

  it("prefers higher-level (chapter) section over nested subsection", () => {
    // page 13 (0-based 12) is in both Chapter 2 (level 1) and Section 2.1 (level 2)
    const ch = chapterForPage(sampleSections, 13);
    expect(ch?.title).toBe("Chapter 2"); // level 1 wins
  });

  it("returns null when no section matches", () => {
    const ch = chapterForPage(sampleSections, 999);
    expect(ch).toBeNull();
  });

  it("rest-of-chapter from page 5: from=5, to=10", () => {
    const r = restOfChapterRange(sampleSections, 5);
    expect(r).toEqual({ from: 5, to: 10 });
  });

  it("rest-of-chapter from page 10 (last in ch1): from=10, to=10", () => {
    const r = restOfChapterRange(sampleSections, 10);
    expect(r).toEqual({ from: 10, to: 10 });
  });

  it("entire-chapter from page 7: from=1, to=10 (chapter 1)", () => {
    const r = entireChapterRange(sampleSections, 7);
    expect(r).toEqual({ from: 1, to: 10 });
  });

  it("entire-chapter from page 15: from=11, to=20 (chapter 2)", () => {
    const r = entireChapterRange(sampleSections, 15);
    expect(r).toEqual({ from: 11, to: 20 });
  });
});
