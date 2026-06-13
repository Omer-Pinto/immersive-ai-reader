/**
 * search.ts — headless, DOM-free full-text search over a PDF document.
 *
 * Deterministic: no LLM (ADR-0003).
 * Vanilla TS only (ADR-0007).
 *
 * Responsibilities:
 *   - Scan all pages via getTextContent (same API as text-extraction.ts)
 *   - Return matches as an async generator so the caller can yield between
 *     pages and stay responsive even on large documents
 *   - Cache extracted text per PDFDocumentProxy instance so re-searching
 *     is fast (the WeakMap key is the proxy itself — GC-safe)
 *   - Expose mapPdfRectToViewport as a pure function for the highlight layer
 *   - Issue #25: expose searchPdfFuzzy() which uses Fuse.js to tolerate
 *     typos/partial matches; the search-bar falls back to it when exact
 *     search finds nothing.
 *
 * Matching strategy (exact):
 *   Each page's text items are concatenated (in the order PDF.js returns them).
 *   We search the concatenated string for the query; each occurrence is mapped
 *   back to the text item(s) that overlap the match byte range.
 *
 *   Cross-item matches (query spanning two consecutive items) are NOT supported
 *   in v1 — matching is within a page's concatenated text but individual item
 *   boundaries determine the bounding box. This is intentional and acceptable
 *   for the vast majority of technical book queries (single words or short
 *   phrases). A multi-item span deviation is noted in the delivery report.
 *
 * Matching strategy (fuzzy, Issue #25):
 *   Fuse.js is run over the set of text items on each page. Each item is a
 *   "document" with a `str` field. Fuse scores each item and those above the
 *   threshold are returned as matches (with the item's bounding box). This
 *   enables typo-tolerance and partial-word matching without requiring a
 *   separate index build step. Fuzzy results are sorted by Fuse score
 *   (best first) across all pages.
 */
import type { PDFDocumentProxy } from "pdfjs-dist";
import Fuse from "fuse.js";

// ------------------------------------------------------------------
// Public types
// ------------------------------------------------------------------

/**
 * A PDF-space bounding rectangle for a text item.
 * x, y, width, height — all in PDF user units (points, bottom-left origin
 * BEFORE viewport transform).
 */
export interface PdfRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/**
 * A CSS-space rectangle after viewport mapping — used to position highlight
 * overlays on the rendered canvas.
 */
export interface CssRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/**
 * A single search match within a PDF document.
 */
export interface SearchMatch {
  /** 1-based page number. */
  readonly page: number;
  /** Context text surrounding the match (includes the matched text). */
  readonly snippet: string;
  /** PDF-space bounding boxes for the item(s) that contain the match. */
  readonly rects: readonly PdfRect[];
}

// ------------------------------------------------------------------
// Internal types
// ------------------------------------------------------------------

/** Structural subset of the pdfjs TextItem we actually need (avoids name collision with pdfjs's own TextItem type). */
interface PdfTextItem {
  str: string;
  /** PDF transform matrix [a,b,c,d,e,f]; e=x, f=y (bottom-left origin). */
  transform: number[];
  /** Width of the text item in PDF user units. */
  width: number;
  /** Height (font size approximation) in PDF user units. */
  height: number;
}

/** Parsed representation of a single page for search purposes. */
interface PageCache {
  /** Concatenated text string (spaces inserted between items). */
  text: string;
  /**
   * Offsets mapping character positions in `text` back to items.
   * Each entry: start char index (inclusive) and end char index (exclusive)
   * in `text` for the corresponding item.
   */
  spans: Array<{ start: number; end: number; item: PdfTextItem }>;
}

// ------------------------------------------------------------------
// Per-document cache (WeakMap keyed on PDFDocumentProxy instance)
// ------------------------------------------------------------------

const docCache = new WeakMap<PDFDocumentProxy, Map<number, PageCache>>();

function getPageMap(pdf: PDFDocumentProxy): Map<number, PageCache> {
  let m = docCache.get(pdf);
  if (!m) {
    m = new Map<number, PageCache>();
    docCache.set(pdf, m);
  }
  return m;
}

// ------------------------------------------------------------------
// Page text extraction + caching
// ------------------------------------------------------------------

