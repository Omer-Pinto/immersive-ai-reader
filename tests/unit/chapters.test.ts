/**
 * Unit tests for src/core/chapters.ts
 *
 * Covers: buildChapters, chapterForPage, nextChapterStart, prevChapterStart.
 */
import { describe, it, expect } from "vitest";
import {
  buildChapters,
  chapterForPage,
  nextChapterStart,
  prevChapterStart,
} from "../../src/core/chapters.js";
import type { OutlineNode } from "../../src/core/outline.js";

// ------------------------------------------------------------------
// Sample outlines
// ------------------------------------------------------------------

/** Minimal two-chapter book: Chapter 1 starts p1, Chapter 2 starts p25. Total 50 pages. */
const twoChapterOutline: OutlineNode[] = [
  { title: "Chapter 1", page: 1, children: [] },
  { title: "Chapter 2", page: 25, children: [] },
];

/** Book with front-matter + parts (like a real technical book). */
const technicalOutline: OutlineNode[] = [
  { title: "Copyright", page: 1, children: [] },
  { title: "Table of Contents", page: 3, children: [] },
  { title: "Part I", page: 7, children: [
    { title: "Chapter 1: Introduction", page: 7, children: [] },
    { title: "Chapter 2: Basics", page: 25, children: [] },
  ]},
  { title: "Part II", page: 59, children: [
    { title: "Chapter 3: Advanced", page: 59, children: [] },
  ]},
  { title: "Index", page: 120, children: [] },
];

/** Single-chapter book (no next chapter). */
const singleChapterOutline: OutlineNode[] = [
  { title: "Only Chapter", page: 1, children: [] },
];

/** Outline with entries that have null pages (should be ignored). */
const outlineWithNullPages: OutlineNode[] = [
  { title: "Unnumbered", page: null, children: [] },
  { title: "Chapter 1", page: 5, children: [] },
  { title: "Chapter 2", page: 20, children: [] },
];

// ------------------------------------------------------------------
// buildChapters
// ------------------------------------------------------------------

describe("buildChapters", () => {
  it("derives correct spans for a two-chapter book", () => {
    const spans = buildChapters(twoChapterOutline, 50);
    expect(spans).toHaveLength(2);
    expect(spans[0]).toEqual({ title: "Chapter 1", startPage: 1, endPage: 24 });
    expect(spans[1]).toEqual({ title: "Chapter 2", startPage: 25, endPage: 50 });
  });

  it("last chapter extends to totalPages", () => {
    const spans = buildChapters(twoChapterOutline, 100);
    expect(spans[1]?.endPage).toBe(100);
  });

  it("derives correct spans for technical book with front-matter", () => {
    const spans = buildChapters(technicalOutline, 130);
    expect(spans).toHaveLength(5);
    // Copyright: 1 to 2 (next TOC at 3)
    expect(spans[0]).toEqual({ title: "Copyright", startPage: 1, endPage: 2 });
    // TOC: 3 to 6 (next Part I at 7)
    expect(spans[1]).toEqual({ title: "Table of Contents", startPage: 3, endPage: 6 });
    // Part I: 7 to 58 (next Part II at 59)
    expect(spans[2]).toEqual({ title: "Part I", startPage: 7, endPage: 58 });
    // Part II: 59 to 119 (next Index at 120)
    expect(spans[3]).toEqual({ title: "Part II", startPage: 59, endPage: 119 });
    // Index: 120 to 130 (end of book)
    expect(spans[4]).toEqual({ title: "Index", startPage: 120, endPage: 130 });
  });

  it("skips entries with null page", () => {
    const spans = buildChapters(outlineWithNullPages, 30);
    expect(spans).toHaveLength(2);
    expect(spans[0]?.title).toBe("Chapter 1");
    expect(spans[1]?.title).toBe("Chapter 2");
  });

  it("returns empty array for empty outline", () => {
    expect(buildChapters([], 100)).toEqual([]);
  });

  it("single-chapter book: span covers entire book", () => {
    const spans = buildChapters(singleChapterOutline, 80);
    expect(spans).toEqual([{ title: "Only Chapter", startPage: 1, endPage: 80 }]);
  });

  it("sorts entries by startPage regardless of outline order", () => {
    const unordered: OutlineNode[] = [
      { title: "Chapter 3", page: 50, children: [] },
      { title: "Chapter 1", page: 1, children: [] },
      { title: "Chapter 2", page: 25, children: [] },
    ];
    const spans = buildChapters(unordered, 75);
    expect(spans.map((s) => s.title)).toEqual(["Chapter 1", "Chapter 2", "Chapter 3"]);
  });
});

