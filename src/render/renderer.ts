/**
 * Thin render layer — bridges the headless Reader core to the DOM.
 *
 * Responsibilities:
 *   - Render a Document as a continuous vertical scroll of pages
 *   - Lazy-render page canvases using IntersectionObserver (only render
 *     pages near the viewport; discard canvases far from view)
 *   - Derive the current Position from which page is most in view
 *   - Wire up prev/next buttons, go-to-page input, and the page indicator
 *   - Hide the empty state once a Document is loaded (Bug 2 fix)
 *   - Render a PDF.js AnnotationLayer per page (Issue #17): internal links
 *     navigate via goToPage; external URLs open in a new tab. The layer sits
 *     above the text layer (z-index 4) so links are clickable without
 *     interfering with text selection.
 *
 * The Reader core stays DOM-free and fully unit-testable.
 */
import { createReader, type Reader } from "../core/reader.js";
import { TextLayer, AnnotationLayer } from "pdfjs-dist";
import type { PDFPageProxy, PDFDocumentProxy } from "pdfjs-dist";
import {
  buildChapters,
  nextChapterStart,
  prevChapterStart,
  type ChapterSpan,
} from "../core/chapters.js";
import type { OutlineNode } from "../core/outline.js";

// Vite ?url imports are typed via vite/client as string; cast kept for clarity.
import _workerUrl from "pdfjs-dist/build/pdf.worker.mjs?url";
const WORKER_URL: string = _workerUrl as string;

// ------------------------------------------------------------------
// Constants
// ------------------------------------------------------------------

/** Render scale applied to every page viewport. */
const SCALE = 1.5;

/**
 * How many viewport heights above/below the current scroll position are
 * considered "near". Pages within this margin are rendered; pages beyond
 * 2× this margin have their canvas discarded to cap memory.
 */
const RENDER_MARGIN_PX = 600;

// ------------------------------------------------------------------
// Minimal link-service implementation for the AnnotationLayer (Issue #17)
// ------------------------------------------------------------------

/**
 * The subset of PDFLinkService that AnnotationLayer calls on links.
 * We implement only what's needed; all other methods are no-ops.
 *
 * Internal links:  goToDestination → resolves dest → page number → goToPage.
 * External links:  addLinkAttributes sets href + target=_blank + rel.
 */
export class ReaderLinkService {
  /** The PDF document — must be set before the first AnnotationLayer render. */
  pdfDocument: PDFDocumentProxy | null = null;

  /**
   * The page-navigation authority injected once a document is open.
   * Before a document loads this is a no-op.
   */
  private _goToPage: (n: number) => void = () => {
    /* no-op until a document is open */
  };

  /** Wire in the renderer's publicGoToPage after a document opens. */
  setGoToPage(fn: (n: number) => void): void {
    this._goToPage = fn;
  }

  // ----------------------------------------------------------------
  // Methods called by AnnotationLayer / LinkAnnotationElement
  // ----------------------------------------------------------------

  /**
   * Resolve a PDF destination (named string OR inline array) to a 1-based
   * page number and call the renderer's goToPage.
   *
   * Destination formats (from the PDF spec / pdfjs internals):
   *   - string  → named destination; call pdf.getDestination(name) to get array
   *   - Array   → [pageRef, {name:'XYZ'|…}, x, y, zoom?]
   *               where pageRef is a RefProxy {num, gen}
   */
  async goToDestination(dest: string | unknown[]): Promise<void> {
    if (!this.pdfDocument) return;

    let destArray: unknown[] | null = null;

    if (typeof dest === "string") {
      // Named destination
      destArray = await this.pdfDocument.getDestination(dest);
    } else if (Array.isArray(dest)) {
      destArray = dest;
    }

    if (!destArray || destArray.length === 0) return;

    // destArray[0] is either a page number (integer) or a RefProxy {num, gen}.
    const first = destArray[0];
    let pageIndex: number | null = null;

    if (typeof first === "number") {
      // Direct 0-based page index
      pageIndex = first;
    } else if (first !== null && typeof first === "object" && "num" in first) {
      // pdfjs RefProxy — resolve via getPageIndex (returns 0-based index)
      try {
        pageIndex = await this.pdfDocument.getPageIndex(
          first as { num: number; gen: number }
        );
      } catch {
        return; // unresolvable ref — ignore
      }
    }

    if (pageIndex === null) return;
    // Convert 0-based index → 1-based page number
    this._goToPage(pageIndex + 1);
  }

  /**
   * Attach href / target / rel attributes for an external URL link.
   * Always opens in a new tab (safe default for a reading app).
   */
  addLinkAttributes(
    link: HTMLAnchorElement,
    url: string,
    newWindow?: boolean
  ): void {
    link.href = url;
    // newWindow is often undefined in PDFs — default to new tab for external.
    if (newWindow !== false) {
      link.target = "_blank";
    }
    link.rel = "noopener noreferrer";
  }

