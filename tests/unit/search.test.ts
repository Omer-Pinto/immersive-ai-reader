/**
 * Unit tests for src/core/search.ts
 *
 * Test behaviour via the public interface only — no DOM.
 *
 * Fixtures used:
 *   - paragraphs.pdf   (1 page, 4 paragraphs; contains "Alpha", "Beta", "Gamma", "Delta")
 *   - three-pages.pdf  (3 pages; page 1 contains "page 1", page 2 "page 2", page 3 "page 3")
 *
 * Covers:
 *   1. searchPdf — found query returns ordered matches with correct page numbers
 *   2. searchPdf — case-insensitivity
 *   3. searchPdf — absent query returns zero matches
 *   4. searchPdf — each match snippet contains the query text
 *   5. searchPdf — each match has a non-empty bounding box array
 *   6. searchPdf — multi-page document returns matches from the correct pages
 *   7. mapPdfRectToViewport — pure function mapping with a known viewport transform
 */

import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "fs";
import { resolve } from "path";
import * as pdfjsLib from "pdfjs-dist";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { searchPdf, searchPdfFuzzy, mapPdfRectToViewport, type SearchMatch } from "../../src/core/search.js";

// ------------------------------------------------------------------
// Fixture helpers
// ------------------------------------------------------------------

const paragraphsBytes = readFileSync(
  resolve(__dirname, "../fixtures/paragraphs.pdf")
);
const threePagesBytes = readFileSync(
  resolve(__dirname, "../fixtures/three-pages.pdf")
);

async function openParagraphs(): Promise<PDFDocumentProxy> {
  return pdfjsLib
    .getDocument({ data: new Uint8Array(paragraphsBytes) })
    .promise;
}

async function openThreePages(): Promise<PDFDocumentProxy> {
  return pdfjsLib
    .getDocument({ data: new Uint8Array(threePagesBytes) })
    .promise;
}

// ------------------------------------------------------------------
// Collect all matches (drain the async generator)
// ------------------------------------------------------------------

async function collect(
  pdf: PDFDocumentProxy,
  query: string
): Promise<SearchMatch[]> {
  const results: SearchMatch[] = [];
  for await (const match of searchPdf(pdf, query)) {
    results.push(match);
  }
  return results;
}

// ------------------------------------------------------------------
// 1. Query present → returns correct ordered matches with page numbers
// ------------------------------------------------------------------

describe("searchPdf — query found", () => {
  it("finds a query that exists on page 1 of paragraphs.pdf", async () => {
    const pdf = await openParagraphs();
    const matches = await collect(pdf, "Alpha");

    expect(matches.length).toBeGreaterThan(0);
    // All matches are on page 1 (only page in paragraphs.pdf)
    for (const m of matches) {
      expect(m.page).toBe(1);
    }
  });

  it("returns matches ordered by page number (three-pages.pdf)", async () => {
    const pdf = await openThreePages();
    // "page" appears on every page
    const matches = await collect(pdf, "content");

    expect(matches.length).toBeGreaterThanOrEqual(3);
    // Pages must be non-decreasing
    for (let i = 1; i < matches.length; i++) {
      expect(matches[i]!.page).toBeGreaterThanOrEqual(matches[i - 1]!.page);
    }
  });

  it("returns matches on the correct pages for three-pages.pdf", async () => {
    const pdf = await openThreePages();
    const matches = await collect(pdf, "page 2");

    expect(matches.length).toBeGreaterThan(0);
    // Every match must be on page 2
    for (const m of matches) {
      expect(m.page).toBe(2);
    }
  });
});

// ------------------------------------------------------------------
// 2. Case-insensitivity
// ------------------------------------------------------------------

describe("searchPdf — case-insensitive", () => {
  it("finds 'alpha' (lower) when text has 'Alpha' (mixed)", async () => {
    const pdf = await openParagraphs();
    const lower = await collect(pdf, "alpha");
    const upper = await collect(pdf, "Alpha");

    expect(lower.length).toBeGreaterThan(0);
    expect(lower.length).toBe(upper.length);
  });

  it("finds 'CONTENT' (upper) matching lower-case 'content'", async () => {
    const pdf = await openThreePages();
    const matches = await collect(pdf, "CONTENT");
    expect(matches.length).toBeGreaterThan(0);
  });
});

// ------------------------------------------------------------------
// 3. Query absent → zero matches
// ------------------------------------------------------------------

describe("searchPdf — query not found", () => {
  it("returns zero matches for a query that does not exist", async () => {
    const pdf = await openParagraphs();
    const matches = await collect(pdf, "xyzzy_nonexistent_99");
    expect(matches).toHaveLength(0);
  });
});

// ------------------------------------------------------------------
// 4. Snippet contains the query
// ------------------------------------------------------------------

