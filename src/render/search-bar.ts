/**
 * search-bar.ts — in-app text search UI.
 *
 * Responsibilities:
 *   - Inject a search box into the reader header
 *   - Intercept Ctrl/Cmd+F to focus the in-app search box (preventDefault)
 *   - Run searchPdf over the open document on input (debounced)
 *   - Show match count ("3 / 27"), Prev/Next buttons
 *   - Show a results list: each entry has a snippet + page number
 *   - Clicking a result, or pressing Next/Prev, calls the renderer's goToPage
 *     (the single scroll authority — no duplicated scroll logic)
 *   - Draw a yellow semi-transparent highlight div over the matched text on
 *     the rendered canvas, using mapPdfRectToViewport to map PDF coords →
 *     CSS pixels at the SAME scale the renderer used (SCALE = 1.5)
 *   - Clear highlights when the query changes or the search closes
 *
 * Layout: the search box sits in the <header> of #reader-column.
 *
 * Wiring contract (see main.ts):
 *   1. Call initSearchBar(opts) once the reader is initialised.
 *   2. Pass onDocumentOpen as the onDocumentOpen hook in InitReaderOptions
 *      (or call it manually) whenever a document is opened/changed.
 *
 * No LLM/network (ADR-0003). Vanilla TS (ADR-0007).
 */

import type { PDFDocumentProxy } from "pdfjs-dist";
import { searchPdf, searchPdfFuzzy, mapPdfRectToViewport, type SearchMatch } from "../core/search.js";

// ------------------------------------------------------------------
// Constants — must match renderer.ts
// ------------------------------------------------------------------

/** Render scale used by renderer.ts for every page. */
const SCALE = 1.5;

/** Debounce delay in ms for search input. */
const DEBOUNCE_MS = 250;

/** CSS class on the highlight overlay divs. */
const HIGHLIGHT_CLASS = "search-highlight";

/** CSS class for the currently active highlight. */
const HIGHLIGHT_ACTIVE_CLASS = "search-highlight--active";

// ------------------------------------------------------------------
// Public API
// ------------------------------------------------------------------

export interface SearchBarOptions {
  /**
   * The #reader-column element — used to find the header where the
   * search box is injected, and to find .page-slot elements for highlights.
   */
  readerColumn: HTMLElement;
  /**
   * The #canvas-container element — used to find page slots and attach
   * the IntersectionObserver trigger for lazy-rendered pages.
   */
  canvasContainer: HTMLElement;
}

export interface SearchBarController {
  /**
   * Call when a new Document is opened.
   * Receives the PDFDocumentProxy and the renderer's goToPage function.
   */
  onDocumentOpen(
    pdf: PDFDocumentProxy,
    goToPage: (n: number) => void
  ): void;
}

/**
 * Inject and wire the search bar into the reader header.
 * Idempotent: safe to call once.
 */
