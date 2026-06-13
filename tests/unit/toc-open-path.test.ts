/**
 * Unit tests for the "current open path" computation used by the
 * collapsible TOC tree (Issue #11).
 *
 * The logic mirrors what toc-panel.ts does in onPageChange:
 *   1. Find the active entry (last flatEntry with page <= currentPage).
 *   2. Collect all strict ancestor paths (prefixes) of the active entry's path.
 *   3. Any node whose own path is in that ancestor set should be expanded;
 *      all others should be collapsed.
 *
 * This file tests both the active-entry selection and the ancestor-path
 * extraction as pure functions — no DOM involved.
 */
import { describe, it, expect } from "vitest";

// ------------------------------------------------------------------
// Pure helpers that mirror toc-panel.ts logic
// ------------------------------------------------------------------

interface FlatEntry {
  page: number;
  path: number[];
}

/**
 * Find the active entry index: the last entry whose page <= currentPage.
 * Returns -1 if none qualifies.
 */
function findActiveIndex(entries: FlatEntry[], currentPage: number): number {
  let activeIdx = -1;
  for (let i = 0; i < entries.length; i++) {
    if (entries[i]!.page <= currentPage) {
      activeIdx = i;
    }
  }
  return activeIdx;
}

/**
 * Compute the set of path keys that should be EXPANDED given the active
 * entry's path.
 *
 * A node at `nodePath` should be expanded iff it is a strict ancestor of
 * `activePath`: i.e. `nodePath` is a proper prefix of `activePath`.
 *
 * Examples:
 *   activePath = [0, 2, 1]
 *   → expand [0], [0,2]    (strict prefixes)
 *   → NOT [0,2,1] (the node itself is NOT its own ancestor here)
 */
function ancestorPathKeys(activePath: number[]): Set<string> {
  const keys = new Set<string>();
  for (let len = 1; len < activePath.length; len++) {
    keys.add(JSON.stringify(activePath.slice(0, len)));
  }
  return keys;
}

/**
 * Given a list of all tree node paths and an active entry's path,
 * return which paths should be expanded.
 */
function computeExpandedPaths(
  allNodePaths: number[][],
  activePath: number[]
): number[][] {
  const ancestorKeys = ancestorPathKeys(activePath);
  return allNodePaths.filter((p) => ancestorKeys.has(JSON.stringify(p)));
}

// ------------------------------------------------------------------
// Fixture: a tree that looks like
//
//  Chapter 1  [0]        page 1
//    Section 1.1 [0,0]   page 3
//    Section 1.2 [0,1]   page 7
//      Sub 1.2.1 [0,1,0] page 9
//  Chapter 2  [1]        page 15
//    Section 2.1 [1,0]   page 17
//  Chapter 3  [2]        page 25
// ------------------------------------------------------------------

const flatEntries: FlatEntry[] = [
  { page: 1,  path: [0] },
  { page: 3,  path: [0, 0] },
  { page: 7,  path: [0, 1] },
  { page: 9,  path: [0, 1, 0] },
  { page: 15, path: [1] },
  { page: 17, path: [1, 0] },
  { page: 25, path: [2] },
];

// All paths that have children (nodes where expand/collapse matters)
const allNodePaths: number[][] = [
  [0],
  [0, 0],
  [0, 1],
  [0, 1, 0],
  [1],
  [1, 0],
  [2],
];

// ------------------------------------------------------------------
// Tests: findActiveIndex
// ------------------------------------------------------------------

describe("findActiveIndex", () => {
  it("returns -1 when entries is empty", () => {
    expect(findActiveIndex([], 5)).toBe(-1);
  });

  it("returns -1 when currentPage is before the first entry", () => {
    const sparse: FlatEntry[] = [{ page: 5, path: [0] }];
    expect(findActiveIndex(sparse, 3)).toBe(-1);
  });

  it("returns 0 on the first entry page", () => {
    expect(findActiveIndex(flatEntries, 1)).toBe(0);
  });

  it("returns 1 (Section 1.1) on page 3", () => {
    expect(findActiveIndex(flatEntries, 3)).toBe(1);
  });

  it("returns 2 (Section 1.2) on page 7", () => {
    expect(findActiveIndex(flatEntries, 7)).toBe(2);
  });

  it("returns 3 (Sub 1.2.1) on page 9", () => {
    expect(findActiveIndex(flatEntries, 9)).toBe(3);
  });

  it("returns 3 (Sub 1.2.1) on page 14 (still before Chapter 2)", () => {
    expect(findActiveIndex(flatEntries, 14)).toBe(3);
  });

  it("returns 4 (Chapter 2) on page 15", () => {
    expect(findActiveIndex(flatEntries, 15)).toBe(4);
  });

  it("returns the last entry for a very high page number", () => {
    expect(findActiveIndex(flatEntries, 9999)).toBe(6);
  });
});