  /** Stub: return a no-op href so internal link <a> elements have a valid href. */
  getDestinationHash(_dest: string | unknown[]): string {
    return "#";
  }

  /** Stub: anchor hrefs for named-action links. */
  getAnchorUrl(_anchor: string): string {
    return "#";
  }

  /** Stub: named actions (e.g. "NextPage") — not wired in this minimal impl. */
  executeNamedAction(_action: string): void {
    /* no-op */
  }

  /** Stub: OCG state toggles — not used. */
  executeSetOCGState(_action: unknown): void {
    /* no-op */
  }

  /** Stubs for PDFLinkService interface completeness. */
  get externalLinkEnabled(): boolean {
    return true;
  }
  get externalLinkTarget(): number {
    return 2; // BLANK
  }
  get externalLinkRel(): string {
    return "noopener noreferrer";
  }
  get eventBus(): undefined {
    return undefined;
  }
}

// ------------------------------------------------------------------
// Bootstrap
// ------------------------------------------------------------------

/** A text region the reader marked on the page by dragging a rubber-band box. */
export interface PageSelection {
  /** 1-based page where the selection starts (the anchor side). */
  page: number;
  /**
   * 1-based page where the selection ends (the focus side).
   * Equals `page` for single-page selections; greater than `page` when the
   * selection spans multiple pages.
   */
  endPage: number;
  /** The extracted, reading-order text inside the dragged box. */
  text: string;
}

export interface InitReaderResult {
  /** The headless Reader instance created by initReader. */
  reader: import("../core/reader.js").Reader;
  /**
   * Jump to a page by number: updates Position, scrolls the canvas
   * container, and refreshes the page indicator.
   * This is the single scroll-to-page authority; TOC and other callers
   * use this rather than duplicating scroll logic.
   */
  goToPage(n: number): void;
  /**
   * Enable/disable rubber-band text selection. When enabled the reader can
   * drag a box over a page to pick text; the picked region is highlighted in
   * teal and reported via the onSelection callback.
   */
  setSelectionMode(enabled: boolean): void;
  /** Register a callback fired whenever the current selection changes (null = cleared). */
  onSelection(cb: (sel: PageSelection | null) => void): void;
  /** Remove the teal selection highlight and clear the stored selection. */
  clearSelection(): void;
  /**
   * Mark a contiguous page range in orange (used to show which pages an AI
   * summary covered). Replaces any previous marks.
   */
  markPageRange(startPage: number, endPage: number): void;
  /** Remove all orange page marks. */
  clearPageMarks(): void;
  /**
   * Coarsely highlight the single page currently being narrated (green band).
   * Replaces any previous narration mark. Per ADR-0005: page-level only, no
   * per-word sync.
   */
  markNarrating(page: number): void;
  /** Remove the narration (green) page highlight. */
  clearNarrating(): void;
  /**
   * Immediately clear the reader to a blank/loading state BEFORE fetching a
   * new book's bytes. Call this right after switching to the reader view and
   * BEFORE the network fetch so the old book's pages never stay on screen
   * during the load. Sets the empty-state element to a "Loading…" message and
   * wipes all slots, so the user sees a clean slate instead of the previous
   * book's pages during the fetch + arrayBuffer round-trip.
   */
  beginLoading(): void;
  /**
   * Open a Document programmatically from raw bytes (used when a book is
   * opened from the Library — the bytes come from the backend). Same effect as
   * the file-input flow: builds the scroll layout, reveals the reader, and
   * fires onDocumentOpen. Resolves with the page count.
   */
  openBytes(bytes: Uint8Array): Promise<{ numPages: number }>;
  /**
   * Supply the parsed outline so the reader can derive chapter spans and
   * enable the Previous chapter / Next chapter buttons (Issue #12).
   * Call after openBytes + parseOutline completes.
   */
  setOutline(outline: OutlineNode[]): void;
}

export interface InitReaderOptions {
  /**
   * Called after a Document is successfully opened.
   * Receives the headless reader (with pdfDocument available) and the
   * goToPage function.  Used by the TOC panel to parse the outline and
   * wire up click handlers without duplicating scroll logic.
   */
  onDocumentOpen?: (
    reader: import("../core/reader.js").Reader,
    goToPage: (n: number) => void
  ) => void;
  /**
   * Called whenever the reader's Position changes (scroll, nav, or jump), with
   * the 1-based page number. Used to persist the resume position per book.
   */
  onPositionChange?: (page: number) => void;
}

