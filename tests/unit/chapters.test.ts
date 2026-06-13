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

/**
 * Flat technical book with front-matter + top-level parts (NO chapter-pattern
 * entries at any level) — exercises the FALLBACK path (top-level only).
 */
const flatTechnicalOutline: OutlineNode[] = [
  { title: "Copyright", page: 1, children: [] },
  { title: "Table of Contents", page: 3, children: [] },
  { title: "Part I", page: 7, children: [] },
  { title: "Part II", page: 59, children: [] },
  { title: "Index", page: 120, children: [] },
];

/**
 * Nested technical book that MIRRORS the real "Hands-On LLM" book (book id 10):
 *
 *   depth 0: Copyright (p1), Table of Contents (p3), Preface (p7),
 *            Part I (p25),  Part II (p131), Part III (p190)
 *   depth 1 under Part I:  Chapter 1 (p25), Chapter 2 (p59), Chapter 3 (p90)
 *   depth 1 under Part II: Chapter 4 (p131), Chapter 5 (p160)
 *   depth 1 under Part III: Chapter 6 (p190), Appendix A (p230)
 *   depth 0: Index (p260)
 *
 * Expected boundaries after the fix (dedup Part/Ch sharing same page,
 * prefer chapter label):
 *   Copyright(1), TOC(3), Preface(7), Ch1(25), Ch2(59), Ch3(90),
 *   Ch4(131), Ch5(160), Ch6(190), AppA(230), Index(260)
 *   — totalPages 300.
 */
