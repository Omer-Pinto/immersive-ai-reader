/**
 * Sanity test: verify the outline.pdf fixture actually has an embedded
 * outline readable by PDF.js (no mocks — uses the real fixture file).
 *
 * This is a unit test because it runs in Node via the PDF.js legacy build.
 * It is separate from the main outline.test.ts which uses mocked docs.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { resolve } from "path";
import * as pdfjsLib from "pdfjs-dist";
import { parseOutline } from "../../src/core/outline.js";

const fixturePath = resolve(__dirname, "../fixtures/outline.pdf");

describe("outline.pdf fixture sanity check", () => {
  it("has an embedded outline parseable by parseOutline", async () => {
    const bytes = new Uint8Array(readFileSync(fixturePath));
    const pdf = await pdfjsLib.getDocument({ data: bytes }).promise;

    const outline = await parseOutline(pdf);

    expect(outline.length).toBeGreaterThan(0);

    // Part I should be at page 2
    const partI = outline.find((n) => n.title === "Part I: Introduction");
    expect(partI).toBeDefined();
    expect(partI!.page).toBe(2);

    // Part I should have 2 children
    expect(partI!.children).toHaveLength(2);
    expect(partI!.children[0]).toMatchObject({ title: "Chapter 1: Getting Started", page: 3 });
    expect(partI!.children[1]).toMatchObject({ title: "Chapter 2: Core Concepts", page: 4 });

    // Part II should be at page 5
    const partII = outline.find((n) => n.title === "Part II: Advanced Topics");
    expect(partII).toBeDefined();
    expect(partII!.page).toBe(5);
    expect(partII!.children[0]).toMatchObject({ title: "Chapter 3: Deep Dive", page: 6 });
    expect(partII!.children[1]).toMatchObject({ title: "Chapter 4: Conclusion", page: 7 });
  });
});
