/**
 * api — typed client for the local FastAPI backend (see backend/, start.sh).
 *
 * The backend owns the Library (stored PDFs, cover thumbnails, resume
 * positions) and produces neural narration audio (kokoro) streamed per chunk.
 * Vite proxies `/api/*` → `http://127.0.0.1:8200/*` (see vite.config.ts).
 *
 * Page indexing note: the backend is **0-based** (page 0 = first page); this
 * frontend's reader is **1-based**. Convert at the boundary — callers here pass
 * 0-based page indices. The narration glue does the ±1 mapping.
 */

const BASE = "/api";

// ------------------------------------------------------------------
// Types (mirror backend/app/models.py)
// ------------------------------------------------------------------

export interface Book {
  id: number;
  title: string;
  /** May be an empty string. */
  author: string;
  page_count: number;
}

export interface Position {
  page: number;
}

/** How many audio chunks a page splits into, for streaming playback. */
export interface NarrationPlan {
  page: number;
  chunk_count: number;
}

// ------------------------------------------------------------------
// Internal
// ------------------------------------------------------------------

async function handle<T>(res: Response): Promise<T> {
  if (!res.ok) {
    let detail = res.statusText;
    try {
      const body = (await res.json()) as { detail?: string };
      if (body.detail) detail = body.detail;
    } catch {
      /* ignore parse error */
    }
    throw new Error(`${res.status}: ${detail}`);
  }
  return res.json() as Promise<T>;
}

// ------------------------------------------------------------------
// Library
// ------------------------------------------------------------------

export async function listBooks(): Promise<Book[]> {
  return handle<Book[]>(await fetch(`${BASE}/books`));
}

/**
 * Upload a PDF (multipart/form-data, field `file`). The backend dedupes by
 * content hash, so re-uploading the same file returns the existing book.
 *
 * A 120-second AbortSignal timeout is applied so a hung or CPU-starved backend
 * can never leave the button permanently disabled. On timeout the fetch rejects
 * with a TimeoutError (name === "TimeoutError") so callers can surface a
 * human-readable message.
 */
export async function uploadBook(file: File): Promise<Book> {
  const form = new FormData();
  form.append("file", file);
  return handle<Book>(
    await fetch(`${BASE}/books/upload`, {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(120_000),
    })
  );
}

/** Delete a book by id. Resolves on 204; throws otherwise. */
export async function deleteBook(bookId: number): Promise<void> {
  const res = await fetch(`${BASE}/books/${bookId}`, { method: "DELETE" });
  if (res.status === 204) return;
  let detail = res.statusText;
  try {
    const body = (await res.json()) as { detail?: string };
    if (body.detail) detail = body.detail;
  } catch {
    /* ignore */
  }
  throw new Error(`${res.status}: ${detail}`);
}

/** URL of a book's stored PDF bytes (fetch and hand to reader.openDocument). */
export function bookFileUrl(id: number): string {
  return `${BASE}/books/${id}/file`;
}

/** URL of a book's cover thumbnail (PNG of page 0). Use directly as <img src>. */
export function coverUrl(id: number): string {
  return `${BASE}/books/${id}/cover`;
}

// ------------------------------------------------------------------
// Resume position (0-based page)
// ------------------------------------------------------------------

export async function getPosition(bookId: number): Promise<Position> {
  return handle<Position>(await fetch(`${BASE}/books/${bookId}/position`));
}

export async function setPosition(bookId: number, page: number): Promise<void> {
  await handle<Position>(
    await fetch(`${BASE}/books/${bookId}/position`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ page }),
    })
  );
}

// ------------------------------------------------------------------
// Streaming narration (0-based page)
// ------------------------------------------------------------------

/** Number of audio chunks for a page. Throws (422) when the page has no text. */
export async function getNarrationPlan(bookId: number, page: number): Promise<NarrationPlan> {
  return handle<NarrationPlan>(
    await fetch(`${BASE}/books/${bookId}/narration/plan?page=${page}`)
  );
}

/** URL of chunk `i` (0-based) of a page's narration audio. Usable as <audio src>. */
export function pageChunkUrl(bookId: number, page: number, i: number): string {
  return `${BASE}/books/${bookId}/narration/chunk?page=${page}&i=${i}`;
}

// ------------------------------------------------------------------
// Sections (TOC-derived chapter boundaries, 0-based pages)
// ------------------------------------------------------------------

/** One section / chapter entry as returned by the backend. Pages are 0-based. */
export interface Section {
  sec_id: string;
  title: string;
  level: number;
  start_page: number;
  end_page: number;
}

/** Fetch all sections for a book. Pages in the response are 0-based. */
export async function getSections(bookId: number): Promise<Section[]> {
  return handle<Section[]>(await fetch(`${BASE}/books/${bookId}/sections`));
}

// ------------------------------------------------------------------
// Recording
// ------------------------------------------------------------------

/**
 * Synthesize pages [startPage, endPage] (0-based, inclusive) into one WAV file
 * and return it as a Blob for download. Reuses the same TTS pipeline as live
 * playback (including heading+pause behavior). May take several seconds for
 * longer ranges.
 */
export async function recordNarration(
  bookId: number,
  startPage: number,
  endPage: number,
): Promise<Blob> {
  const url = `${BASE}/books/${bookId}/narration/record?start_page=${startPage}&end_page=${endPage}`;
  const res = await fetch(url);
  if (!res.ok) {
    let detail = res.statusText;
    try {
      const body = (await res.json()) as { detail?: string };
      if (body.detail) detail = body.detail;
    } catch {
      /* ignore */
    }
    throw new Error(`${res.status}: ${detail}`);
  }
  return res.blob();
}
