/**
 * Generates a multi-page PDF fixture WITH an embedded outline (bookmarks).
 * Used by E2E tests for the TOC sidebar (issue #2).
 *
 * Structure:
 *   Page 1 — Cover
 *   Page 2 — Part I: Introduction
 *   Page 3 — Chapter 1: Getting Started
 *   Page 4 — Chapter 2: Core Concepts
 *   Page 5 — Part II: Advanced Topics
 *   Page 6 — Chapter 3: Deep Dive
 *   Page 7 — Chapter 4: Conclusion
 *
 * Outline:
 *   Part I: Introduction  → page 2
 *     Chapter 1: Getting Started → page 3
 *     Chapter 2: Core Concepts   → page 4
 *   Part II: Advanced Topics → page 5
 *     Chapter 3: Deep Dive    → page 6
 *     Chapter 4: Conclusion   → page 7
 *
 * Run: node scripts/generate-outline-fixture.mjs
 */
import PDFDocument from "pdfkit";
import { createWriteStream } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const outPath = resolve(__dirname, "../tests/fixtures/outline.pdf");

async function main() {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ autoFirstPage: false, bufferPages: true });
    const stream = createWriteStream(outPath);
    doc.pipe(stream);

    // Page 1: Cover
    doc.addPage({ size: "A4" });
    doc.fontSize(24).text("Outline Test Document", 50, 100);
    doc.fontSize(14).text("A fixture PDF with embedded bookmarks", 50, 140);
    doc.fontSize(11).text("7 pages — used by TOC sidebar E2E tests", 50, 170);

    // Page 2: Part I
    doc.addPage({ size: "A4" });
    doc.fontSize(22).text("Part I: Introduction", 50, 100);
    doc.fontSize(12).text("This section covers the basics.", 50, 150);

    // Page 3: Chapter 1
    doc.addPage({ size: "A4" });
    doc.fontSize(20).text("Chapter 1: Getting Started", 50, 100);
    doc.fontSize(12).text("In this chapter we cover first steps.", 50, 150);

    // Page 4: Chapter 2
    doc.addPage({ size: "A4" });
    doc.fontSize(20).text("Chapter 2: Core Concepts", 50, 100);
    doc.fontSize(12).text("Core concepts explained in detail.", 50, 150);

    // Page 5: Part II
    doc.addPage({ size: "A4" });
    doc.fontSize(22).text("Part II: Advanced Topics", 50, 100);
    doc.fontSize(12).text("Advanced material for experienced readers.", 50, 150);

    // Page 6: Chapter 3
    doc.addPage({ size: "A4" });
    doc.fontSize(20).text("Chapter 3: Deep Dive", 50, 100);
    doc.fontSize(12).text("A deep dive into advanced features.", 50, 150);

    // Page 7: Chapter 4
    doc.addPage({ size: "A4" });
    doc.fontSize(20).text("Chapter 4: Conclusion", 50, 100);
    doc.fontSize(12).text("Wrapping up what we have learned.", 50, 150);

    // Build the outline using 0-based pageNumber option
    const pages = doc._root.data.Pages.data.Kids;
    console.log("Page count in Kids:", pages.length);

    // Part I → page index 1 (page 2, 0-based)
    const partI = doc.outline.addItem("Part I: Introduction", { pageNumber: 1 });
    // Chapter 1 → page index 2 (page 3)
    partI.addItem("Chapter 1: Getting Started", { pageNumber: 2 });
    // Chapter 2 → page index 3 (page 4)
    partI.addItem("Chapter 2: Core Concepts", { pageNumber: 3 });

    // Part II → page index 4 (page 5)
    const partII = doc.outline.addItem("Part II: Advanced Topics", { pageNumber: 4 });
    // Chapter 3 → page index 5 (page 6)
    partII.addItem("Chapter 3: Deep Dive", { pageNumber: 5 });
    // Chapter 4 → page index 6 (page 7)
    partII.addItem("Chapter 4: Conclusion", { pageNumber: 6 });

    doc.end();

    stream.on("finish", () => {
      console.log(`Written: ${outPath}`);
      resolve(undefined);
    });
    stream.on("error", reject);
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