// ------------------------------------------------------------------
// chapterForPage
// ------------------------------------------------------------------

describe("chapterForPage", () => {
  const spans = buildChapters(twoChapterOutline, 50);

  it("returns chapter for a page at the chapter start", () => {
    const ch = chapterForPage(spans, 1);
    expect(ch?.title).toBe("Chapter 1");
  });

  it("returns chapter for a page in the middle of chapter 1", () => {
    const ch = chapterForPage(spans, 12);
    expect(ch?.title).toBe("Chapter 1");
  });

  it("returns chapter for last page of chapter 1", () => {
    const ch = chapterForPage(spans, 24);
    expect(ch?.title).toBe("Chapter 1");
  });

  it("returns chapter for first page of chapter 2", () => {
    const ch = chapterForPage(spans, 25);
    expect(ch?.title).toBe("Chapter 2");
  });

  it("returns chapter for last page of chapter 2", () => {
    const ch = chapterForPage(spans, 50);
    expect(ch?.title).toBe("Chapter 2");
  });

  it("returns first chapter for page before any chapter", () => {
    // page 0 is before chapter 1 (startPage=1) — returns first chapter
    const ch = chapterForPage(spans, 0);
    expect(ch?.title).toBe("Chapter 1");
  });

  it("returns null for empty spans", () => {
    expect(chapterForPage([], 5)).toBeNull();
  });

  // Issue #16c example: page 52 in a book where chapter 1 = pages 25–58
  it("page 52 is in chapter that spans 25-58", () => {
    const outline: OutlineNode[] = [
      { title: "Front Matter", page: 1, children: [] },
      { title: "Chapter 1", page: 25, children: [] },
      { title: "Chapter 2", page: 59, children: [] },
    ];
    const s = buildChapters(outline, 200);
    const ch = chapterForPage(s, 52);
    expect(ch?.title).toBe("Chapter 1");
    expect(ch?.startPage).toBe(25);
    expect(ch?.endPage).toBe(58);
  });

  // Entire chapter from page 52: should be 25–58
  it("entire chapter from page 52: 25–58", () => {
    const outline: OutlineNode[] = [
      { title: "Front Matter", page: 1, children: [] },
      { title: "Chapter 1", page: 25, children: [] },
      { title: "Chapter 2", page: 59, children: [] },
    ];
    const s = buildChapters(outline, 200);
    const ch = chapterForPage(s, 52);
    expect(ch?.startPage).toBe(25);
    expect(ch?.endPage).toBe(58);
  });

  // Rest of chapter from page 52: should be 52–58
  it("rest of chapter from page 52: 52–58", () => {
    const outline: OutlineNode[] = [
      { title: "Front Matter", page: 1, children: [] },
      { title: "Chapter 1", page: 25, children: [] },
      { title: "Chapter 2", page: 59, children: [] },
    ];
    const s = buildChapters(outline, 200);
    const ch = chapterForPage(s, 52);
    expect(ch).not.toBeNull();
    // rest-of-chapter: from=52, to=ch.endPage=58
    expect({ from: 52, to: ch!.endPage }).toEqual({ from: 52, to: 58 });
  });
});

// ------------------------------------------------------------------
// nextChapterStart
// ------------------------------------------------------------------

