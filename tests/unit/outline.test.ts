/**
 * Unit tests for the PDF outline parser (src/core/outline.ts).
 *
 * Tests use a mocked PDFDocumentProxy — no real PDF, no network.
 * The parser must:
 *   - Return a nested tree of { title, page, children[] }
 *   - Resolve named destinations (string dest) to 1-based page numbers
 *   - Resolve array destinations (inline ref) to 1-based page numbers
 *   - Handle nested children recursively
 *   - Return [] when getOutline() returns null
 *   - Return [] when getOutline() returns []
 *   - Mark entries whose destination can't be resolved with page: null
 */
import { describe, it, expect, vi } from "vitest";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { parseOutline, type OutlineNode } from "../../src/core/outline.js";

// ------------------------------------------------------------------
// Minimal PDFDocumentProxy mock factory
// ------------------------------------------------------------------

type MockOutlineRaw = {
  title: string;
  dest: string | Array<unknown> | null;
  url: string | null;
  unsafeUrl: string | undefined;
  newWindow: boolean | undefined;
  bold: boolean;
  italic: boolean;
  color: Uint8ClampedArray;
  count: number | undefined;
  items: MockOutlineRaw[];
};

function mockDoc(overrides: {
  outline: MockOutlineRaw[] | null;
  /** named dest id → dest array (or null if unresolvable) */
  namedDests?: Record<string, Array<unknown> | null>;
  /** 0-based page index returned by getPageIndex for a given ref key */
  pageIndices?: Record<string, number>;
}): PDFDocumentProxy {
  const { outline, namedDests = {}, pageIndices = {} } = overrides;

  return {
    getOutline: vi.fn().mockResolvedValue(outline),

    getDestination: vi.fn().mockImplementation(async (id: string) => {
      return id in namedDests ? namedDests[id] : null;
    }),

    getPageIndex: vi.fn().mockImplementation(async (ref: unknown) => {
      // Use the num field as a lookup key (mirrors pdfjs RefProxy shape)
      const key = String((ref as { num: number }).num);
      if (key in pageIndices) return pageIndices[key];
      throw new Error(`No page index for ref ${key}`);
    }),
  } as unknown as PDFDocumentProxy;
}

// ------------------------------------------------------------------
// Helpers
// ------------------------------------------------------------------

/** Build a raw outline entry with minimal fields set. */
function entry(
  title: string,
  dest: string | Array<unknown> | null,
  items: MockOutlineRaw[] = []
): MockOutlineRaw {
  return {
    title,
    dest,
    url: null,
    unsafeUrl: undefined,
    newWindow: undefined,
    bold: false,
    italic: false,
    color: new Uint8ClampedArray([0, 0, 0]),
    count: undefined,
    items,
  };
}

// ------------------------------------------------------------------
// Tests: null / empty outline
// ------------------------------------------------------------------

describe("parseOutline — null/empty outline", () => {
  it("returns [] when getOutline resolves to null", async () => {
    const doc = mockDoc({ outline: null });
    const result = await parseOutline(doc);
    expect(result).toEqual([]);
  });

  it("returns [] when getOutline resolves to an empty array", async () => {
    const doc = mockDoc({ outline: [] });
    const result = await parseOutline(doc);
    expect(result).toEqual([]);
  });
});

// ------------------------------------------------------------------
// Tests: named destination (dest is a string)
// ------------------------------------------------------------------

describe("parseOutline — named destination (string dest)", () => {
  it("resolves a named dest to the correct 1-based page number", async () => {
    const doc = mockDoc({
      outline: [entry("Chapter 1", "ch1")],
      namedDests: {
        ch1: [{ num: 10, gen: 0 }, { name: "XYZ" }, 0, 841, null],
      },
      pageIndices: { "10": 2 }, // 0-based → page 3 (1-based)
    });

    const result = await parseOutline(doc);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject<Partial<OutlineNode>>({
      title: "Chapter 1",
      page: 3,
      children: [],
    });
  });

  it("sets page: null when the named dest resolves to null", async () => {
    const doc = mockDoc({
      outline: [entry("Missing Dest", "does-not-exist")],
      namedDests: {},
    });

    const result = await parseOutline(doc);
    expect(result[0]).toMatchObject<Partial<OutlineNode>>({
      title: "Missing Dest",
      page: null,
    });
  });

  it("sets page: null when the named dest array contains no valid ref", async () => {
    const doc = mockDoc({
      outline: [entry("No Ref", "noref")],
      namedDests: { noref: [] }, // empty array — no ref at [0]
    });

    const result = await parseOutline(doc);
    expect(result[0]).toMatchObject<Partial<OutlineNode>>({
      title: "No Ref",
      page: null,
    });
  });
});

// ------------------------------------------------------------------
// Tests: inline array destination (dest is Array<unknown>)
// ------------------------------------------------------------------

