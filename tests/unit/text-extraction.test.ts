/**
 * Unit tests for src/core/text-extraction.ts
 *
 * Uses the committed three-pages.pdf fixture (3 pages, known text content).
 *
 * Tests that:
 *   - extractPageWindow returns the correct text in reading order
 *   - Page ranges are clamped to the document bounds
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { resolve } from "path";
import * as pdfjsLib from "pdfjs-dist";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { extractPageWindow } from "../../src/core/text-extraction.js";

const fixturePath = resolve(__dirname, "../fixtures/three-pages.pdf");
const fixtureBytes = readFileSync(fixturePath);

/** Helper: open the fixture PDF and return the document proxy. */
async function openFixture(): Promise<PDFDocumentProxy> {
  const pdf = await pdfjsLib.getDocument({
    data: new Uint8Array(fixtureBytes),
  }).promise;
  return pdf;
}

// ------------------------------------------------------------------
// Slice 1 — single-page window
// ------------------------------------------------------------------

describe("extractPageWindow — single page", () => {
  it("returns text for page 1 containing the page-1 fixture content", async () => {
    const pdf = await openFixture();
    const result = await extractPageWindow({ pdf, startPage: 1, numPages: 1 });

    expect(result.startPage).toBe(1);
    expect(result.endPage).toBe(1);
    // The fixture draws two lines on each page; both must appear
    expect(result.text).toContain("Page 1 of 3");
    expect(result.text).toContain("This is test content on page 1.");
  });

  it("returns text for page 2 containing page-2 content and NOT page-1 content", async () => {
    const pdf = await openFixture();
    const result = await extractPageWindow({ pdf, startPage: 2, numPages: 1 });

    expect(result.startPage).toBe(2);
    expect(result.endPage).toBe(2);
    expect(result.text).toContain("Page 2 of 3");
    expect(result.text).toContain("This is test content on page 2.");
    expect(result.text).not.toContain("page 1");
  });
});

// ------------------------------------------------------------------
// Slice 2 — multi-page window
// ------------------------------------------------------------------

describe("extractPageWindow — multi-page window", () => {
  it("returns combined text for pages 1–2 in reading order (p1 before p2)", async () => {
    const pdf = await openFixture();
    const result = await extractPageWindow({ pdf, startPage: 1, numPages: 2 });

    expect(result.startPage).toBe(1);
    expect(result.endPage).toBe(2);
    expect(result.text).toContain("page 1");
    expect(result.text).toContain("page 2");

    // Page 1 text must appear before page 2 text
    const idx1 = result.text.indexOf("page 1");
    const idx2 = result.text.indexOf("page 2");
    expect(idx1).toBeLessThan(idx2);
  });

  it("returns all three pages when numPages=3 from page 1", async () => {
    const pdf = await openFixture();
    const result = await extractPageWindow({ pdf, startPage: 1, numPages: 3 });

    expect(result.startPage).toBe(1);
    expect(result.endPage).toBe(3);
    expect(result.text).toContain("page 1");
    expect(result.text).toContain("page 2");
    expect(result.text).toContain("page 3");
  });
});

// ------------------------------------------------------------------
// Slice 3 — boundary / clamping behaviour
// ------------------------------------------------------------------

describe("extractPageWindow — clamping", () => {
  it("clamps numPages that extends past the last page", async () => {
    const pdf = await openFixture();
    // startPage=2, numPages=10 — should deliver pages 2–3 only
    const result = await extractPageWindow({ pdf, startPage: 2, numPages: 10 });

    expect(result.startPage).toBe(2);
    expect(result.endPage).toBe(3);
    expect(result.text).toContain("page 2");
    expect(result.text).toContain("page 3");
    expect(result.text).not.toContain("page 1");
  });

  it("clamps startPage below 1 to page 1", async () => {
    const pdf = await openFixture();
    const result = await extractPageWindow({
      pdf,
      startPage: -5,
      numPages: 1,
    });

    expect(result.startPage).toBe(1);
    expect(result.endPage).toBe(1);
    expect(result.text).toContain("page 1");
  });

  it("returns empty text when startPage is beyond the last page", async () => {
    const pdf = await openFixture();
    const result = await extractPageWindow({
      pdf,
      startPage: 99,
      numPages: 2,
    });

    expect(result.text).toBe("");
  });
});