export function initSearchBar(opts: SearchBarOptions): SearchBarController {
  const { readerColumn, canvasContainer } = opts;

  // Guard against double-init
  if (readerColumn.querySelector("#search-bar")) {
    return {
      onDocumentOpen() { /* no-op */ },
    };
  }

  injectStyles();

  // ------------------------------------------------------------------
  // State
  // ------------------------------------------------------------------
  let currentPdf: PDFDocumentProxy | null = null;
  let goToPageFn: ((n: number) => void) | null = null;
  let matches: SearchMatch[] = [];
  let currentIndex = 0; // 0-based index into matches
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let searchAbortFlag = { aborted: false };
  let scanning = false;

  // ------------------------------------------------------------------
  // Build UI elements
  // ------------------------------------------------------------------
  const container = document.createElement("div");
  container.id = "search-bar";
  container.setAttribute("aria-label", "In-app text search");
  container.innerHTML = `
    <input
      type="search"
      id="search-input"
      placeholder="Search in document…"
      aria-label="Search in document"
      autocomplete="off"
    />
    <span id="search-count" aria-live="polite"></span>
    <button id="search-prev" aria-label="Previous match" disabled>&#8593;</button>
    <button id="search-next" aria-label="Next match" disabled>&#8595;</button>
    <button id="search-close" aria-label="Close search">&#x2715;</button>
  `;

  // Insert search bar into the header (after the last existing child).
  // No results list: the typed query stays visible in the box, the count
  // shows "n / total", and the yellow highlight + auto-scroll show the match
  // on the page itself. (The old floating results panel was unreadable.)
  const header = readerColumn.querySelector<HTMLElement>("header");
  if (header) {
    header.appendChild(container);
  }

  // ------------------------------------------------------------------
  // Element references
  // ------------------------------------------------------------------
  const searchInput = container.querySelector<HTMLInputElement>("#search-input")!;
  const searchCount = container.querySelector<HTMLElement>("#search-count")!;
  const prevBtn = container.querySelector<HTMLButtonElement>("#search-prev")!;
  const nextBtn = container.querySelector<HTMLButtonElement>("#search-next")!;
  const closeBtn = container.querySelector<HTMLButtonElement>("#search-close")!;

  // ------------------------------------------------------------------
  // Ctrl/Cmd+F intercept
  // ------------------------------------------------------------------
  document.addEventListener("keydown", (e: KeyboardEvent) => {
    if ((e.ctrlKey || e.metaKey) && e.key === "f") {
      e.preventDefault();
      searchInput.focus();
      searchInput.select();
    }
  });

  // ------------------------------------------------------------------
  // Close / clear
  // ------------------------------------------------------------------
  function closeSearch(): void {
    searchInput.value = "";
    scanning = false;
    clearMatches();
    searchCount.textContent = "";
    prevBtn.disabled = true;
    nextBtn.disabled = true;
  }

  closeBtn.addEventListener("click", closeSearch);

  // ------------------------------------------------------------------
  // Input handler (debounced)
  // ------------------------------------------------------------------
  searchInput.addEventListener("input", () => {
    if (debounceTimer !== null) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      void runSearch(searchInput.value);
    }, DEBOUNCE_MS);
  });

  searchInput.addEventListener("keydown", (e: KeyboardEvent) => {
    if (e.key === "Enter") {
      e.preventDefault();
      if (e.shiftKey) {
        navigateMatch(-1);
      } else {
        navigateMatch(1);
      }
    }
    if (e.key === "Escape") {
      closeSearch();
    }
  });

  // ------------------------------------------------------------------
  // Prev / Next
  // ------------------------------------------------------------------
  prevBtn.addEventListener("click", () => navigateMatch(-1));
  nextBtn.addEventListener("click", () => navigateMatch(1));

  function navigateMatch(delta: number): void {
    if (matches.length === 0) return;
    currentIndex = ((currentIndex + delta) % matches.length + matches.length) % matches.length;
    activateMatch(currentIndex);
  }

  // ------------------------------------------------------------------
  // Run search
  // ------------------------------------------------------------------
  async function runSearch(query: string): Promise<void> {
    clearMatches();
    matches = [];
    currentIndex = 0;
    scanning = false;
    searchCount.textContent = "";
    prevBtn.disabled = true;
    nextBtn.disabled = true;

    if (!currentPdf || !query.trim()) return;

    searchCount.textContent = "Searching…";

    // Abort any in-progress search
    searchAbortFlag.aborted = true;
    const localAbort = { aborted: false };
    searchAbortFlag = localAbort;

    scanning = true;
    let firstActivated = false;

    // Stream matches: jump to the FIRST one the instant it's found instead of
    // waiting for the whole book to be scanned. Subsequent matches just grow
    // the count live ("1 / 12…").
    for await (const match of searchPdf(currentPdf, query)) {
      if (localAbort.aborted) break;
      matches.push(match);
      if (!firstActivated) {
        firstActivated = true;
        prevBtn.disabled = false;
        nextBtn.disabled = false;
        currentIndex = 0;
        activateMatch(0);
      } else {
        updateCount();
      }
    }

    if (localAbort.aborted) return;

    // Issue #25: If exact search found nothing, try fuzzy search as a fallback.
    // The input placeholder updates to signal fuzzy mode so the user understands
    // why the results differ from exact text.
    if (!firstActivated && !localAbort.aborted) {
      searchCount.textContent = "Trying fuzzy…";
      let fuzzyFirstActivated = false;

      for await (const match of searchPdfFuzzy(currentPdf, query)) {
        if (localAbort.aborted) break;
        matches.push(match);
        if (!fuzzyFirstActivated) {
          fuzzyFirstActivated = true;
          firstActivated = true;
          prevBtn.disabled = false;
          nextBtn.disabled = false;
          currentIndex = 0;
          activateMatch(0);
        } else {
          updateCount();
        }
      }

      if (!localAbort.aborted && fuzzyFirstActivated) {
        // Annotate the count to indicate these are fuzzy results.
        scanning = false;
        updateCount();
        searchCount.textContent = searchCount.textContent + " ~fuzzy";
        return;
      }
    }

    if (localAbort.aborted) return;

    scanning = false;
    if (firstActivated) {
      updateCount();
    } else {
      searchCount.textContent = "No matches";
    }
  }

  // ------------------------------------------------------------------
  // Activate a match: scroll to page, place highlight, update count
  // ------------------------------------------------------------------
  function activateMatch(index: number): void {
    const match = matches[index];
    if (!match || !goToPageFn) return;

    // Update count display
    updateCount();

    // Navigate to the match's page
    goToPageFn(match.page);

    // Place the highlight overlay after the page has had a chance to render.
    // We wait briefly for the lazy-render IntersectionObserver to fire.
    void placeHighlight(match, index);
  }

  // ------------------------------------------------------------------
  // Highlight placement
  // ------------------------------------------------------------------

  /** Remove all existing highlight overlays. */
  function clearHighlights(): void {
    for (const el of canvasContainer.querySelectorAll(`.${HIGHLIGHT_CLASS}`)) {
      el.remove();
    }
  }

  function clearMatches(): void {
    clearHighlights();
    searchAbortFlag.aborted = true;
  }

  /**
   * Place a yellow highlight div over the matched text on the rendered page.
   *
   * The page may be lazily un-rendered at the time of navigation. We poll
   * for the canvas to appear (up to ~1 second) then position the overlay.
   */
  async function placeHighlight(match: SearchMatch, matchIndex: number): Promise<void> {
    clearHighlights();

    if (!currentPdf || match.rects.length === 0) return;

    const pageSlot = canvasContainer.querySelector<HTMLElement>(
      `.page-slot[data-page="${match.page}"]`
    );
    if (!pageSlot) return;

    // Wait for the canvas to render (lazy render may need a moment)
    const canvas = await waitForCanvas(pageSlot, 1500);
    if (!canvas) return;

    // Get the viewport transform so we can map PDF coords → CSS px.
    // We construct the same transform the renderer would have used:
    // transform = [sx, 0, 0, -sy, 0, pageHeight * sy] for non-rotated pages
    const pdf = currentPdf;
    const pdfPage = await pdf.getPage(match.page);
    const viewport = pdfPage.getViewport({ scale: SCALE });
    const transform = viewport.transform as [
      number, number, number, number, number, number
    ];

    for (const rect of match.rects) {
      // Build PDF-space rect: [x1, y1, x2, y2] where y1=bottom, y2=top
      const pdfRect: [number, number, number, number] = [
        rect.x,
        rect.y,
        rect.x + rect.width,
        rect.y + rect.height,
      ];

      const cssRect = mapPdfRectToViewport(pdfRect, transform);

      const overlay = document.createElement("div");
      overlay.className = HIGHLIGHT_CLASS;
      if (matchIndex === currentIndex) {
        overlay.classList.add(HIGHLIGHT_ACTIVE_CLASS);
      }
      overlay.style.cssText = `
        position: absolute;
        pointer-events: none;
        left: ${cssRect.x}px;
        top: ${cssRect.y}px;
        width: ${cssRect.width}px;
        height: ${cssRect.height}px;
      `;
      pageSlot.appendChild(overlay);
    }
  }

  /**
   * Poll for the canvas element inside a page slot.
   * The renderer uses IntersectionObserver + lazy render; after goToPage
   * scrolls the slot into view the render task starts. We yield briefly
   * and retry.
   */
  async function waitForCanvas(
    slot: HTMLElement,
    timeoutMs: number
  ): Promise<HTMLCanvasElement | null> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const canvas = slot.querySelector<HTMLCanvasElement>("canvas");
      if (canvas) return canvas;
      await new Promise<void>((r) => setTimeout(r, 50));
    }
    return null;
  }

  // ------------------------------------------------------------------
  // Count display
  // ------------------------------------------------------------------
  function updateCount(): void {
    if (matches.length === 0) {
      searchCount.textContent = scanning ? "Searching…" : "No matches";
      return;
    }
    // A trailing "…" signals the background scan is still finding more.
    searchCount.textContent = `${currentIndex + 1} / ${matches.length}${scanning ? "…" : ""}`;
  }

  // ------------------------------------------------------------------
  // Controller
  // ------------------------------------------------------------------
  return {
    onDocumentOpen(pdf: PDFDocumentProxy, goToPage: (n: number) => void): void {
      currentPdf = pdf;
      goToPageFn = goToPage;
      // Reset any active search when a new document is opened
      closeSearch();
    },
  };
}

