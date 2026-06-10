/**
 * Generates a 1-page PDF with 4 distinct paragraphs spaced far apart.
 * Used by tests/unit/text-extraction.test.ts to test extractParagraphWindow.
 *
 * Each paragraph has 2 lines close together; paragraphs are separated by
 * a large y gap (>30pt) so the heuristic segmenter groups them correctly.
 *
 * Run: node scripts/generate-paragraph-fixture.mjs
 */
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import { writeFileSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));

async function main() {
  const pdfDoc = await PDFDocument.create();
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const page = pdfDoc.addPage([595, 842]); // A4

  // Paragraph 1 — y 780, 766
  page.drawText("Paragraph one, line one. Alpha content here.", {
    x: 50, y: 780, size: 12, font, color: rgb(0, 0, 0),
  });
  page.drawText("Paragraph one, line two. More alpha content.", {
    x: 50, y: 766, size: 12, font, color: rgb(0, 0, 0),
  });

  // Paragraph 2 — y 720, 706  (gap ~46pt from para 1)
  page.drawText("Paragraph two, line one. Beta content here.", {
    x: 50, y: 720, size: 12, font, color: rgb(0, 0, 0),
  });
  page.drawText("Paragraph two, line two. More beta content.", {
    x: 50, y: 706, size: 12, font, color: rgb(0, 0, 0),
  });

  // Paragraph 3 — y 660, 646  (gap ~46pt from para 2)
  page.drawText("Paragraph three, line one. Gamma content here.", {
    x: 50, y: 660, size: 12, font, color: rgb(0, 0, 0),
  });
  page.drawText("Paragraph three, line two. More gamma content.", {
    x: 50, y: 646, size: 12, font, color: rgb(0, 0, 0),
  });

  // Paragraph 4 — y 600, 586  (gap ~46pt from para 3)
  page.drawText("Paragraph four, line one. Delta content here.", {
    x: 50, y: 600, size: 12, font, color: rgb(0, 0, 0),
  });
  page.drawText("Paragraph four, line two. More delta content.", {
    x: 50, y: 586, size: 12, font, color: rgb(0, 0, 0),
  });

  const bytes = await pdfDoc.save();
  const outPath = resolve(__dirname, "../tests/fixtures/paragraphs.pdf");
  writeFileSync(outPath, bytes);
  console.log(`Written: ${outPath} (${bytes.length} bytes)`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
