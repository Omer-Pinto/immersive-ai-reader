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
  /** Seconds of each chunk already made by the server; null = not made yet. */
  durations?: (number | null)[];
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
 */
export async function uploadBook(file: File): Promise<Book> {
  const form = new FormData();
  form.append("file", file);
  return handle<Book>(await fetch(`${BASE}/books/upload`, { method: "POST", body: form }));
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

/**
 * Tell the server about something that went wrong in the browser, so it lands
 * in the server's log beside the server's own errors. Best-effort: it never
 * throws, and it is not sent again if it fails.
 */
export function reportClientError(where: string, detail: string): void {
  try {
    void fetch(`${BASE}/client-log`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ where: where.slice(0, 80), detail: detail.slice(0, 2000) }),
      keepalive: true,
    }).catch(() => { /* the server may be the thing that is down */ });
  } catch { /* never break the page over a log line */ }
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
export async function getNarrationPlan(bookId: number, page: number, voice?: string): Promise<NarrationPlan> {
  return handle<NarrationPlan>(
    await fetch(`${BASE}/books/${bookId}/narration/plan?page=${page}${voiceParam(voice)}`)
  );
}

/** A voice that can read aloud. The first one the backend lists is the default. */
export interface NarrationVoice {
  id: string;
  name: string;
}

/** The voices available on this Mac (always at least the default one). */
export async function getNarrationVoices(): Promise<NarrationVoice[]> {
  return handle<NarrationVoice[]>(await fetch(`${BASE}/narration/voices`));
}

/** `&voice=<id>` for a non-default voice; empty for the default, so its URLs stay as they were. */
function voiceParam(voice?: string): string {
  return voice ? `&voice=${encodeURIComponent(voice)}` : "";
}

/**
 * URL of chunk `i` (0-based) of a page's narration audio. Usable as <audio src>.
 * `voice` is a non-default voice id; omit it for the default voice.
 */
export function pageChunkUrl(bookId: number, page: number, i: number, voice?: string): string {
  return `${BASE}/books/${bookId}/narration/chunk?page=${page}&i=${i}${voiceParam(voice)}`;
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
// Recording (async job API)
// ------------------------------------------------------------------

/** Response from POST /books/{bookId}/narration/record */
export interface StartRecordingResult {
  jobId: string;
  totalPages: number;
}

/** Response from GET /books/{bookId}/narration/record/{jobId} */
export interface RecordProgress {
  status: "running" | "done" | "stopped" | "error";
  pagesDone: number;
  totalPages: number;
  percent: number;
  error: string | null;
  downloadReady: boolean;
}

/**
 * Start a background recording job for pages [startPage, endPage] (0-based, inclusive).
 * Returns the job id and total page count.
 * Throws on 422 (bad range) or other non-2xx responses.
 */
export async function startRecording(
  bookId: number,
  startPage: number,
  endPage: number,
  voice?: string,
): Promise<StartRecordingResult> {
  const url = `${BASE}/books/${bookId}/narration/record?start_page=${startPage}&end_page=${endPage}${voiceParam(voice)}`;
  const res = await fetch(url, { method: "POST" });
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
  const body = (await res.json()) as { job_id: string; total_pages: number };
  return { jobId: body.job_id, totalPages: body.total_pages };
}

/**
 * Poll the progress of a recording job.
 * Returns status, pages done, percent complete, and whether the download is ready.
 */
export async function getRecordProgress(
  bookId: number,
  jobId: string,
): Promise<RecordProgress> {
  const url = `${BASE}/books/${bookId}/narration/record/${jobId}`;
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
  const body = (await res.json()) as {
    job_id: string;
    status: "running" | "done" | "stopped" | "error";
    pages_done: number;
    total_pages: number;
    percent: number;
    error: string | null;
    download_ready: boolean;
  };
  return {
    status: body.status,
    pagesDone: body.pages_done,
    totalPages: body.total_pages,
    percent: body.percent,
    error: body.error,
    downloadReady: body.download_ready,
  };
}

/**
 * Stop a running recording job. The job keeps whatever was already synthesized.
 * Resolves when the stop request is accepted (the job may still be finalizing).
 */
export async function stopRecording(bookId: number, jobId: string): Promise<void> {
  const url = `${BASE}/books/${bookId}/narration/record/${jobId}/stop`;
  const res = await fetch(url, { method: "POST" });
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
}

/**
 * Returns the absolute URL for downloading the completed recording.
 * Use as an anchor href — let the browser stream it directly from the server.
 * Do NOT fetch this as a Blob.
 */
export function recordDownloadUrl(bookId: number, jobId: string): string {
  return `${BASE}/books/${bookId}/narration/record/${jobId}/download`;
}
