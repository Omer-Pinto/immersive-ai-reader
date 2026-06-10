/**
 * PDF outline parser — deterministic, NO LLM (per ADR-0003).
 *
 * Given a PDFDocumentProxy, reads the embedded outline (bookmarks/TOC)
 * and resolves each entry's destination to a 1-based page number.
 *
 * Destination resolution strategy:
 *   - If dest is a string: call pdf.getDestination(dest) to get the
 *     dest array, then resolve its first element (a RefProxy) via
 *     pdf.getPageIndex(ref) + 1.
 *   - If dest is already an Array: use its first element directly as
 *     a RefProxy, then call pdf.getPageIndex(ref) + 1.
 *   - If dest is null, or the array is empty, or getPageIndex throws,
 *     page is set to null (entry is non-navigable but still shown).
 *
 * The tree is returned recursively — each node's `items` in the raw
 * outline becomes `children` in the returned tree.
 */
import type { PDFDocumentProxy } from "pdfjs-dist";

// ------------------------------------------------------------------
// Public types
// ------------------------------------------------------------------

/** A single node in the resolved TOC tree. */
export interface OutlineNode {
  /** Display title from the PDF outline. */
  readonly title: string;
  /**
   * 1-based page number this entry jumps to, or null if the
   * destination could not be resolved.
   */
  readonly page: number | null;
  /** Direct children of this node (may be empty). */
  readonly children: OutlineNode[];
}

// ------------------------------------------------------------------
// Internal type for the raw outline shape from PDF.js
// ------------------------------------------------------------------

interface RawOutlineItem {
  title: string;
  dest: string | Array<unknown> | null;
  items: RawOutlineItem[];
  [key: string]: unknown;
}

// ------------------------------------------------------------------
// Destination resolution helpers
// ------------------------------------------------------------------

/**
 * Given a raw dest value (string | Array | null), resolve it to a
 * 1-based page number.  Returns null if resolution fails.
 */
async function resolveDestToPage(
  pdf: PDFDocumentProxy,
  dest: string | Array<unknown> | null
): Promise<number | null> {
  if (dest === null) return null;

  let destArray: Array<unknown>;

  if (typeof dest === "string") {
    // Named destination — look it up
    const resolved = await pdf.getDestination(dest);
    if (!resolved || resolved.length === 0) return null;
    destArray = resolved;
  } else {
    // Inline array destination
    if (dest.length === 0) return null;
    destArray = dest;
  }

  // The first element of a dest array is the page reference (RefProxy).
  const ref = destArray[0];
  if (
    ref === null ||
    ref === undefined ||
    typeof ref !== "object" ||
    typeof (ref as Record<string, unknown>)["num"] !== "number"
  ) {
    return null;
  }

  try {
    // getPageIndex returns a 0-based index; convert to 1-based.
    const zeroBasedIndex = await pdf.getPageIndex(
      ref as Parameters<PDFDocumentProxy["getPageIndex"]>[0]
    );
    return zeroBasedIndex + 1;
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------
// Recursive tree builder
// ------------------------------------------------------------------

async function buildTree(
  pdf: PDFDocumentProxy,
  items: RawOutlineItem[]
): Promise<OutlineNode[]> {
  const nodes: OutlineNode[] = [];

  for (const item of items) {
    const page = await resolveDestToPage(pdf, item.dest);

    const children =
      item.items.length > 0 ? await buildTree(pdf, item.items) : [];

    nodes.push({ title: item.title, page, children });
  }

  return nodes;
}

// ------------------------------------------------------------------
// Public API
// ------------------------------------------------------------------

/**
 * Parse the PDF's embedded outline into a resolved tree of
 * {@link OutlineNode} objects.
 *
 * Returns an empty array if the PDF has no outline — never throws.
 * Spends zero LLM/network tokens (ADR-0003).
 */
export async function parseOutline(pdf: PDFDocumentProxy): Promise<OutlineNode[]> {
  const raw = await pdf.getOutline();
  if (!raw || raw.length === 0) return [];

  return buildTree(pdf, raw as RawOutlineItem[]);
}