async function extractPageCache(
  pdf: PDFDocumentProxy,
  pageNum: number
): Promise<PageCache> {
  const pageMap = getPageMap(pdf);
  const cached = pageMap.get(pageNum);
  if (cached) return cached;

  const pdfPage = await pdf.getPage(pageNum);
  const content = await pdfPage.getTextContent();

  const items: PdfTextItem[] = content.items
    .filter((it) => "str" in it && "transform" in it)
    .map((it) => it as unknown as PdfTextItem);

  // Build the concatenated text and span map.
  let text = "";
  const spans: PageCache["spans"] = [];

  for (const item of items) {
    if (!item.str) continue;
    const start = text.length;
    text += item.str;
    const end = text.length;
    spans.push({ start, end, item });
    // Separate items with a space so that words at item boundaries don't merge.
    text += " ";
  }

  const cache: PageCache = { text, spans };
  pageMap.set(pageNum, cache);
  return cache;
}

// ------------------------------------------------------------------
// Snippet builder
// ------------------------------------------------------------------

const SNIPPET_CONTEXT = 40; // characters on each side

function buildSnippet(text: string, matchStart: number, matchEnd: number): string {
  const from = Math.max(0, matchStart - SNIPPET_CONTEXT);
  const to = Math.min(text.length, matchEnd + SNIPPET_CONTEXT);
  let snippet = text.slice(from, to);
  if (from > 0) snippet = "…" + snippet;
  if (to < text.length) snippet = snippet + "…";
  return snippet;
}

// ------------------------------------------------------------------
// Bounding box helpers
// ------------------------------------------------------------------

/**
 * Build a PdfRect for the slice of a TextItem that falls inside the match.
 *
 * PDF.js TextItem transform: [a, b, c, d, tx, ty]
 * For non-rotated text: a = fontScaleX, d = fontScaleY, tx = x, ty = y (baseline).
 *
 * The bounding box bottom is ty (baseline ≈ bottom of line).
 * The bounding box top is ty + height (where height = item.height from PDF.js).
 *
 * `localStart`/`localEnd` are character offsets *within* item.str. We approximate
 * each glyph as item.width / item.str.length wide so a single-word match inside a
 * long line (e.g. a TOC leader line) highlights just the word, not the whole line.
 */
function itemToPdfRect(
  item: PdfTextItem,
  localStart: number,
  localEnd: number
): PdfRect {
  const tx = item.transform[4] ?? 0;
  const ty = item.transform[5] ?? 0;
  const len = item.str.length;
  const h = item.height;

  // Fall back to the full item width when we can't compute a per-glyph slice.
  if (len <= 0 || !isFinite(item.width)) {
    return { x: tx, y: ty, width: item.width, height: h };
  }

  const clampedStart = Math.max(0, Math.min(localStart, len));
  const clampedEnd = Math.max(clampedStart, Math.min(localEnd, len));
  const perChar = item.width / len;
  const x = tx + clampedStart * perChar;
  const width = (clampedEnd - clampedStart) * perChar;

  return { x, y: ty, width, height: h };
}

/**
 * Find all TextItems that overlap the character range [matchStart, matchEnd)
 * in the page's concatenated text, and return a tight bounding rect for the
 * matched portion of each (not the whole text item).
 */
function rectsForMatch(
  cache: PageCache,
  matchStart: number,
  matchEnd: number
): PdfRect[] {
  const rects: PdfRect[] = [];
  for (const span of cache.spans) {
    // Overlap: span.start < matchEnd && span.end > matchStart
    if (span.start < matchEnd && span.end > matchStart) {
      // Translate the global match range into offsets within this item's str.
      const localStart = Math.max(matchStart, span.start) - span.start;
      const localEnd = Math.min(matchEnd, span.end) - span.start;
      rects.push(itemToPdfRect(span.item, localStart, localEnd));
    }
  }
  return rects;
}

// ------------------------------------------------------------------
// Main search function
// ------------------------------------------------------------------

/**
 * Search a PDF document for all occurrences of `query` (case-insensitive).
 *
 * Returns an async generator that yields SearchMatch objects in page order.
 * The generator yields after each page so the caller can display partial
 * results and remain responsive on long documents.
 *
 * Text is cached per PDFDocumentProxy instance — re-searching the same PDF
 * does not re-call getTextContent.
 */