describe("parseOutline — inline array destination", () => {
  it("resolves an inline dest array to the correct 1-based page", async () => {
    // dest is already an array: [{num, gen}, {name:'XYZ'}, ...]
    const doc = mockDoc({
      outline: [
        entry("Section 2", [{ num: 5, gen: 0 }, { name: "XYZ" }, 0, 0, null]),
      ],
      pageIndices: { "5": 0 }, // 0-based 0 → page 1
    });

    const result = await parseOutline(doc);
    expect(result[0]).toMatchObject<Partial<OutlineNode>>({
      title: "Section 2",
      page: 1,
    });
  });

  it("sets page: null when inline dest array is empty", async () => {
    const doc = mockDoc({
      outline: [entry("Empty Array Dest", [])],
    });

    const result = await parseOutline(doc);
    expect(result[0]).toMatchObject<Partial<OutlineNode>>({
      title: "Empty Array Dest",
      page: null,
    });
  });
});

// ------------------------------------------------------------------
// Tests: null dest
// ------------------------------------------------------------------

describe("parseOutline — null dest", () => {
  it("sets page: null when dest is null", async () => {
    const doc = mockDoc({
      outline: [entry("No dest", null)],
    });

    const result = await parseOutline(doc);
    expect(result[0]).toMatchObject<Partial<OutlineNode>>({
      title: "No dest",
      page: null,
    });
  });
});

// ------------------------------------------------------------------
// Tests: nested children
// ------------------------------------------------------------------

describe("parseOutline — nested children", () => {
  it("recursively resolves nested children", async () => {
    const doc = mockDoc({
      outline: [
        entry("Part I", "part1", [
          entry("Chapter 1", "ch1", [entry("Section 1.1", "sec11")]),
          entry("Chapter 2", "ch2"),
        ]),
        entry("Part II", "part2"),
      ],
      namedDests: {
        part1: [{ num: 1, gen: 0 }],
        ch1: [{ num: 3, gen: 0 }],
        sec11: [{ num: 5, gen: 0 }],
        ch2: [{ num: 7, gen: 0 }],
        part2: [{ num: 9, gen: 0 }],
      },
      pageIndices: {
        "1": 0, // page 1
        "3": 2, // page 3
        "5": 4, // page 5
        "7": 6, // page 7
        "9": 8, // page 9
      },
    });

    const result = await parseOutline(doc);

    // Top level
    expect(result).toHaveLength(2);
    expect(result[0]).toMatchObject({ title: "Part I", page: 1 });
    expect(result[1]).toMatchObject({ title: "Part II", page: 9 });

    // Level 2
    const partI = result[0]!;
    expect(partI.children).toHaveLength(2);
    expect(partI.children[0]).toMatchObject({ title: "Chapter 1", page: 3 });
    expect(partI.children[1]).toMatchObject({ title: "Chapter 2", page: 7 });

    // Level 3
    const ch1 = partI.children[0]!;
    expect(ch1.children).toHaveLength(1);
    expect(ch1.children[0]).toMatchObject({ title: "Section 1.1", page: 5 });
  });

  it("still resolves siblings even if one child has an unresolvable dest", async () => {
    const doc = mockDoc({
      outline: [
        entry("Chapter A", "chA", [
          entry("Good Section", "good"),
          entry("Bad Section", "bad"),
        ]),
      ],
      namedDests: {
        chA: [{ num: 1, gen: 0 }],
        good: [{ num: 2, gen: 0 }],
        // "bad" is missing
      },
      pageIndices: {
        "1": 0,
        "2": 1,
      },
    });

    const result = await parseOutline(doc);
    const chA = result[0]!;
    expect(chA.children).toHaveLength(2);
    expect(chA.children[0]).toMatchObject({ title: "Good Section", page: 2 });
    expect(chA.children[1]).toMatchObject({ title: "Bad Section", page: null });
  });
});

// ------------------------------------------------------------------
// Tests: flat multi-entry outline
// ------------------------------------------------------------------

describe("parseOutline — flat multi-entry outline", () => {
  it("returns all top-level entries with correct pages", async () => {
    const doc = mockDoc({
      outline: [
        entry("Introduction", "intro"),
        entry("Background", "bg"),
        entry("Conclusion", "conc"),
      ],
      namedDests: {
        intro: [{ num: 0, gen: 0 }],
        bg: [{ num: 10, gen: 0 }],
        conc: [{ num: 20, gen: 0 }],
      },
      pageIndices: {
        "0": 0,  // page 1
        "10": 9, // page 10
        "20": 19, // page 20
      },
    });

    const result = await parseOutline(doc);
    expect(result).toHaveLength(3);
    expect(result[0]).toMatchObject({ title: "Introduction", page: 1 });
    expect(result[1]).toMatchObject({ title: "Background", page: 10 });
    expect(result[2]).toMatchObject({ title: "Conclusion", page: 20 });
  });
});
