/**
 * search-bar.ts — in-app text search UI.
 *
 * Responsibilities:
 *   - Inject a search box into the reader header (hidden by default)
 *   - Intercept Ctrl/Cmd+F to SHOW the bar, focus+select the input, and
 *     optionally pre-fill from the current text selection (preventDefault)
 *   - Run searchPdf over the open document on input (debounced)
 *   - Show match count ("1 / 27", "0 / 0" when non-empty but no hits), Prev/Next buttons
 *   - Clicking Next/Prev or pressing Enter/Shift+Enter calls the renderer's goToPage
 *     (the single scroll authority — no duplicated scroll logic)
 *   - Draw a yellow semi-transparent highlight div over the matched text on
 *     the rendered canvas, using mapPdfRectToViewport to map PDF coords →
 *     CSS pixels at the SAME scale the renderer used (SCALE = 1.5)
 *   - ESC key and × button: hide the bar AND clear query/matches/highlights
 *
 * Layout: the search bar is injected into the reader <header> but rendered
 * as a floating popup (position:fixed, top-right) that is hidden until opened.
 * A `.search-bar--open` class controls visibility.
 *
 * Wiring contract (see main.ts):
 *   1. Call initSearchBar(opts) once the reader is initialised.
 *   2. Pass onDocumentOpen as the onDocumentOpen hook in InitReaderOptions
 *      (or call it manually) whenever a document is opened/changed.
 *
 * No LLM/network (ADR-0003). Vanilla TS (ADR-0007).
 */

import type { PDFDocumentProxy } from "pdfjs-dist";
import { searchPdf, mapPdfRectToViewport, type SearchMatch } from "../core/search.js";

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

/** CSS class toggled on the container to show/hide the popup. */
const OPEN_CLASS = "search-bar--open";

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
      type="text"
      id="search-input"
      placeholder="Find in document…"
      aria-label="Find in document"
      autocomplete="off"
    />
    <span id="search-count" aria-live="polite"></span>
    <button id="search-prev" aria-label="Previous match" data-tip="Previous match" disabled>&#8593;</button>
    <button id="search-next" aria-label="Next match" data-tip="Next match" disabled>&#8595;</button>
    <button id="search-close" aria-label="Close find" data-tip="Close (Esc)">&#x2715;</button>
  `;

  // The find bar is its OWN row, inserted just above the reading area and
  // right-aligned — like a browser's find bar. Hidden by default; appears on
  // Ctrl/Cmd+F. Because it lives inside the reader column (not the viewport),
  // it never overlaps the AI Companion / Contents side panels.
  readerColumn.insertBefore(container, canvasContainer);

  // ------------------------------------------------------------------
  // Element references
  // ------------------------------------------------------------------
  const searchInput = container.querySelector<HTMLInputElement>("#search-input")!;
  const searchCount = container.querySelector<HTMLElement>("#search-count")!;
  const prevBtn = container.querySelector<HTMLButtonElement>("#search-prev")!;
  const nextBtn = container.querySelector<HTMLButtonElement>("#search-next")!;
  const closeBtn = container.querySelector<HTMLButtonElement>("#search-close")!;

  // ------------------------------------------------------------------
  // Open / Close helpers
  // ------------------------------------------------------------------
  function openSearch(): void {
    container.classList.add(OPEN_CLASS);
    // Pre-fill from any current text selection
    const selection = window.getSelection()?.toString().trim() ?? "";
    if (selection) {
      searchInput.value = selection;
    }
    searchInput.focus();
    searchInput.select();
    // If there's a pre-filled value, kick off the search immediately
    if (searchInput.value.trim()) {
      if (debounceTimer !== null) clearTimeout(debounceTimer);
      void runSearch(searchInput.value);
    }
  }

  function closeSearch(): void {
    container.classList.remove(OPEN_CLASS);
    searchInput.value = "";
    scanning = false;
    clearMatches();
    searchCount.textContent = "";
    prevBtn.disabled = true;
    nextBtn.disabled = true;
  }

  // ------------------------------------------------------------------
  // Ctrl/Cmd+F intercept — open bar (or refocus it), never browser find
  // ------------------------------------------------------------------
  document.addEventListener("keydown", (e: KeyboardEvent) => {
    if ((e.ctrlKey || e.metaKey) && e.key === "f") {
      e.preventDefault();
      openSearch();
    }
    // Esc closes the find bar from ANYWHERE while it's open — not only when
    // the input still has focus. (Clicking a match / the page moves focus off
    // the input, and Esc must still close it.)
    if (e.key === "Escape" && container.classList.contains(OPEN_CLASS)) {
      closeSearch();
    }
  });

  // ------------------------------------------------------------------
  // Close handlers
  // ------------------------------------------------------------------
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

    scanning = false;
    if (firstActivated) {
      updateCount();
    } else {
      // Non-empty query but zero results — show "0 / 0" per spec
      searchCount.textContent = "0 / 0";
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
      searchCount.textContent = scanning ? "Searching…" : "0 / 0";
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
    /* ----------------------------------------------------------------
     * Find bar — its OWN row directly above the reading area, hidden by
     * default and revealed with .search-bar--open (Ctrl/Cmd+F). The find
     * box is right-aligned within the row, like a browser's find bar, and
     * because it sits inside the reader column it never overlaps the side
     * panels. Esc / × hides the whole row again (content reflows up).
     * ---------------------------------------------------------------- */
    #search-bar {
      display: none;          /* hidden until .search-bar--open */
      flex-shrink: 0;
      width: 100%;
      justify-content: flex-end;   /* push the box to the right */
      align-items: center;
      gap: 0.3rem;
      padding: 0.4rem 1.5rem;
      background: var(--surface);
      border-top: 1px solid var(--border);
      white-space: nowrap;
    }

    /* Open state: the row appears (flex), pushing the reading area down. */
    #search-bar.search-bar--open {
      display: flex;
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
      color: var(--text-muted);
      min-width: 52px;
      text-align: center;
      white-space: nowrap;
    }

    #search-prev,
    #search-next,
    #search-close {
      padding: 0.3rem 0.45rem;
      background: transparent;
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
      background: var(--surface2);
    }
    #search-prev:disabled,
    #search-next:disabled {
      opacity: 0.4;
      cursor: default;
    }

    /* Yellow highlight overlays on page slots — intentional hardcoded color */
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
  `;
  document.head.appendChild(style);
}