export async function* searchPdf(
  pdf: PDFDocumentProxy,
  query: string
): AsyncGenerator<SearchMatch> {
  if (!query.trim()) return;

  const lowerQuery = query.toLowerCase();

  for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
    const cache = await extractPageCache(pdf, pageNum);
    const lowerText = cache.text.toLowerCase();

    let searchFrom = 0;
    while (true) {
      const idx = lowerText.indexOf(lowerQuery, searchFrom);
      if (idx === -1) break;

      const matchEnd = idx + lowerQuery.length;
      const snippet = buildSnippet(cache.text, idx, matchEnd);
      const rects = rectsForMatch(cache, idx, matchEnd);

      yield { page: pageNum, snippet, rects };

      searchFrom = idx + 1;
    }

    // No artificial per-page delay: awaiting getTextContent already yields to
    // the event loop, and a setTimeout(0) per page added seconds of latency on
    // a 600+ page book. The caller jumps to the first match as soon as it
    // arrives, so the full scan can finish in the background.
  }
}

// ------------------------------------------------------------------
// Fuzzy search (Issue #25)
// ------------------------------------------------------------------

/**
 * Fuse.js score threshold for a word-token match to be kept.
 * Fuse scores run from 0 (perfect) to 1 (no match). 0.25 allows
 * 1-2 character typos in a word while rejecting poor matches that
 * caused the old 0.45 threshold to return constant/garbage results.
 */
const FUZZY_SCORE_THRESHOLD = 0.25;

/** Maximum matches returned from a fuzzy search (to keep results useful). */
const FUZZY_MAX_RESULTS = 50;

/**
 * Split a string into unique lowercase words (3+ characters) for token indexing.
 * Short words (≤2 chars) are excluded to reduce noise.
 */
function tokenize(text: string): string[] {
  return Array.from(
    new Set(
      text
        .toLowerCase()
        .split(/\W+/)
        .filter((w) => w.length >= 3)
    )
  );
}

/**
 * Fuzzy search over a PDF document using Fuse.js.
 *
 * Strategy (fixed from the broken per-item approach):
 *   1. Extract the unique word tokens from each page's full text.
 *   2. Build a Fuse index over those word tokens.
 *   3. For each query word, find token matches whose Fuse score is ≤
 *      FUZZY_SCORE_THRESHOLD (tight enough to reject noise, permissive
 *      enough for 1-2 character typos).
 *   4. Map matched tokens back to the text items (spans) that contain them.
 *   5. Collect all candidate (page, spanIdx, bestScore) tuples across the
 *      whole document, then sort globally by score (best first) before
 *      yielding — so results are relevance-ordered, not page-ordered.
 *
 * This approach prevents the "constant results" bug: a nonsense query like
 * "zzzqqq" produces no token matches (score > threshold for every word), and
 * a typo like "tranformer" matches "transformer" specifically rather than
 * surfacing the same first-page items on every query.
 *
 * Use this as a fallback when searchPdf() finds zero exact matches — the
 * search-bar calls it automatically when the exact scan returns nothing.
 */