describe("searchPdf — snippet quality", () => {
  it("each match snippet contains the query text (case-insensitive)", async () => {
    const pdf = await openParagraphs();
    const matches = await collect(pdf, "Beta");

    expect(matches.length).toBeGreaterThan(0);
    for (const m of matches) {
      expect(m.snippet.toLowerCase()).toContain("beta");
    }
  });
});

// ------------------------------------------------------------------
// 5. Non-empty bounding boxes
// ------------------------------------------------------------------

describe("searchPdf — bounding boxes", () => {
  it("each match has at least one bounding box entry", async () => {
    const pdf = await openParagraphs();
    const matches = await collect(pdf, "Gamma");

    expect(matches.length).toBeGreaterThan(0);
    for (const m of matches) {
      expect(m.rects.length).toBeGreaterThan(0);
    }
  });

  it("each bounding box has finite numeric x, y, width, height", async () => {
    const pdf = await openParagraphs();
    const matches = await collect(pdf, "Delta");

    for (const m of matches) {
      for (const rect of m.rects) {
        expect(isFinite(rect.x)).toBe(true);
        expect(isFinite(rect.y)).toBe(true);
        expect(isFinite(rect.width)).toBe(true);
        expect(isFinite(rect.height)).toBe(true);
      }
    }
  });
});

// ------------------------------------------------------------------
// 6. Multi-page: matches land on the right page
// ------------------------------------------------------------------

describe("searchPdf — multi-page correctness", () => {
  it("page 3 match has page:3", async () => {
    const pdf = await openThreePages();
    const matches = await collect(pdf, "page 3");
    const page3 = matches.filter((m) => m.page === 3);
    expect(page3.length).toBeGreaterThan(0);
  });

  it("finds no match for page 1 content on page 2", async () => {
    const pdf = await openThreePages();
    // "page 1" should only appear on page 1
    const matches = await collect(pdf, "page 1");
    expect(matches.every((m) => m.page === 1)).toBe(true);
  });
});

// ------------------------------------------------------------------
// 7. mapPdfRectToViewport — pure coordinate mapping function
// ------------------------------------------------------------------

describe("mapPdfRectToViewport — coordinate mapping", () => {
  /**
   * The viewport transform for scale=1.5, standard A4 (h=842):
   *   transform = [1.5, 0, 0, -1.5, 0, 1263]  (1263 = 842 * 1.5)
   *
   * convertToViewportRectangle([x1,y1,x2,y2]) uses:
   *   vx = transform[0]*x + transform[2]*y + transform[4]
   *   vy = transform[1]*x + transform[3]*y + transform[5]
   *
   * For point (50, 780):
   *   vx = 1.5 * 50 + 0 * 780 + 0 = 75
   *   vy = 0 * 50 + (-1.5) * 780 + 1263 = -1170 + 1263 = 93
   *
   * For point (288, 768):
   *   vx = 1.5 * 288 = 432
   *   vy = -1.5 * 768 + 1263 = -1152 + 1263 = 111
   *
   * convertToViewportRectangle returns [minX, minY, maxX, maxY]
   * so the result is [75, 93, 432, 111]
   * Our CssRect: x=75, y=93, width=357, height=18
   */
  it("maps a known PDF rect to viewport CSS rect at scale 1.5", () => {
    // Simulate the viewport transform for scale=1.5, pageHeight=842
    // transform = [sx, 0, 0, -sy, offsetX, offsetY] = [1.5, 0, 0, -1.5, 0, 1263]
    const transform = [1.5, 0, 0, -1.5, 0, 1263] as [
      number,
      number,
      number,
      number,
      number,
      number,
    ];

    // PDF item at y=780, height=12 → bottom-left origin means bottom=780-12=768
    // pdfRect = [x1, y1, x2, y2] where y1 < y2 (bottom first)
    const pdfRect: [number, number, number, number] = [50, 768, 288, 780];

    const result = mapPdfRectToViewport(pdfRect, transform);

    // x = 75, width = 357
    expect(result.x).toBeCloseTo(75, 1);
    expect(result.width).toBeCloseTo(357, 1);
    // y should be 93, height 18
    expect(result.y).toBeCloseTo(93, 1);
    expect(result.height).toBeCloseTo(18, 1);
  });

  it("maps a rect at the bottom of the page correctly", () => {
    // transform for scale=1.5, A4
    const transform = [1.5, 0, 0, -1.5, 0, 1263] as [
      number,
      number,
      number,
      number,
      number,
      number,
    ];
    // A point at PDF y=0 (page bottom) should map to viewport y=1263 (canvas bottom)
    const pdfRect: [number, number, number, number] = [0, 0, 100, 12];
    const result = mapPdfRectToViewport(pdfRect, transform);

    // x=0, width=150
    expect(result.x).toBeCloseTo(0, 1);
    expect(result.width).toBeCloseTo(150, 1);
    // y should be near top of that row
    expect(result.y).toBeGreaterThan(0);
  });
});