describe("nextChapterStart", () => {
  const spans = buildChapters(twoChapterOutline, 50);

  it("returns start of next chapter from mid-chapter-1", () => {
    expect(nextChapterStart(spans, 10)).toBe(25);
  });

  it("returns start of next chapter from chapter-2 start", () => {
    // chapter 2 is the last one; no next chapter
    expect(nextChapterStart(spans, 25)).toBeNull();
  });

  it("returns null from the last chapter", () => {
    expect(nextChapterStart(spans, 40)).toBeNull();
  });

  it("returns null for empty spans", () => {
    expect(nextChapterStart([], 5)).toBeNull();
  });

  it("works for technical book: from Part I → Part II start", () => {
    const s = buildChapters(technicalOutline, 130);
    // Page 30 is in Part I (7–58); next chapter is Part II at 59.
    expect(nextChapterStart(s, 30)).toBe(59);
  });
});

// ------------------------------------------------------------------
// prevChapterStart
// ------------------------------------------------------------------

describe("prevChapterStart", () => {
  const spans = buildChapters(twoChapterOutline, 50);

  it("returns start of prev chapter from mid-chapter-2", () => {
    expect(prevChapterStart(spans, 30)).toBe(1);
  });

  it("returns null from chapter-1 (no previous)", () => {
    expect(prevChapterStart(spans, 5)).toBeNull();
  });

  it("returns null from first page", () => {
    expect(prevChapterStart(spans, 1)).toBeNull();
  });

  it("returns null for empty spans", () => {
    expect(prevChapterStart([], 5)).toBeNull();
  });

  it("works for technical book: from Part II → Part I start", () => {
    const s = buildChapters(technicalOutline, 130);
    // Page 60 is in Part II (59–119); prev chapter is Part I at 7.
    expect(prevChapterStart(s, 60)).toBe(7);
  });
});

// ------------------------------------------------------------------
// Seek accumulation model (Issue #16a)
//
// Verifies the clamp-only-when-durations-known logic.
// ------------------------------------------------------------------

describe("relativeSeek accumulation (Issue #16a) — model test", () => {
  /**
   * Simulate the fixed relativeSeek:
   * - uses committed seek bar value as source of truth
   * - applies upper clamp only when totalLoaded > 0
   */
  function simulateRelativeSeek(
    initialPos: number,
    deltas: number[],
    totalLoaded: number
  ): number[] {
    const results: number[] = [];
    let committed = initialPos;
    for (const delta of deltas) {
      const rawTarget = committed + delta;
      const next = totalLoaded > 0
        ? Math.max(0, Math.min(totalLoaded, rawTarget))
        : Math.max(0, rawTarget);
      committed = next;
      results.push(next);
    }
    return results;
  }

  it("pressing +10 twice from 0s with totalLoaded=0 gives 10 then 20 (NOT stuck at 0)", () => {
    // The old bug: totalLoaded=0 → Math.min(0, 10)=0, both presses stuck at 0.
    // The fix: when totalLoaded=0, skip upper clamp.
    expect(simulateRelativeSeek(0, [10, 10], 0)).toEqual([10, 20]);
  });

  it("pressing +10 twice from 0s with totalLoaded=60 gives 10 then 20", () => {
    expect(simulateRelativeSeek(0, [10, 10], 60)).toEqual([10, 20]);
  });

  it("pressing +10 twice from 0s with totalLoaded=5 clamps at 5", () => {
    expect(simulateRelativeSeek(0, [10, 10], 5)).toEqual([5, 5]);
  });

  it("old bug demonstration: totalLoaded=0 would clamp every press to 0", () => {
    // Old code: Math.max(0, Math.min(0, pos + delta)) = 0 always
    const oldSimulate = (pos: number, delta: number): number =>
      Math.max(0, Math.min(0, pos + delta));
    expect(oldSimulate(0, 10)).toBe(0);   // first press → 0 (wrong)
    expect(oldSimulate(0, 10)).toBe(0);   // second press → 0 (still wrong)
  });

  it("negative seek from 0 still clamps at 0 with totalLoaded=0", () => {
    expect(simulateRelativeSeek(0, [-10], 0)).toEqual([0]);
  });

  it("pressing -10 twice from 30s with durations known gives 20 then 10", () => {
    expect(simulateRelativeSeek(30, [-10, -10], 100)).toEqual([20, 10]);
  });
});
