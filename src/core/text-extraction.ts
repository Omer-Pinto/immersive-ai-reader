/**
 * text-extraction — headless, DOM-free.
 *
 * Extracts a position-LOCAL text window from a PDF document using
 * PDF.js getTextContent. Items are sorted in reading order (top-to-bottom,
 * left-to-right within each line) so the LLM receives coherent prose.
 *
 * Only the requested page window is fetched — never the whole document
 * (per ADR-0003: position-local, never whole-book).
 */
import type { PDFDocumentProxy } from "pdfjs-dist";

// ------------------------------------------------------------------
// Types
// ------------------------------------------------------------------

/** Parameters for extracting a page-window of text. */
export interface PageWindowParams {
  /** The PDF document proxy (from pdfjs-dist). */
  pdf: PDFDocumentProxy;
  /** First page of the window (1-based, inclusive). */
  startPage: number;
  /** Number of pages to include (must be >= 1). */
  numPages: number;
}

/** The result of a page-window extraction. */
export interface PageWindowText {
  /** The combined, reading-order text for the requested window. */
  text: string;
  /** The actual first page extracted (clamped to [1, totalPages]). */
  startPage: number;
  /** The actual last page extracted (clamped to totalPages). */
  endPage: number;
}

// ------------------------------------------------------------------
// Internal type — structural subset of pdfjs-dist TextItem
// ------------------------------------------------------------------

/**
 * Structural subset of the pdfjs-dist TextItem type.
 * We only care about `str` and `transform`; this avoids importing
 * the internal `TextItem` type that is not re-exported from the
 * pdfjs-dist public entry point.
 */
interface PdfTextItem {
  str: string;
  /** PDF transform matrix; index 4 = x, index 5 = y (bottom-left origin). */
  transform: number[];
}

// ------------------------------------------------------------------
// Reading-order sort
// ------------------------------------------------------------------

/**
 * Sort text items into reading order.
 *
 * PDF coordinates have y increasing upward, so larger y = higher on the page.
 * We group items into "lines" by proximity in y, then sort left-to-right within
 * each line.
 *
 * Line-grouping tolerance: items within LINE_TOLERANCE units of y are on the
 * same line. 5 pt is a safe value for typical text sizes.
 */
const LINE_TOLERANCE = 5;

function sortInReadingOrder(items: PdfTextItem[]): PdfTextItem[] {
  if (items.length === 0) return [];

  // Sort primarily by descending y (top of page first), secondarily by x.
  // transform[5] is the y coordinate, transform[4] is the x coordinate.
  const sorted = [...items].sort((a, b) => {
    const yDiff = b.transform[5]! - a.transform[5]!;
    if (Math.abs(yDiff) > LINE_TOLERANCE) return yDiff;
    return a.transform[4]! - b.transform[4]!;
  });

  return sorted;
}

// ------------------------------------------------------------------
// Extraction
// ------------------------------------------------------------------

/**
 * Extract text for a page window from `startPage` spanning `numPages` pages.
 *
 * Pages outside [1, pdf.numPages] are clamped silently.
 * Returns empty text if the clamped range is empty.
 */
export async function extractPageWindow(
  params: PageWindowParams
): Promise<PageWindowText> {
  const { pdf, startPage, numPages } = params;
  const totalPages = pdf.numPages;

  // Return empty if startPage is beyond the document
  if (startPage > totalPages) {
    return { text: "", startPage, endPage: startPage };
  }

  // Clamp range (startPage below 1 becomes 1)
  const clampedStart = Math.max(1, startPage);
  const clampedEnd = Math.min(clampedStart + numPages - 1, totalPages);

  if (clampedStart > clampedEnd) {
    return { text: "", startPage: clampedStart, endPage: clampedEnd };
  }

  const pageTexts: string[] = [];

  for (let p = clampedStart; p <= clampedEnd; p++) {
    const pdfPage = await pdf.getPage(p);
    const content = await pdfPage.getTextContent();

    // Filter to PdfTextItem only (TextMarkedContent items have no `str`).
    // We cast via unknown because the pdfjs-dist union type uses its own
    // internal TextItem definition not re-exported from the public entry.
    const textItems = content.items
      .filter((item) => "str" in item)
      .map((item) => item as unknown as PdfTextItem);

    const ordered = sortInReadingOrder(textItems);
    const pageText = ordered
      .map((item) => item.str.trim())
      .filter((s) => s.length > 0)
      .join(" ");

    if (pageText.length > 0) {
      pageTexts.push(pageText);
    }
  }

  return {
    text: pageTexts.join("\n\n"),
    startPage: clampedStart,
    endPage: clampedEnd,
  };
}
