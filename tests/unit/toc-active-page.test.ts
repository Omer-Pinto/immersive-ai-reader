/**
 * Unit test for the active-page index mapping used by the TOC panel.
 *
 * The logic: given a sorted flat list of {page} entries and a current
 * page number, the active entry is the LAST one whose `page <= currentPage`.
 *
 * This mirrors the loop in `toc-panel.ts` TocController.onPageChange.
 */
import { describe, it, expect } from "vitest";
import type { OutlineNode } from "../../src/core/outline.js";

// ------------------------------------------------------------------
// Pure helper — mirrors the logic in toc-panel.ts onPageChange
// ------------------------------------------------------------------

/** Flat sorted entry for testing (only `page` matters here). */
interface FlatEntry {
  page: number;
}

/**
 * Find the index of the active TOC entry for a given reader page.
 * Returns -1 when no entry starts on or before `currentPage`.
 *
 * Entries must be sorted ascending by page.
 */
function activeEntryIndex(
  entries: FlatEntry[],
  currentPage: number
): number {
  let activeIdx = -1;
  for (let i = 0; i < entries.length; i++) {
    if (entries[i]!.page <= currentPage) {
      activeIdx = i;
    }
  }
  return activeIdx;
}

// ------------------------------------------------------------------
// Tests
// ------------------------------------------------------------------

describe("TOC active-page index mapping", () => {
  const entries: FlatEntry[] = [
    { page: 1 },   // idx 0 — Introduction
    { page: 5 },   // idx 1 — Chapter 1
    { page: 12 },  // idx 2 — Chapter 2
    { page: 20 },  // idx 3 — Chapter 3
  ];

  it("returns -1 when there are no entries", () => {
    expect(activeEntryIndex([], 7)).toBe(-1);
  });

  it("returns -1 when current page is before the first entry", () => {
    // Should not happen in practice (page 1 always >= first entry page 1)
    // but the guard must work correctly.
    const sparse: FlatEntry[] = [{ page: 3 }, { page: 10 }];
    expect(activeEntryIndex(sparse, 2)).toBe(-1);
  });

  it("returns 0 when on the first entry's page", () => {
    expect(activeEntryIndex(entries, 1)).toBe(0);
  });

  it("returns 0 for a page still within the first section", () => {
    expect(activeEntryIndex(entries, 4)).toBe(0);
  });

  it("returns 1 when exactly on the second entry's page", () => {
    expect(activeEntryIndex(entries, 5)).toBe(1);
  });

  it("returns 1 for a page mid-way through the second section", () => {
    expect(activeEntryIndex(entries, 10)).toBe(1);
  });

  it("returns the last entry when on or past the final section's page", () => {
    expect(activeEntryIndex(entries, 20)).toBe(3);
    expect(activeEntryIndex(entries, 999)).toBe(3);
  });

  it("handles a single entry", () => {
    expect(activeEntryIndex([{ page: 1 }], 42)).toBe(0);
  });

  it("handles entries with identical pages by returning the last one", () => {
    // Rare in practice but the loop must be stable
    const duped: FlatEntry[] = [{ page: 1 }, { page: 5 }, { page: 5 }];
    expect(activeEntryIndex(duped, 5)).toBe(2);
  });
});

// ------------------------------------------------------------------
// Smoke-check: OutlineNode type is compatible with our expectations
// ------------------------------------------------------------------

describe("OutlineNode page field", () => {
  it("accepts null pages (non-navigable entries)", () => {
    const node: OutlineNode = { title: "No dest", page: null, children: [] };
    expect(node.page).toBeNull();
  });

  it("accepts numeric pages (navigable entries)", () => {
    const node: OutlineNode = { title: "Chapter 1", page: 5, children: [] };
    expect(node.page).toBe(5);
  });
});
