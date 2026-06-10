/**
 * Reader core — headless, DOM-free.
 *
 * Owns the current Position (1-based page number) and exposes a minimal
 * interface for opening a Document and navigating through it.
 *
 * PDF.js is imported here so the render layer stays thin and the core
 * remains unit-testable in a Node environment via the legacy build.
 */
import * as pdfjsLib from "pdfjs-dist";
import type { PDFDocumentProxy } from "pdfjs-dist";

// ------------------------------------------------------------------
// Types
// ------------------------------------------------------------------

/** The result of opening a Document. */
export interface OpenResult {
  readonly numPages: number;
}

/** The reader's current Position in the Document (1-based page number). */
export interface Position {
  readonly page: number;
}

/** Public interface of the headless Reader core. */
export interface Reader {
  /**
   * Open a PDF Document from raw bytes. Resolves with metadata needed
   * for navigation. Spends zero LLM/network tokens (ADR-0003).
   */
  openDocument(bytes: Uint8Array): Promise<OpenResult>;

  /** The reader's current Position. Starts at page 1 after openDocument. */
  readonly position: Position;

  /** Move to the next page, clamped at numPages. */
  nextPage(): void;

  /** Move to the previous page, clamped at 1. */
  prevPage(): void;

  /**
   * Jump to an arbitrary page number.
   * Clamps: values < 1 become 1; values > numPages become numPages.
   */
  goToPage(n: number): void;

  /**
   * Returns the currently loaded PDF document proxy, or null if no
   * Document is open. Used by the render layer — not part of the
   * navigation API.
   */
  readonly pdfDocument: PDFDocumentProxy | null;
}

// ------------------------------------------------------------------
// Factory
// ------------------------------------------------------------------

/**
 * Creates a new Reader instance.
 *
 * Accepts an optional workerSrc override so unit tests running in Node
 * can point at the local worker file without touching the module-level
 * GlobalWorkerOptions.
 */
export function createReader(options?: { workerSrc?: string }): Reader {
  // Point to the legacy worker. In a browser the render layer will set
  // this via a URL; in Node tests we accept an override.
  if (options?.workerSrc !== undefined) {
    pdfjsLib.GlobalWorkerOptions.workerSrc = options.workerSrc;
  }

  let _pdf: PDFDocumentProxy | null = null;
  let _numPages = 0;
  let _page = 1;

  function clamp(n: number): number {
    if (n < 1) return 1;
    if (n > _numPages) return _numPages;
    return n;
  }

  const reader: Reader = {
    async openDocument(bytes: Uint8Array): Promise<OpenResult> {
      const task = pdfjsLib.getDocument({ data: bytes });
      _pdf = await task.promise;
      _numPages = _pdf.numPages;
      _page = 1;
      return { numPages: _numPages };
    },

    get position(): Position {
      return { page: _page };
    },

    nextPage(): void {
      _page = clamp(_page + 1);
    },

    prevPage(): void {
      _page = clamp(_page - 1);
    },

    goToPage(n: number): void {
      _page = clamp(Math.round(n));
    },

    get pdfDocument(): PDFDocumentProxy | null {
      return _pdf;
    },
  };

  return reader;
}