export async function* searchPdfFuzzy(
  pdf: PDFDocumentProxy,
  query: string
): AsyncGenerator<SearchMatch> {
  if (!query.trim()) return;

  // Split the query into individual words so multi-word queries like
  // "tranformer archteture" each get their own fuzzy match pass.
  const queryWords = query
    .toLowerCase()
    .split(/\W+/)
    .filter((w) => w.length >= 2);

  if (queryWords.length === 0) return;

  // Collect all candidate matches across the whole document as
  // { page, spanIdx, score } tuples, then sort globally by score.
  interface Candidate {
    page: number;
    spanIdx: number;
    score: number;
  }
  const candidates: Candidate[] = [];

  for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
    const cache = await extractPageCache(pdf, pageNum);
    if (cache.spans.length === 0) continue;

    // Build a deduplicated word-token list from this page's full text.
    // Each token records which spans contain it so we can map back.
    const tokens = tokenize(cache.text);
    if (tokens.length === 0) continue;

    // Fuse index over the token strings (one entry per unique word).
    const fuseItems = tokens.map((word) => ({ word }));
    const fuse = new Fuse(fuseItems, {
      keys: ["word"],
      includeScore: true,
      // Tight threshold: only genuine typos (1-2 edits), not arbitrary noise.
      threshold: FUZZY_SCORE_THRESHOLD,
      // Require at least 3 chars so very short words don't over-match.
      minMatchCharLength: Math.max(2, Math.min(queryWords[0]!.length, 3)),
      // ignoreLocation: false (default) — positional matching within the
      // short token strings is irrelevant, but we leave it false because
      // each token IS its full string (location is always 0).
      ignoreLocation: true,
    });

    // For each query word, find which page-tokens it fuzzy-matches.
    const matchedWords = new Set<string>();
    let bestScoreForPage = 1; // track the best (lowest) score on this page

    for (const qWord of queryWords) {
      const results = fuse.search(qWord);
      for (const r of results) {
        if ((r.score ?? 1) <= FUZZY_SCORE_THRESHOLD) {
          matchedWords.add(r.item.word);
          if ((r.score ?? 1) < bestScoreForPage) {
            bestScoreForPage = r.score ?? 1;
          }
        }
      }
    }

    if (matchedWords.size === 0) continue;

    // Map matched tokens back to spans: a span qualifies if any of its
    // words appears in matchedWords.
    for (let spanIdx = 0; spanIdx < cache.spans.length; spanIdx++) {
      const span = cache.spans[spanIdx]!;
      const itemWords = tokenize(span.item.str);
      const hit = itemWords.some((w) => matchedWords.has(w));
      if (hit) {
        candidates.push({ page: pageNum, spanIdx, score: bestScoreForPage });
      }
    }
  }

  if (candidates.length === 0) return;

  // Global sort by score ascending (best match first), with page as
  // tie-breaker so adjacent results on the same page stay together.
  candidates.sort((a, b) => {
    const ds = a.score - b.score;
    return ds !== 0 ? ds : a.page - b.page;
  });

  // Deduplicate: same (page, spanIdx) can appear if multiple query words matched.
  const seen = new Set<string>();
  let totalYielded = 0;

  for (const { page, spanIdx } of candidates) {
    if (totalYielded >= FUZZY_MAX_RESULTS) break;

    const key = `${page}:${spanIdx}`;
    if (seen.has(key)) continue;
    seen.add(key);

    // Retrieve the cached page data.
    const cache = await extractPageCache(pdf, page);
    const span = cache.spans[spanIdx];
    if (!span) continue;

    const snippet = buildSnippet(cache.text, span.start, span.end);
    const rect = itemToPdfRect(span.item, 0, span.item.str.length);

    yield {
      page,
      snippet,
      rects: [rect],
    };

    totalYielded++;
  }
}

// ------------------------------------------------------------------
// Viewport coordinate mapping
// ------------------------------------------------------------------

/**
 * Map a PDF-space bounding rectangle to CSS pixel coordinates using the
 * same viewport transform the renderer applied when rendering the canvas.
 *
 * The viewport transform is the 6-element array from `pdfPage.getViewport({scale})`.
 * It encodes [sx, 0, 0, -sy, offsetX, offsetY] for standard (non-rotated) pages,
 * where sy = scale and offsetY = pageHeight * scale (flips the Y axis so
 * PDF bottom-left becomes CSS top-left).
 *
 * Transformation for a point (px, py) in PDF space:
 *   cssX = transform[0] * px + transform[2] * py + transform[4]
 *   cssY = transform[1] * px + transform[3] * py + transform[5]
 *
 * @param pdfRect  [x1, y1, x2, y2] in PDF user units (y1 ≤ y2, bottom-left origin)
 * @param transform  The 6-element transform array from the PDF.js viewport
 * @returns CssRect with x, y (top-left in CSS px), width, and height
 */
export function mapPdfRectToViewport(
  pdfRect: readonly [number, number, number, number],
  transform: readonly [number, number, number, number, number, number]
): CssRect {
  const [x1, y1, x2, y2] = pdfRect;
  const [a, b, c, d, e, f] = transform;

  // Apply the transform to all four corners, then find the bounding box.
  function mapX(px: number, py: number): number {
    return a * px + c * py + e;
  }
  function mapY(px: number, py: number): number {
    return b * px + d * py + f;
  }

  const corners = [
    [mapX(x1, y1), mapY(x1, y1)],
    [mapX(x2, y1), mapY(x2, y1)],
    [mapX(x1, y2), mapY(x1, y2)],
    [mapX(x2, y2), mapY(x2, y2)],
  ] as const;

  const xs = corners.map((c) => c[0]);
  const ys = corners.map((c) => c[1]);

  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);

  return {
    x: minX,
    y: minY,
    width: maxX - minX,
    height: maxY - minY,
  };
}