// ------------------------------------------------------------------
// 8. Caching: re-searching is fast (text is cached, getTextContent called once)
// ------------------------------------------------------------------

describe("searchPdf — caching", () => {
  it("calling searchPdf twice with the same pdf does not call getTextContent more than numPages times in total", async () => {
    const pdf = await openParagraphs();

    // Spy on the page's getTextContent
    const originalGetPage = pdf.getPage.bind(pdf);
    let getTextContentCallCount = 0;

    vi.spyOn(pdf, "getPage").mockImplementation(async (n) => {
      const page = await originalGetPage(n);
      const originalGetTextContent = page.getTextContent.bind(page);
      const spied = vi
        .spyOn(page, "getTextContent")
        .mockImplementation(async (...args) => {
          getTextContentCallCount++;
          return originalGetTextContent(...args);
        });
      spied; // suppress unused warning
      return page;
    });

    // First search
    await collect(pdf, "Alpha");
    const firstCount = getTextContentCallCount;

    // Second search — text should be cached; getTextContent should NOT be called again
    await collect(pdf, "Beta");
    const secondCount = getTextContentCallCount;

    // First run calls once per page (1 page in paragraphs.pdf)
    expect(firstCount).toBe(1);
    // Second run: cached — no additional getTextContent calls
    expect(secondCount).toBe(1);
  });
});

// ------------------------------------------------------------------
// 9. searchPdfFuzzy — core correctness tests (Issue #25 fix)
// ------------------------------------------------------------------

async function collectFuzzy(
  pdf: PDFDocumentProxy,
  query: string
): Promise<SearchMatch[]> {
  const results: SearchMatch[] = [];
  for await (const match of searchPdfFuzzy(pdf, query)) {
    results.push(match);
  }
  return results;
}

describe("searchPdfFuzzy — typo tolerance", () => {
  it("finds 'Alpha' when querying the misspelled 'Alph' (partial)", async () => {
    const pdf = await openParagraphs();
    const matches = await collectFuzzy(pdf, "Alph");
    // Should find the passage containing Alpha
    expect(matches.length).toBeGreaterThan(0);
    const hasAlpha = matches.some((m) => m.snippet.toLowerCase().includes("alpha"));
    expect(hasAlpha).toBe(true);
  });

  it("finds 'Beta' when querying misspelled 'Betta'", async () => {
    const pdf = await openParagraphs();
    const matches = await collectFuzzy(pdf, "Betta");
    expect(matches.length).toBeGreaterThan(0);
    const hasBeta = matches.some((m) => m.snippet.toLowerCase().includes("beta"));
    expect(hasBeta).toBe(true);
  });
});

describe("searchPdfFuzzy — nonsense query returns no results", () => {
  it("returns zero or very few matches for a random nonsense query 'zzzqqq'", async () => {
    const pdf = await openParagraphs();
    const matches = await collectFuzzy(pdf, "zzzqqq");
    // A nonsense query should return nothing meaningful
    expect(matches.length).toBe(0);
  });

  it("returns zero matches for 'xyzzy_nonexistent_999'", async () => {
    const pdf = await openThreePages();
    const matches = await collectFuzzy(pdf, "xyzzy_nonexistent_999");
    expect(matches.length).toBe(0);
  });
});

describe("searchPdfFuzzy — different queries return different results", () => {
  it("results for 'Alph' differ from results for 'Delt'", async () => {
    const pdf = await openParagraphs();
    const alphaMatches = await collectFuzzy(pdf, "Alph");
    const deltaMatches = await collectFuzzy(pdf, "Delt");

    // Both should find something
    expect(alphaMatches.length).toBeGreaterThan(0);
    expect(deltaMatches.length).toBeGreaterThan(0);

    // The snippets should not be identical sets — they should differ
    const alphaSnippets = alphaMatches.map((m) => m.snippet).sort().join("|");
    const deltaSnippets = deltaMatches.map((m) => m.snippet).sort().join("|");
    expect(alphaSnippets).not.toBe(deltaSnippets);
  });
});

describe("searchPdfFuzzy — empty query returns nothing", () => {
  it("returns zero matches for an empty string", async () => {
    const pdf = await openParagraphs();
    const matches = await collectFuzzy(pdf, "");
    expect(matches.length).toBe(0);
  });

  it("returns zero matches for whitespace-only query", async () => {
    const pdf = await openParagraphs();
    const matches = await collectFuzzy(pdf, "   ");
    expect(matches.length).toBe(0);
  });
});
