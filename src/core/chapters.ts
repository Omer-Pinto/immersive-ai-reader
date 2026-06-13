/**
 * chapters — derive navigable chapter spans from the PDF outline.
 *
 * "Chapter" means a real chapter or appendix (title matches
 * /^\s*(chapter|appendix)\b/i).  Front-matter and Part/Section dividers at
 * depth 0 are also included as navigation boundaries so the user can still
 * jump to the Preface, Part headings, Index, etc.
 *
 * Algorithm (buildChapters):
 *  1. Flatten the outline tree depth-first, tracking each node's depth.
 *  2. Collect two sets:
 *     a. "Real chapters" — any node whose title matches the chapter/appendix
 *        pattern (at any depth), that has a resolved page.
 *     b. "Top-level boundaries" — all depth-0 nodes with a resolved page.
 *  3. Union the two sets.
 *  4. Dedup by startPage: if a depth-0 node and a chapter-pattern node share
 *     the same start page, keep the chapter-pattern node (prefer the more
 *     specific label).
 *  5. Sort ascending by startPage.
 *  6. Assign end pages: each span ends the page before the next boundary
 *     (or totalPages for the last span).
 *  7. Fallback: if NO entry matched the chapter/appendix pattern (book uses
 *     different labelling), fall back to the original top-level-only behavior
 *     so navigation still works.
 *
 * Each chapter spans from its own start page to (next chapter's start page - 1).
 * The final chapter runs to the last page of the book.
 *
 * Pages throughout this module are 1-based (matching the reader convention).
 */
import type { OutlineNode } from "./outline.js";

// ------------------------------------------------------------------
// Public types
// ------------------------------------------------------------------

export interface ChapterSpan {
  /** Title from the outline entry. */
  title: string;
  /** First page of the chapter (1-based, inclusive). */
  startPage: number;
  /** Last page of the chapter (1-based, inclusive). */
  endPage: number;
}

// ------------------------------------------------------------------
// Internal helpers
// ------------------------------------------------------------------

const CHAPTER_PATTERN = /^\s*(chapter|appendix)\b/i;

interface FlatEntry {
  title: string;
  page: number;
  depth: number;
  isChapter: boolean;
}

/**
 * Depth-first flatten of the outline tree.
 * Entries without a resolved page are excluded (non-navigable).
 */
function flattenOutline(nodes: OutlineNode[], depth: number, out: FlatEntry[]): void {
  for (const node of nodes) {
    if (node.page !== null) {
      out.push({
        title: node.title,
        page: node.page,
        depth,
        isChapter: CHAPTER_PATTERN.test(node.title),
      });
    }
    if (node.children.length > 0) {
      flattenOutline(node.children, depth + 1, out);
    }
  }
}

// ------------------------------------------------------------------
// Build chapter list
// ------------------------------------------------------------------

/**
 * Derive an ordered list of navigable chapter spans from the outline tree.
 *
 * See module doc for the full algorithm.  The public signature is identical
 * to the original buildChapters — callers need no changes.
 *
 * @param outline  Top-level OutlineNode array (from parseOutline).
 * @param totalPages  Total page count of the document (1-based max).
 */
export function buildChapters(
  outline: OutlineNode[],
  totalPages: number
): ChapterSpan[] {
  if (outline.length === 0) return [];

  // Step 1: flatten depth-first.
  const flat: FlatEntry[] = [];
  flattenOutline(outline, 0, flat);

  if (flat.length === 0) return [];

  // Step 2: check whether any real chapters exist.
  const hasRealChapters = flat.some((e) => e.isChapter);

  let candidates: FlatEntry[];

  if (!hasRealChapters) {
    // Fallback: use only top-level entries (original behavior).
    candidates = flat.filter((e) => e.depth === 0);
  } else {
    // Union of:
    //   a. all chapter/appendix entries (any depth)
    //   b. all depth-0 entries
    const chapterEntries = flat.filter((e) => e.isChapter);
    const topLevelEntries = flat.filter((e) => e.depth === 0);

    // Dedup by startPage: prefer chapter-pattern entries over depth-0 entries
    // when they share the same page.
    const chapterPages = new Set(chapterEntries.map((e) => e.page));

    // Top-level entries that do NOT share a page with a real chapter.
    const uniqueTopLevel = topLevelEntries.filter((e) => !chapterPages.has(e.page));

    candidates = [...chapterEntries, ...uniqueTopLevel];
  }

  if (candidates.length === 0) return [];

  // Step 4+5: sort by startPage ascending.
  const sorted = candidates
    .slice()
    .sort((a, b) => a.page - b.page || (a.isChapter ? -1 : 1)); // tie-break: chapter first

  // Step 6: compute spans.
  const spans: ChapterSpan[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const entry = sorted[i]!;
    const nextEntry = sorted[i + 1];
    const endPage = nextEntry !== undefined
      ? Math.max(entry.page, nextEntry.page - 1)
      : totalPages;
    spans.push({ title: entry.title, startPage: entry.page, endPage });
  }

  return spans;
}

// ------------------------------------------------------------------
// Lookup helpers
// ------------------------------------------------------------------

/**
 * Return the chapter that contains `page` (1-based), or null if none found.
 * If `page` falls before the first chapter, returns the first chapter.
 */
export function chapterForPage(
  chapters: ChapterSpan[],
  page: number
): ChapterSpan | null {
  if (chapters.length === 0) return null;
  // Walk in reverse to find the deepest start that is <= page.
  for (let i = chapters.length - 1; i >= 0; i--) {
    const ch = chapters[i]!;
    if (page >= ch.startPage) return ch;
  }
  // page is before the first chapter — return first chapter.
  return chapters[0]!;
}

/**
 * Return the start page of the NEXT chapter after `page`, or null if `page`
 * is already in the last chapter.
 */
export function nextChapterStart(
  chapters: ChapterSpan[],
  page: number
): number | null {
  const current = chapterForPage(chapters, page);
  if (current === null) return null;
  const idx = chapters.indexOf(current);
  const next = chapters[idx + 1];
  return next !== undefined ? next.startPage : null;
}

/**
 * Return the start page of the PREVIOUS chapter before `page`, or null if
 * `page` is in the first chapter.
 *
 * "Previous" means the chapter whose startPage < current chapter's startPage.
 */
export function prevChapterStart(
  chapters: ChapterSpan[],
  page: number
): number | null {
  const current = chapterForPage(chapters, page);
  if (current === null) return null;
  const idx = chapters.indexOf(current);
  const prev = chapters[idx - 1];
  return prev !== undefined ? prev.startPage : null;
}
