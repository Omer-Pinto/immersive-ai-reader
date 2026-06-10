/**
 * One-off script: generates a small 3-page PDF fixture for tests.
 * Run: node scripts/generate-fixture.mjs
 */
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import { writeFileSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));

async function main() {
  const pdfDoc = await PDFDocument.create();
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);

  for (let i = 1; i <= 3; i++) {
    const page = pdfDoc.addPage([595, 842]); // A4
    page.drawText(`Page ${i} of 3 — Immersive AI Reader Companion fixture`, {
      x: 50,
      y: 780,
      size: 16,
      font,
      color: rgb(0, 0, 0),
    });
    page.drawText(`This is test content on page ${i}.`, {
      x: 50,
      y: 740,
      size: 12,
      font,
      color: rgb(0.2, 0.2, 0.2),
    });
  }

  const bytes = await pdfDoc.save();
  const outPath = resolve(__dirname, "../tests/fixtures/three-pages.pdf");
  writeFileSync(outPath, bytes);
  console.log(`Written: ${outPath} (${bytes.length} bytes)`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