export async function initReader(
  container: HTMLElement,
  options: InitReaderOptions = {}
): Promise<InitReaderResult> {
  // Elements expected in index.html
  const prevBtn = container.querySelector<HTMLButtonElement>("#btn-prev");
  const nextBtn = container.querySelector<HTMLButtonElement>("#btn-next");
  const prevChapterBtn = container.querySelector<HTMLButtonElement>("#btn-prev-chapter");
  const nextChapterBtn = container.querySelector<HTMLButtonElement>("#btn-next-chapter");
  const pageInput = container.querySelector<HTMLInputElement>("#page-input");
  const pageIndicator =
    container.querySelector<HTMLElement>("#page-indicator");
  const openInput = container.querySelector<HTMLInputElement>("#open-file");
  const emptyState = container.querySelector<HTMLElement>("#empty-state");
  const pageScroll = container.querySelector<HTMLElement>("#page-scroll");
  const canvasContainer =
    container.querySelector<HTMLElement>("#canvas-container");

  if (
    !prevBtn ||
    !nextBtn ||
    !pageInput ||
    !pageIndicator ||
    !openInput ||
    !emptyState ||
    !pageScroll ||
    !canvasContainer
  ) {
    throw new Error("initReader: required DOM elements not found");
  }

  // Re-bind as const so TypeScript retains non-null narrowing inside closures.
  const safePageIndicator: HTMLElement = pageIndicator;
  const safePageInput: HTMLInputElement = pageInput;
  const safeEmptyState: HTMLElement = emptyState;
  const safePageScroll: HTMLElement = pageScroll;
  const safeCanvasContainer: HTMLElement = canvasContainer;

  const reader: Reader = createReader({ workerSrc: WORKER_URL });

  // Chapter spans (Issue #12) — populated via setOutline() after openBytes.
  let chapters: ChapterSpan[] = [];

  // Link service shared across all page annotation layers (Issue #17).
  const linkService = new ReaderLinkService();

  // ------------------------------------------------------------------
  // Per-page slot state
  // ------------------------------------------------------------------

  interface PageSlot {
    /** 1-based page number */
    page: number;
    /** Placeholder element (always in DOM; sized to match rendered page) */
    el: HTMLElement;
    /** Canvas, present only when rendered */
    canvas: HTMLCanvasElement | null;
    /** Selectable text layer (transparent spans over the canvas), when rendered */
    textLayerDiv: HTMLElement | null;
    /**
     * PDF annotation layer (links, etc.) rendered above the text layer.
     * Present only when the page is rendered (Issue #17).
     */
    annotationLayerDiv: HTMLElement | null;
    /** True while a render task is running (prevents double-render) */
    rendering: boolean;
    /** The resolved viewport width at SCALE, set after first getPage call */
    renderedWidth: number | null;
    /** The resolved viewport height at SCALE */
    renderedHeight: number | null;
  }

  const slots: PageSlot[] = [];

  // ------------------------------------------------------------------
  // IntersectionObserver — triggers lazy render / discard
  // ------------------------------------------------------------------

  // We use a single observer on all page slots. rootMargin expands the
  // "visible" region so pages start rendering before they scroll into view.
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        const slotEl = entry.target as HTMLElement;
        const slot = slots.find((s) => s.el === slotEl);
        if (!slot) continue;

        if (entry.isIntersecting) {
          void renderSlot(slot);
        } else {
          // Discard canvas only if the slot is far outside the viewport
          // (we keep a small buffer to avoid thrashing near-view pages).
          const dist = Math.min(
            Math.abs(entry.boundingClientRect.top - entry.rootBounds!.bottom),
            Math.abs(entry.boundingClientRect.bottom - entry.rootBounds!.top)
          );
          if (dist > RENDER_MARGIN_PX * 2 && slot.canvas) {
            slot.canvas.remove();
            slot.canvas = null;
            slot.textLayerDiv?.remove();
            slot.textLayerDiv = null;
            slot.annotationLayerDiv?.remove();
            slot.annotationLayerDiv = null;
            slot.rendering = false;
          }
        }
      }
    },
    {
      root: safeCanvasContainer,
      rootMargin: `${RENDER_MARGIN_PX}px 0px`,
    }
  );

  // ------------------------------------------------------------------
  // Rendering a single page slot
  // ------------------------------------------------------------------

  async function renderSlot(slot: PageSlot): Promise<void> {
    const pdf: PDFDocumentProxy | null = reader.pdfDocument;
    if (!pdf || slot.rendering || slot.canvas) return;

    slot.rendering = true;
    try {
      const pdfPage: PDFPageProxy = await pdf.getPage(slot.page);
      const viewport = pdfPage.getViewport({ scale: SCALE });

      // Store dimensions for placeholder sizing (used by later calls)
      slot.renderedWidth = viewport.width;
      slot.renderedHeight = viewport.height;

      // Size the placeholder if not yet sized
      if (!slot.el.style.width) {
        slot.el.style.width = `${viewport.width}px`;
        slot.el.style.height = `${viewport.height}px`;
      }

      const canvas = document.createElement("canvas");
      const dpr = window.devicePixelRatio || 1;
      canvas.width = Math.round(viewport.width * dpr);
      canvas.height = Math.round(viewport.height * dpr);
      canvas.style.width = `${viewport.width}px`;
      canvas.style.height = `${viewport.height}px`;
      canvas.setAttribute("aria-label", `PDF page ${slot.page}`);

      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("Could not get 2D rendering context");

      slot.el.appendChild(canvas);
      slot.canvas = canvas;

      await pdfPage.render({
        canvas,
        viewport,
        transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
      }).promise;

      // Render a transparent, selectable text layer over the canvas so the
      // reader can highlight text with the cursor like a normal PDF reader
      // (native browser selection — see the .textLayer styles below).
      try {
        const textLayerDiv = document.createElement("div");
        textLayerDiv.className = "textLayer";
        textLayerDiv.style.setProperty("--scale-factor", String(SCALE));
        textLayerDiv.style.setProperty("--total-scale-factor", String(SCALE));
        const textLayer = new TextLayer({
          textContentSource: await pdfPage.getTextContent(),
          container: textLayerDiv,
          viewport,
        });
        await textLayer.render();

        // The bare TextLayer omits the selection-boundary plumbing the pdfjs
        // *viewer* uses, which is why a drag (especially upward) over the
        // absolutely-positioned spans balloons the selection. Re-add it: an
        // .endOfContent backstop + a `selecting` class while the pointer is
        // down (the CSS expands endOfContent to cover the page so empty-gap
        // drags don't jump to far-away spans).
        const endOfContent = document.createElement("div");
        endOfContent.className = "endOfContent";
        textLayerDiv.appendChild(endOfContent);
        textLayerDiv.addEventListener("pointerdown", () => {
          // Mark ALL text layers as `selecting`, not just this page's.
          // This expands every page's .endOfContent backstop to cover its
          // full area (top:0), so cross-page drags don't pull in the empty
          // margins/gaps on other pages and flood them with selection color.
          for (const tl of safePageScroll.querySelectorAll(".textLayer")) {
            tl.classList.add("selecting");
          }
        });

        slot.el.appendChild(textLayerDiv);
        slot.textLayerDiv = textLayerDiv;
      } catch {
        // A failed text layer must never break page rendering — selection is
        // a nice-to-have; the canvas (reading) is the contract.
      }

      // ----------------------------------------------------------------
      // Annotation layer (Issue #17) — renders clickable links ABOVE the
      // text layer. Internal link clicks call goToPage; external URLs open
      // in a new tab. Failure here must never break canvas rendering.
      // ----------------------------------------------------------------
      try {
        const annotations = await pdfPage.getAnnotations();
        if (annotations.length > 0) {
          const annotationLayerDiv = document.createElement("div");
          annotationLayerDiv.className = "annotationLayer";

          const annotationLayer = new AnnotationLayer({
            div: annotationLayerDiv as HTMLDivElement,
            page: pdfPage,
            viewport: viewport.clone({ dontFlip: true }),
            linkService: linkService as unknown as import("pdfjs-dist/types/web/pdf_link_service.js").PDFLinkService,
            // Optional fields we don't use — pass null/undefined so pdfjs
            // can safely skip scripting, accessibility, and form logic.
            accessibilityManager: null,
            annotationCanvasMap: null,
            annotationEditorUIManager: null,
            structTreeLayer: null,
            commentManager: null,
            annotationStorage: null,
          });

          await annotationLayer.render({
            viewport: viewport.clone({ dontFlip: true }),
            div: annotationLayerDiv as HTMLDivElement,
            annotations,
            page: pdfPage,
            linkService: linkService as unknown as import("pdfjs-dist/types/web/pdf_link_service.js").PDFLinkService,
            renderForms: false,
            enableScripting: false,
            hasJSActions: false,
          });

          slot.el.appendChild(annotationLayerDiv);
          slot.annotationLayerDiv = annotationLayerDiv;
        }
      } catch {
        // Annotation layer failures are non-fatal.
      }
    } finally {
      slot.rendering = false;
    }
  }

  // ------------------------------------------------------------------
  // Build scroll layout for a newly loaded document
  // ------------------------------------------------------------------

  async function buildScrollLayout(numPages: number): Promise<void> {
    // Clear previous content
    observer.disconnect();
    safePageScroll.innerHTML = "";
    slots.length = 0;

    // We need at least page 1's dimensions to size placeholders.
    // Fetch page 1 synchronously to get a representative viewport.
    const pdf = reader.pdfDocument!;
    const firstPage = await pdf.getPage(1);
    const firstViewport = firstPage.getViewport({ scale: SCALE });
    const defaultWidth = firstViewport.width;
    const defaultHeight = firstViewport.height;

    for (let i = 1; i <= numPages; i++) {
      const el = document.createElement("div");
      el.className = "page-slot";
      el.dataset["page"] = String(i);
      // Pre-size slots with page 1's dimensions as a reasonable default.
      // renderSlot will correct each slot when it gets the actual viewport.
      el.style.width = `${defaultWidth}px`;
      el.style.height = `${defaultHeight}px`;

      const slot: PageSlot = {
        page: i,
        el,
        canvas: null,
        textLayerDiv: null,
        annotationLayerDiv: null,
        rendering: false,
        renderedWidth: null,
        renderedHeight: null,
      };
      slots.push(slot);
      safePageScroll.appendChild(el);
      observer.observe(el);
    }
  }

  // ------------------------------------------------------------------
  // Position <-> scroll synchronisation
  // ------------------------------------------------------------------

  /**
   * Returns the 1-based page number of whichever slot is currently most
   * visible in the scroll container. Used to keep Position in sync.
   */
  function pageInView(): number {
    const containerRect = safeCanvasContainer.getBoundingClientRect();
    let bestPage = reader.position.page;
    let bestVisible = -1;

    for (const slot of slots) {
      const rect = slot.el.getBoundingClientRect();
      const visibleTop = Math.max(rect.top, containerRect.top);
      const visibleBottom = Math.min(rect.bottom, containerRect.bottom);
      const visiblePx = Math.max(0, visibleBottom - visibleTop);
      if (visiblePx > bestVisible) {
        bestVisible = visiblePx;
        bestPage = slot.page;
      }
    }
    return bestPage;
  }

  /**
   * Scroll the container so the slot for `pageNum` comes into view.
   *
   * Defaults to an INSTANT jump. Smooth-scrolling across a large jump animates
   * through every intervening page (and lazily renders each), which looked like
   * the reader was "enumerating" the whole book — so jumps teleport instead.
   */
  function scrollToPage(pageNum: number, behavior: ScrollBehavior = "instant"): void {
    const slot = slots[pageNum - 1];
    if (!slot) return;
    slot.el.scrollIntoView({ behavior, block: "start" });
  }

  // Throttle the scroll listener so we don't hammer the core on every px.
  let scrollRaf: number | null = null;

  safeCanvasContainer.addEventListener("scroll", () => {
    if (scrollRaf !== null) return;
    scrollRaf = requestAnimationFrame(() => {
      scrollRaf = null;
      const page = pageInView();
      if (page !== reader.position.page) {
        reader.goToPage(page);
        updateUI();
        emitPosition();
        // NOTE: we deliberately do NOT clear orange marks on plain scrolling —
        // that cleared them the instant you nudged the page while reading the
        // summary. Marks now clear only on an explicit jump (prev/next, go-to,
        // TOC, search) or when the next action runs. See maybeClearMarks callers.
      }
    });
  });

  // ------------------------------------------------------------------
  // UI helpers
  // ------------------------------------------------------------------

  function updateUI(): void {
    const total = reader.pdfDocument?.numPages ?? "?";
    safePageIndicator.textContent = `Page ${reader.position.page} of ${total}`;
    safePageInput.value = String(reader.position.page);
    updateChapterButtons();
  }

  /** Enable/disable chapter nav buttons based on whether prev/next chapters exist. */
  function updateChapterButtons(): void {
    if (!prevChapterBtn || !nextChapterBtn) return;
    const page = reader.position.page;
    prevChapterBtn.disabled = chapters.length === 0 || prevChapterStart(chapters, page) === null;
    nextChapterBtn.disabled = chapters.length === 0 || nextChapterStart(chapters, page) === null;
  }

  /** Notify subscribers (resume-position persistence) that Position changed. */
  function emitPosition(): void {
    options.onPositionChange?.(reader.position.page);
  }

  // ------------------------------------------------------------------
  // Navigation controls
  // ------------------------------------------------------------------

  prevBtn.addEventListener("click", () => {
    const target = Math.max(1, reader.position.page - 1);
    reader.goToPage(target);
    updateUI();
    scrollToPage(target);
    emitPosition();
    maybeClearMarks(reader.position.page);
  });

  nextBtn.addEventListener("click", () => {
    const total = reader.pdfDocument?.numPages ?? 1;
    const target = Math.min(total, reader.position.page + 1);
    reader.goToPage(target);
    updateUI();
    scrollToPage(target);
    emitPosition();
    maybeClearMarks(reader.position.page);
  });

  safePageInput.addEventListener("change", () => {
    const n = parseInt(safePageInput.value, 10);
    if (!isNaN(n)) {
      reader.goToPage(n);
      updateUI();
      scrollToPage(reader.position.page);
      emitPosition();
      maybeClearMarks(reader.position.page);
    }
  });

  // Chapter navigation buttons (Issue #12).
  // These are optional elements (disabled attr set in HTML); wire only when present.
  prevChapterBtn?.addEventListener("click", () => {
    const target = prevChapterStart(chapters, reader.position.page);
    if (target === null) return;
    publicGoToPage(target);
  });

  nextChapterBtn?.addEventListener("click", () => {
    const target = nextChapterStart(chapters, reader.position.page);
    if (target === null) return;
    publicGoToPage(target);
  });

  // ------------------------------------------------------------------
  // Document open
  // ------------------------------------------------------------------

  /**
   * Immediately clear the reader to a blank "Loading…" state. Call this right
   * after revealing the reader view and BEFORE fetching the new book's bytes.
   * This prevents the old book's rendered pages from being visible during the
   * network fetch + arrayBuffer round-trip (the flash bug).
   */
  function beginLoading(): void {
    observer.disconnect();
    safePageScroll.innerHTML = "";
    slots.length = 0;
    safePageScroll.classList.remove("active");
    // Show the empty-state element with a transient "Loading…" message so the
    // reader sees a clean placeholder rather than the old book's pages.
    safeEmptyState.textContent = "Loading…";
    safeEmptyState.style.display = "";
    // Clear stale overlay state referencing the old document's slots.
    markedRange = null;
    window.getSelection()?.removeAllRanges();
  }

  /**
   * Open a Document from raw bytes and build the reader UI. Shared by the
   * file-input flow and the Library (which fetches bytes from the backend).
   */
  async function openBytes(bytes: Uint8Array): Promise<{ numPages: number }> {
    // beginLoading() may have already cleared the view; repeat the clear here
    // for the file-input flow (which does not call beginLoading) and as a
    // safety net in case openBytes is called without beginLoading.
    observer.disconnect();
    safePageScroll.innerHTML = "";
    slots.length = 0;
    safePageScroll.classList.remove("active");
    safeEmptyState.style.display = "";
    // Reset stale overlay state that referenced the old document's slots.
    markedRange = null;
    // Clear any painted selection highlights from the old document (the DOM
    // nodes were wiped by innerHTML = "" above, but the native browser
    // selection should also be dropped so it doesn't reference dead nodes).
    window.getSelection()?.removeAllRanges();

    const result = await reader.openDocument(bytes);

    safePageInput.max = String(result.numPages);
    updateUI();

    // Wire the link service to the newly opened PDF document so that
    // internal-destination links can resolve page refs (Issue #17).
    linkService.pdfDocument = reader.pdfDocument;

    // Build the scroll layout (creates placeholders for all pages)
    await buildScrollLayout(result.numPages);

    // Bug 2 fix: hide empty state, show scroll column.
    // Restore the original no-document message (beginLoading may have set it
    // to "Loading…" as a transient placeholder) so it reads correctly if the
    // reader is ever shown without a document again.
    safeEmptyState.innerHTML = "<p>Open a PDF document to start reading.</p>";
    safeEmptyState.style.display = "none";
    safePageScroll.classList.add("active");

    // Scroll to page 1 instantly (no animation on first open)
    scrollToPage(1, "instant");

    // Notify the TOC panel (and any other subscribers) that a new
    // document is open. Do this AFTER buildScrollLayout so that
    // goToPage calls inside the callback work correctly.
    options.onDocumentOpen?.(reader, publicGoToPage);

    return { numPages: result.numPages };
  }

  openInput.addEventListener("change", () => {
    void (async () => {
      const file = openInput.files?.[0];
      if (!file) return;
      const bytes = new Uint8Array(await file.arrayBuffer());
      await openBytes(bytes);
    })();
  });

  /**
   * Public goToPage: jump to page n, update Position + UI, scroll.
   * Used by the TOC sidebar and any other external caller.
   */
  function publicGoToPage(n: number): void {
    reader.goToPage(n);
    updateUI();
    scrollToPage(reader.position.page);
    emitPosition();
    // Jumping somewhere new (TOC, search, summary "go to start") drops stale
    // marks unless we've jumped INTO the marked range (e.g. summary start page).
    maybeClearMarks(reader.position.page);
  }

  // Wire the link service's internal-navigation callback once publicGoToPage
  // is defined (Issue #17).
  linkService.setGoToPage(publicGoToPage);

  // ------------------------------------------------------------------
  // Native text selection (browser highlight over the text layer) +
  // page-range marking (orange).
  // ------------------------------------------------------------------
  injectOverlayStyles();

  let selectionCb: ((sel: PageSelection | null) => void) | null = null;

  // Tracks the page range currently marked orange so we can drop the marks
  // once the reader scrolls away from it.
  let markedRange: { start: number; end: number } | null = null;

  function setSelectionMode(enabled: boolean): void {
    safePageScroll.classList.toggle("picking-text", enabled);
  }

  function clearSelection(): void {
    window.getSelection()?.removeAllRanges();
    for (const el of safePageScroll.querySelectorAll(".selection-mark")) el.remove();
    selectionCb?.(null);
  }

  function clearPageMarks(): void {
    for (const el of safePageScroll.querySelectorAll(".page-mark")) {
      el.remove();
    }
    markedRange = null;
  }

  function maybeClearMarks(page: number): void {
    if (markedRange && (page < markedRange.start || page > markedRange.end)) {
      clearPageMarks();
    }
  }

  function markPageRange(startPage: number, endPage: number): void {
    clearPageMarks();
    for (let p = startPage; p <= endPage; p++) {
      const slot = slots[p - 1];
      if (!slot) continue;
      const mark = document.createElement("div");
      mark.className = "page-mark";
      slot.el.appendChild(mark);
    }
    markedRange = { start: startPage, end: endPage };
  }

  function clearNarrating(): void {
    for (const el of safePageScroll.querySelectorAll(".narrate-mark")) el.remove();
  }

  function markNarrating(page: number): void {
    clearNarrating();
    const slot = slots[page - 1];
    if (!slot) return;
    const mark = document.createElement("div");
    mark.className = "narrate-mark";
    slot.el.appendChild(mark);
  }

  /** The 1-based page a DOM node lives on, or null if outside a page slot. */
  function pageOfNode(node: Node | null): number | null {
    const el: HTMLElement | null =
      node instanceof HTMLElement ? node : (node?.parentElement ?? null);
    const slotEl = el?.closest<HTMLElement>(".page-slot[data-page]") ?? null;
    if (!slotEl) return null;
    const n = parseInt(slotEl.dataset["page"] ?? "", 10);
    return isNaN(n) ? null : n;
  }

  /**
   * Paint a PERSISTENT blue highlight over the selected text. The browser's
   * own ::selection vanishes the moment focus leaves the page (e.g. clicking
   * into the question box), so we mirror it with our own overlay rects that
   * stay until the selection is cleared.
   */
  function paintSelection(range: Range, _page: number): void {
    for (const el of safePageScroll.querySelectorAll(".selection-mark")) el.remove();

    // Collect all page-slot bounding rects once (avoids repeated layout hits).
    const slotRects = slots.map((s) => ({
      slot: s,
      rect: s.el.getBoundingClientRect(),
    }));

    for (const r of range.getClientRects()) {
      // Skip zero/sub-pixel rects.
      if (r.width < 2 || r.height < 2) continue;

      // Find which page slot contains the vertical center of this rect.
      // This correctly attributes rects that span a page break to their page,
      // and skips any rect that falls in the inter-page gap (no slot owns it).
      const cy = r.top + r.height / 2;
      const owner = slotRects.find(
        ({ rect }) => cy >= rect.top && cy <= rect.bottom
      );
      if (!owner) continue;

      // Skip rects that are as wide as the page slot — those come from
      // block-level container elements (the textLayer div itself, markedContent
      // wrappers, etc.) not from individual text glyphs. A text-glyph rect is
      // always narrower than the full column.
      if (r.width >= owner.rect.width * 0.9) continue;

      const mark = document.createElement("div");
      mark.className = "selection-mark";
      mark.style.left = `${r.left - owner.rect.left}px`;
      mark.style.top = `${r.top - owner.rect.top}px`;
      mark.style.width = `${r.width}px`;
      mark.style.height = `${r.height}px`;
      owner.slot.el.appendChild(mark);
    }
  }

  // Release the per-page `selecting` boundary class when the drag ends.
  window.addEventListener("pointerup", () => {
    for (const el of safePageScroll.querySelectorAll(".textLayer.selecting")) {
      el.classList.remove("selecting");
    }
  });

  // Report the current selection (text + page) on selection changes and keep a
  // persistent overlay in sync. A collapsed selection (e.g. clicking into the
  // question box) is ignored so the painted highlight survives.
  //
  // Jerkiness fix: coalesce repaints to one per animation frame. Without this,
  // every `selectionchange` fires a synchronous `paintSelection()` that mixes
  // DOM reads (getBoundingClientRect) with DOM writes (appendChild), forcing a
  // layout reflow on every pointer-move event — causing the "stuck then jumps"
  // behaviour. By scheduling through rAF we batch the repaint once per frame.
  let rafPending = false;
  document.addEventListener("selectionchange", () => {
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(() => {
      rafPending = false;
      const sel = window.getSelection();
      if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return;

      const anchorPage = pageOfNode(sel.anchorNode);
      const focusPage = pageOfNode(sel.focusNode);
      // Require at least one end to be inside a page slot.
      const startPage = anchorPage !== null && focusPage !== null
        ? Math.min(anchorPage, focusPage)
        : (anchorPage ?? focusPage);
      if (startPage === null) return;
      const endPage = anchorPage !== null && focusPage !== null
        ? Math.max(anchorPage, focusPage)
        : startPage;

      const text = sel.toString().replace(/\s+/g, " ").trim();
      if (!text) return;
      paintSelection(sel.getRangeAt(0), startPage);
      selectionCb?.({ page: startPage, endPage, text });
    });
  });

  // Letting go of a selection: a plain click on the page (no drag, so nothing
  // new is selected) or Escape removes the highlight. Clicking elsewhere — the
  // question box, a button — keeps it, as before.
  // (The browser itself does not drop a selection on a click in the page's
  // margins, which are not selectable — so "no drag" is measured here.)
  let pressAt: { x: number; y: number } | null = null;
  safeCanvasContainer.addEventListener("pointerdown", (e) => {
    pressAt = e.button === 0 ? { x: e.clientX, y: e.clientY } : null;
  });
  safeCanvasContainer.addEventListener("click", (e) => {
    const press = pressAt;
    pressAt = null;
    if (!press || !safePageScroll.querySelector(".selection-mark")) return;
    const moved = Math.hypot(e.clientX - press.x, e.clientY - press.y);
    if (moved < 4) clearSelection();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && safePageScroll.querySelector(".selection-mark")) clearSelection();
  });

  return {
    reader,
    goToPage: publicGoToPage,
    setSelectionMode,
    onSelection(cb) {
      selectionCb = cb;
    },
    clearSelection,
    markPageRange,
    clearPageMarks,
    markNarrating,
    clearNarrating,
    beginLoading,
    openBytes,
    setOutline(outline: OutlineNode[]): void {
      const total = reader.pdfDocument?.numPages ?? 0;
      chapters = buildChapters(outline, total);
      updateChapterButtons();
    },
  };
}