const nestedTechnicalOutline: OutlineNode[] = [
  { title: "Copyright",          page: 1,   children: [] },
  { title: "Table of Contents",  page: 3,   children: [] },
  { title: "Preface",            page: 7,   children: [] },
  {
    title: "Part I. Understanding",
    page: 25,
    children: [
      { title: "Chapter 1. An Introduction",   page: 25,  children: [] },
      { title: "Chapter 2. Tokens and Models", page: 59,  children: [] },
      { title: "Chapter 3. Embeddings",        page: 90,  children: [] },
    ],
  },
  {
    title: "Part II. Using",
    page: 131,
    children: [
      { title: "Chapter 4. Text Classification", page: 131, children: [] },
      { title: "Chapter 5. Retrieval",           page: 160, children: [] },
    ],
  },
  {
    title: "Part III. Training",
    page: 190,
    children: [
      { title: "Chapter 6. Fine-tuning",   page: 190, children: [] },
      { title: "Appendix A. Data Formats", page: 230, children: [] },
    ],
  },
  { title: "Index", page: 260, children: [] },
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
// buildChapters — two-chapter flat book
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

  // ------------------------------------------------------------------
  // Fallback path: outline with no chapter/appendix labels → top-level only
  // ------------------------------------------------------------------

  it("fallback: flat outline with no chapter labels → top-level entries only", () => {
    const spans = buildChapters(flatTechnicalOutline, 130);
    expect(spans).toHaveLength(5);
    expect(spans[0]).toEqual({ title: "Copyright",        startPage: 1,   endPage: 2   });
    expect(spans[1]).toEqual({ title: "Table of Contents",startPage: 3,   endPage: 6   });
    expect(spans[2]).toEqual({ title: "Part I",           startPage: 7,   endPage: 58  });
    expect(spans[3]).toEqual({ title: "Part II",          startPage: 59,  endPage: 119 });
    expect(spans[4]).toEqual({ title: "Index",            startPage: 120, endPage: 130 });
  });

  // ------------------------------------------------------------------
  // Primary fix: nested outline with Part > Chapter structure (book id 10)
  // ------------------------------------------------------------------

  it("nested outline: extracts real chapters, deduplicates Part/Chapter sharing a page", () => {
    const spans = buildChapters(nestedTechnicalOutline, 300);
    // Expected: Copyright, TOC, Preface, Ch1–6, AppA, Index (11 entries)
    // Parts I/II/III are deduped away because Ch1/Ch4/Ch6 share their start pages.
    expect(spans).toHaveLength(11);

    expect(spans[0]).toEqual({ title: "Copyright",                    startPage: 1,   endPage: 2   });
    expect(spans[1]).toEqual({ title: "Table of Contents",            startPage: 3,   endPage: 6   });
    expect(spans[2]).toEqual({ title: "Preface",                      startPage: 7,   endPage: 24  });
    expect(spans[3]).toEqual({ title: "Chapter 1. An Introduction",   startPage: 25,  endPage: 58  });
    expect(spans[4]).toEqual({ title: "Chapter 2. Tokens and Models", startPage: 59,  endPage: 89  });
    expect(spans[5]).toEqual({ title: "Chapter 3. Embeddings",        startPage: 90,  endPage: 130 });
    expect(spans[6]).toEqual({ title: "Chapter 4. Text Classification",startPage: 131, endPage: 159 });
    expect(spans[7]).toEqual({ title: "Chapter 5. Retrieval",         startPage: 160, endPage: 189 });
    expect(spans[8]).toEqual({ title: "Chapter 6. Fine-tuning",       startPage: 190, endPage: 229 });
    expect(spans[9]).toEqual({ title: "Appendix A. Data Formats",     startPage: 230, endPage: 259 });
    expect(spans[10]).toEqual({ title: "Index",                       startPage: 260, endPage: 300 });
  });

  it("nested outline: page 34 is inside Chapter 1 (25–58), NOT Part I", () => {
    const spans = buildChapters(nestedTechnicalOutline, 300);
    const ch = chapterForPage(spans, 34);
    expect(ch?.title).toBe("Chapter 1. An Introduction");
    expect(ch?.startPage).toBe(25);
    expect(ch?.endPage).toBe(58);
  });

  it("nested outline: nextChapterStart from page 34 → Chapter 2 (59), not Part II (131)", () => {
    const spans = buildChapters(nestedTechnicalOutline, 300);
    expect(nextChapterStart(spans, 34)).toBe(59);
  });

  it("nested outline: prevChapterStart from mid-Chapter 5 → Chapter 4 start (131)", () => {
    const spans = buildChapters(nestedTechnicalOutline, 300);
    // page 170 is in Chapter 5 (160–189)
    expect(prevChapterStart(spans, 170)).toBe(131);
  });

  it("nested outline: entire-chapter from page 34 spans 25–58", () => {
    const spans = buildChapters(nestedTechnicalOutline, 300);
    const ch = chapterForPage(spans, 34);
    expect(ch).not.toBeNull();
    expect({ start: ch!.startPage, end: ch!.endPage }).toEqual({ start: 25, end: 58 });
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
      { title: "Chapter 1", page: 1,  children: [] },
      { title: "Chapter 2", page: 25, children: [] },
    ];
    const spans = buildChapters(unordered, 75);
    expect(spans.map((s) => s.title)).toEqual(["Chapter 1", "Chapter 2", "Chapter 3"]);
  });

  // ------------------------------------------------------------------
  // Appendix-pattern matching
  // ------------------------------------------------------------------

  it("appendix entries are treated as real chapters", () => {
    const outline: OutlineNode[] = [
      { title: "Preface",    page: 1,  children: [] },
      { title: "Chapter 1", page: 10, children: [] },
      { title: "Appendix B. More Detail", page: 50, children: [] },
    ];
    const spans = buildChapters(outline, 60);
    // Preface: depth-0, no chapter children → included
    // Ch1 + AppB: chapter-pattern
    expect(spans).toHaveLength(3);
    expect(spans[0]?.title).toBe("Preface");
    expect(spans[1]?.title).toBe("Chapter 1");
    expect(spans[2]?.title).toBe("Appendix B. More Detail");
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
      { title: "Chapter 1",    page: 25, children: [] },
      { title: "Chapter 2",    page: 59, children: [] },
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
      { title: "Front Matter", page: 1,  children: [] },
      { title: "Chapter 1",    page: 25, children: [] },
      { title: "Chapter 2",    page: 59, children: [] },
    ];
    const s = buildChapters(outline, 200);
    const ch = chapterForPage(s, 52);
    expect(ch?.startPage).toBe(25);
    expect(ch?.endPage).toBe(58);
  });

  // Rest of chapter from page 52: should be 52–58
  it("rest of chapter from page 52: 52–58", () => {
    const outline: OutlineNode[] = [
      { title: "Front Matter", page: 1,  children: [] },
      { title: "Chapter 1",    page: 25, children: [] },
      { title: "Chapter 2",    page: 59, children: [] },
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

  it("nested book: from mid-Chapter-1 (page 34) → Chapter 2 start (59), not Part II (131)", () => {
    const spans = buildChapters(nestedTechnicalOutline, 300);
    expect(nextChapterStart(spans, 34)).toBe(59);
  });

  it("nested book: from last page of Chapter 3 (129) → Chapter 4 start (131)", () => {
    const spans = buildChapters(nestedTechnicalOutline, 300);
    expect(nextChapterStart(spans, 129)).toBe(131);
  });

  it("fallback book: page 30 in Part I → Part II start (59)", () => {
    const s = buildChapters(flatTechnicalOutline, 130);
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

  it("nested book: from mid-Chapter 5 (page 170) → Chapter 4 start (131)", () => {
    const spans = buildChapters(nestedTechnicalOutline, 300);
    expect(prevChapterStart(spans, 170)).toBe(131);
  });

  it("nested book: from Chapter 2 start (59) → Chapter 1 start (25)", () => {
    const spans = buildChapters(nestedTechnicalOutline, 300);
    expect(prevChapterStart(spans, 59)).toBe(25);
  });

  it("fallback book: page 60 in Part II → Part I start (7)", () => {
    const s = buildChapters(flatTechnicalOutline, 130);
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