// ------------------------------------------------------------------
// Styles
// ------------------------------------------------------------------

function injectStyles(): void {
  if (document.getElementById("search-bar-styles")) return;

  const style = document.createElement("style");
  style.id = "search-bar-styles";
  style.textContent = `
    /* Search bar in the header */
    #search-bar {
      display: flex;
      align-items: center;
      gap: 0.4rem;
      margin-left: auto;
      /* Never collapse: the search controls stay visible (and so does the
         query you typed) even when the reader column is narrow. */
      flex-shrink: 0;
    }

    #search-input {
      padding: 0.35rem 0.6rem;
      background: var(--surface2);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 4px;
      font-size: 0.85rem;
      width: 200px;
      font-family: inherit;
    }
    #search-input:focus {
      outline: 2px solid var(--accent);
      outline-offset: -1px;
    }
    #search-input::placeholder {
      color: var(--text-muted);
      opacity: 0.5;
    }

    #search-count {
      font-size: 0.8rem;
      color: var(--accent);
      min-width: 60px;
      text-align: center;
      white-space: nowrap;
    }

    #search-prev,
    #search-next,
    #search-close {
      padding: 0.3rem 0.5rem;
      background: var(--surface2);
      color: var(--text);
      border: none;
      border-radius: 4px;
      cursor: pointer;
      font-size: 0.85rem;
      line-height: 1;
    }
    #search-prev:hover:not(:disabled),
    #search-next:hover:not(:disabled),
    #search-close:hover {
      background: var(--border);
    }
    #search-prev:disabled,
    #search-next:disabled {
      opacity: 0.4;
      cursor: default;
    }

    /* Yellow highlight overlays on page slots */
    .search-highlight {
      background: rgba(255, 220, 0, 0.35);
      border: 1px solid rgba(255, 180, 0, 0.6);
      border-radius: 2px;
      mix-blend-mode: multiply;
      z-index: 10;
    }
    .search-highlight--active {
      background: rgba(255, 220, 0, 0.55);
      border-color: rgba(220, 140, 0, 0.9);
    }

    /* Make the header position:relative so the results panel offsets from it */
    #reader-column header {
      position: relative;
    }
  `;
  document.head.appendChild(style);
}