// ------------------------------------------------------------------
// Overlay + text-layer styles
// ------------------------------------------------------------------

function injectOverlayStyles(): void {
  if (document.getElementById("reader-overlay-styles")) return;
  const style = document.createElement("style");
  style.id = "reader-overlay-styles";
  style.textContent = `
    /* --- Selectable text layer (transparent spans over the canvas) --- */
    /* Distilled from pdfjs-dist/web/pdf_viewer.css, with a VISIBLE blue
       ::selection (pdfjs defaults it to transparent for its own highlighter). */
    .textLayer {
      position: absolute;
      inset: 0;
      overflow: clip;
      opacity: 1;
      line-height: 1;
      text-align: initial;
      text-size-adjust: none;
      forced-color-adjust: none;
      transform-origin: 0 0;
      z-index: 3;
      caret-color: transparent;
      --total-scale-factor: 1.5;
      --min-font-size: 1;
      --text-scale-factor: calc(var(--total-scale-factor) * var(--min-font-size));
      --min-font-size-inv: calc(1 / var(--min-font-size));
    }
    .textLayer :is(span, br) {
      color: transparent;
      position: absolute;
      white-space: pre;
      cursor: text;
      transform-origin: 0% 0%;
      user-select: text;
    }
    .textLayer > :not(.markedContent),
    .textLayer .markedContent span:not(.markedContent) {
      z-index: 1;
      --font-height: 0;
      font-size: calc(var(--text-scale-factor) * var(--font-height));
      --scale-x: 1;
      --rotate: 0deg;
      transform: rotate(var(--rotate)) scaleX(var(--scale-x)) scale(var(--min-font-size-inv));
    }
    .textLayer .markedContent { display: contents; }
    .textLayer .endOfContent {
      display: block;
      position: absolute;
      inset: 100% 0 0;
      z-index: 0;
      cursor: default;
      user-select: none;
    }
    .textLayer.selecting .endOfContent { top: 0; }
    .textLayer ::selection { background: rgba(80, 140, 240, 0.45); }

    /* --- Annotation layer (Issue #17): clickable links over text layer --- */
    /* z-index 4 puts it above the text layer (z-index 3). The container and
       all section elements are pointer-events: none so text selection drags
       pass through freely. Only the inner <a> elements intercept clicks.
       This matches pdfjs's own viewer approach: links are clickable, but
       text selection via drag still works everywhere on the page. */
    .annotationLayer {
      position: absolute;
      inset: 0;
      overflow: hidden;
      z-index: 4;
      pointer-events: none;
    }
    /* pdfjs renders link <section> inside .annotationLayer. */
    .annotationLayer section {
      position: absolute;
      pointer-events: none;
    }
    /* The clickable <a> inside each link annotation intercepts single clicks. */
    .annotationLayer .linkAnnotation > a {
      position: absolute;
      inset: 0;
      pointer-events: auto;
      /* Subtle visual cue — keeps links discoverable without obscuring text. */
      border-radius: 2px;
      cursor: pointer;
    }
    .annotationLayer .linkAnnotation > a:hover {
      background: rgba(80, 140, 240, 0.15);
      outline: 1px solid rgba(80, 140, 240, 0.4);
    }

    /* Blue: persistent mirror of the text the reader picked (survives the
       native ::selection being cleared when focus leaves the page). */
    .selection-mark {
      position: absolute;
      pointer-events: none;
      z-index: 2;
      background: rgba(80, 140, 240, 0.40);
      border-radius: 1px;
    }

    /* Orange: full-page band over pages an AI summary/answer covered. */
    .page-mark {
      position: absolute;
      pointer-events: none;
      z-index: 2;
      left: 0;
      top: 0;
      width: 100%;
      height: 100%;
      background: rgba(255, 140, 0, 0.16);
      border: 2px solid rgba(255, 140, 0, 0.6);
    }

    /* Green: the page currently being narrated (coarse, page-level — ADR-0005). */
    .narrate-mark {
      position: absolute;
      pointer-events: none;
      z-index: 2;
      left: 0;
      top: 0;
      width: 100%;
      height: 100%;
      background: rgba(60, 200, 120, 0.14);
      border: 2px solid rgba(60, 200, 120, 0.7);
    }
  `;
  document.head.appendChild(style);
}