// ------------------------------------------------------------------
// Tests: ancestorPathKeys
// ------------------------------------------------------------------

describe("ancestorPathKeys", () => {
  it("returns empty set for a root-level entry (path length 1)", () => {
    // [0] has no ancestors
    expect(ancestorPathKeys([0]).size).toBe(0);
  });

  it("returns one ancestor for depth-2 path", () => {
    const keys = ancestorPathKeys([0, 1]);
    expect(keys.size).toBe(1);
    expect(keys.has(JSON.stringify([0]))).toBe(true);
  });

  it("returns two ancestors for depth-3 path", () => {
    const keys = ancestorPathKeys([0, 1, 0]);
    expect(keys.size).toBe(2);
    expect(keys.has(JSON.stringify([0]))).toBe(true);
    expect(keys.has(JSON.stringify([0, 1]))).toBe(true);
    // The node itself is NOT an ancestor of itself
    expect(keys.has(JSON.stringify([0, 1, 0]))).toBe(false);
  });

  it("returns three ancestors for depth-4 path", () => {
    const keys = ancestorPathKeys([2, 0, 1, 3]);
    expect(keys.size).toBe(3);
    expect(keys.has(JSON.stringify([2]))).toBe(true);
    expect(keys.has(JSON.stringify([2, 0]))).toBe(true);
    expect(keys.has(JSON.stringify([2, 0, 1]))).toBe(true);
  });
});

// ------------------------------------------------------------------
// Tests: computeExpandedPaths — which nodes open for each active page
// ------------------------------------------------------------------

describe("computeExpandedPaths — active path drives expansion", () => {
  it("on page 1 (Chapter 1, depth 0): no ancestors → nothing expanded", () => {
    const idx = findActiveIndex(flatEntries, 1);
    const activePath = flatEntries[idx]!.path; // [0]
    const expanded = computeExpandedPaths(allNodePaths, activePath);
    expect(expanded).toHaveLength(0);
  });

  it("on page 3 (Section 1.1, depth 1): Chapter 1 [0] is expanded", () => {
    const idx = findActiveIndex(flatEntries, 3);
    const activePath = flatEntries[idx]!.path; // [0, 0]
    const expanded = computeExpandedPaths(allNodePaths, activePath);
    expect(expanded).toHaveLength(1);
    expect(expanded[0]).toEqual([0]);
  });

  it("on page 9 (Sub 1.2.1, depth 2): Chapter 1 [0] + Section 1.2 [0,1] expanded", () => {
    const idx = findActiveIndex(flatEntries, 9);
    const activePath = flatEntries[idx]!.path; // [0, 1, 0]
    const expanded = computeExpandedPaths(allNodePaths, activePath);
    // Both ancestors: [0] and [0,1]
    expect(expanded).toHaveLength(2);
    const keys = expanded.map((p) => JSON.stringify(p));
    expect(keys).toContain(JSON.stringify([0]));
    expect(keys).toContain(JSON.stringify([0, 1]));
    // [0,0] (sibling section) should NOT be in expanded
    expect(keys).not.toContain(JSON.stringify([0, 0]));
  });

  it("on page 17 (Section 2.1): only Chapter 2 [1] is expanded", () => {
    const idx = findActiveIndex(flatEntries, 17);
    const activePath = flatEntries[idx]!.path; // [1, 0]
    const expanded = computeExpandedPaths(allNodePaths, activePath);
    expect(expanded).toHaveLength(1);
    expect(expanded[0]).toEqual([1]);
    // Chapter 1 [0] must NOT be expanded
    const keys = expanded.map((p) => JSON.stringify(p));
    expect(keys).not.toContain(JSON.stringify([0]));
  });

  it("on page 25 (Chapter 3, depth 0): no ancestors → nothing expanded", () => {
    const idx = findActiveIndex(flatEntries, 25);
    const activePath = flatEntries[idx]!.path; // [2]
    const expanded = computeExpandedPaths(allNodePaths, activePath);
    expect(expanded).toHaveLength(0);
  });
});
