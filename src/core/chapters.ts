/**
 * chapters — derive top-level chapter spans from the PDF outline.
 *
 * A "chapter" = a top-level (level-0) OutlineNode in the parsed outline tree.
 * Front-matter entries (Copyright, TOC, Preface), Parts, and real Chapters all
 * appear at the root of the tree and are treated uniformly.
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
// Build chapter list
// ------------------------------------------------------------------

/**
 * Derive an ordered list of top-level chapters from the outline tree.
 *
 * Only top-level (root) entries are considered — nested sections are ignored.
 * Entries without a resolved page (`node.page === null`) are skipped because
 * we cannot compute a span for them.
 *
 * @param outline  Top-level OutlineNode array (from parseOutline).
 * @param totalPages  Total page count of the document (1-based max).
 */
export function buildChapters(
  outline: OutlineNode[],
  totalPages: number
): ChapterSpan[] {
  // Collect top-level entries that have a resolved page.
  const navigable = outline
    .filter((n): n is OutlineNode & { page: number } => n.page !== null)
    .map((n) => ({ title: n.title, startPage: n.page! }))
    .sort((a, b) => a.startPage - b.startPage);

  if (navigable.length === 0) return [];

  const spans: ChapterSpan[] = [];
  for (let i = 0; i < navigable.length; i++) {
    const entry = navigable[i]!;
    const nextEntry = navigable[i + 1];
    const endPage = nextEntry !== undefined
      ? Math.max(entry.startPage, nextEntry.startPage - 1)
      : totalPages;
    spans.push({ title: entry.title, startPage: entry.startPage, endPage });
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
