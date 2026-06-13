/**
 * toc-panel.ts — clickable Table of Contents sidebar.
 *
 * Responsibilities:
 *   - Inject a LEFT sidebar with a "Contents" toggle button in the header.
 *   - When a Document is opened, parse its embedded outline (NO LLM, ADR-0003)
 *     and render the tree as a nested, indented, clickable list.
 *   - Clicking an entry calls the renderer's goToPage() — no duplicated scroll
 *     logic.
 *   - If the PDF has no outline, show a "No contents in this PDF" placeholder.
 *   - The sidebar is hidden by default; toggled by the Contents button.
 *
 * Layout: the TOC sidebar sits to the LEFT of #reader-column.
 * The #app-body flex row becomes: [toc-sidebar] [#reader-column] [#ai-panel]
 *
 * Wiring contract (see main.ts):
 *   1. Call initTocPanel() → receives a TocController with `onDocumentOpen`.
 *   2. Pass TocController.onDocumentOpen as the onDocumentOpen callback in
 *      InitReaderOptions when calling initReader().
 *   3. The renderer calls it after a Document loads, passing the PDFDocumentProxy
 *      (via the reader) and the renderer's goToPage function.
 */
import type { Reader } from "../core/reader.js";
import { parseOutline, type OutlineNode } from "../core/outline.js";

// ------------------------------------------------------------------
// Public API
// ------------------------------------------------------------------

export interface TocPanelOptions {
  /**
   * The #app-body element that contains #reader-column.
   * The TOC sidebar will be prepended into this element.
   */
  container: HTMLElement;
  /**
   * The #reader-column element — used to find the header where the
   * "Contents" toggle button is injected.
   */
  readerColumn: HTMLElement;
}

/** Returned by initTocPanel; wire onDocumentOpen into the renderer. */
export interface TocController {
  /**
   * Call this from the renderer's onDocumentOpen callback.
   * Receives the reader (to access pdfDocument) and the renderer's
   * goToPage function (the single scroll authority).
   */
  onDocumentOpen(reader: Reader, goToPage: (n: number) => void): Promise<void>;

  /**
   * Call this whenever the reader's current page changes (scroll, nav, narration).
   * Highlights the TOC entry whose page range contains `page` and scrolls it
   * into view without yanking the user around.
   */
  onPageChange(page: number): void;
}

/**
 * Inject and wire the TOC sidebar into the app layout.
 *
 * Returns a {@link TocController} whose `onDocumentOpen` method must be
 * passed to `initReader`'s `onDocumentOpen` option.
 *
 * Idempotent: safe to call once.
 */
export function initTocPanel(opts: TocPanelOptions): TocController {
  const { container, readerColumn } = opts;

  // Guard against double-init
  if (container.querySelector("#toc-panel")) {
    // Return a no-op controller if already initialised (idempotency)
    return {
      async onDocumentOpen() {
        /* no-op */
      },
      onPageChange() {
        /* no-op */
      },
    };
  }

  injectStyles();

  // ------------------------------------------------------------------
  // Build the sidebar element
  // ------------------------------------------------------------------
  const panel = document.createElement("aside");
  panel.id = "toc-panel";
  panel.setAttribute("aria-label", "Table of Contents");
  panel.setAttribute("aria-hidden", "true");
  panel.innerHTML = `
    <div class="toc-panel-inner">
      <div class="toc-header">
        <span class="toc-title">Contents</span>
      </div>
      <div id="toc-content" class="toc-content">
        <p class="toc-placeholder">Open a document to see its contents.</p>
      </div>
    </div>
  `;

  // Insert TOC panel BEFORE #reader-column inside #app-body
  container.insertBefore(panel, readerColumn);

  // ------------------------------------------------------------------
  // Contents toggle button in the reader's header
  // ------------------------------------------------------------------
  const header = readerColumn.querySelector<HTMLElement>("header");
  if (header) {
    const toggleBtn = document.createElement("button");
    toggleBtn.id = "btn-toc-toggle";
    toggleBtn.setAttribute("aria-controls", "toc-panel");
    toggleBtn.setAttribute("aria-expanded", "false");
    toggleBtn.textContent = "Contents";
    // Insert as the second child (after the h1)
    const h1 = header.querySelector("h1");
    if (h1 && h1.nextSibling) {
      header.insertBefore(toggleBtn, h1.nextSibling);
    } else {
      header.appendChild(toggleBtn);
    }

    toggleBtn.addEventListener("click", () => {
      const isOpen = panel.classList.toggle("toc-panel--open");
      panel.setAttribute("aria-hidden", isOpen ? "false" : "true");
      toggleBtn.setAttribute("aria-expanded", isOpen ? "true" : "false");
      toggleBtn.classList.toggle("toc-toggle--active", isOpen);
    });
  }

  // ------------------------------------------------------------------
  // TOC content element reference
  // ------------------------------------------------------------------
  const tocContent = panel.querySelector<HTMLElement>("#toc-content")!;

  // ------------------------------------------------------------------
  // Flat list of navigable entries for active-page tracking.
  // Sorted ascending by page; rebuilt on each document open.
  // Each entry holds the 1-based start page and the button element.
  // ------------------------------------------------------------------
  let flatEntries: Array<{ page: number; btn: HTMLElement }> = [];

  // ------------------------------------------------------------------
  // Return the controller
  // ------------------------------------------------------------------
  return {
    async onDocumentOpen(reader: Reader, goToPage: (n: number) => void): Promise<void> {
      const pdf = reader.pdfDocument;
      if (!pdf) return;

      // Parse the outline — deterministic, zero LLM tokens (ADR-0003)
      const outline = await parseOutline(pdf);

      // Reset flat entries for the new document
      flatEntries = [];

      // Render the tree (or "no contents" state)
      tocContent.innerHTML = "";
      if (outline.length === 0) {
        const msg = document.createElement("p");
        msg.className = "toc-empty";
        msg.textContent = "No contents in this PDF.";
        tocContent.appendChild(msg);
      } else {
        const tree = buildTreeElement(outline, goToPage, 0, flatEntries);
        tocContent.appendChild(tree);
        // Keep sorted by page ascending (buildTreeElement visits depth-first;
        // sorting ensures the binary-search logic below is always correct).
        flatEntries.sort((a, b) => a.page - b.page);
      }
    },

    onPageChange(page: number): void {
      if (flatEntries.length === 0) return;

      // Find the last entry whose start page <= current page.
      // That is the active section in the TOC.
      let activeIdx = -1;
      for (let i = 0; i < flatEntries.length; i++) {
        if (flatEntries[i]!.page <= page) {
          activeIdx = i;
        }
      }

      // Remove previous active highlight
      for (const entry of flatEntries) {
        entry.btn.classList.remove("toc-entry--active");
      }

      // Apply new highlight and scroll into view (without yanking user)
      if (activeIdx >= 0) {
        const activeBtn = flatEntries[activeIdx]!.btn;
        activeBtn.classList.add("toc-entry--active");
        activeBtn.scrollIntoView({ block: "nearest" });
      }
    },
  };
}

// ------------------------------------------------------------------
// Tree DOM builder
// ------------------------------------------------------------------

function buildTreeElement(
  nodes: OutlineNode[],
  goToPage: (n: number) => void,
  depth: number,
  flatEntries: Array<{ page: number; btn: HTMLElement }>
): HTMLElement {
  const ul = document.createElement("ul");
  ul.className =
    depth === 0 ? "toc-list toc-list--root" : "toc-list toc-list--nested";

  for (const node of nodes) {
    const li = document.createElement("li");
    li.className = "toc-item";

    if (node.page !== null) {
      const btn = document.createElement("button");
      btn.className = "toc-entry";
      btn.setAttribute("data-toc-page", String(node.page));
      btn.style.paddingLeft = `${0.75 + depth * 1}rem`;
      btn.textContent = node.title;
      btn.addEventListener("click", () => {
        goToPage(node.page!);
      });
      li.appendChild(btn);
      // Register in flat list for active-page tracking
      flatEntries.push({ page: node.page, btn });
    } else {
      // Non-navigable entry (no resolvable destination)
      const span = document.createElement("span");
      span.className = "toc-entry toc-entry--disabled";
      span.style.paddingLeft = `${0.75 + depth * 1}rem`;
      span.textContent = node.title;
      li.appendChild(span);
    }

    // Recursively build children
    if (node.children.length > 0) {
      li.appendChild(buildTreeElement(node.children, goToPage, depth + 1, flatEntries));
    }

    ul.appendChild(li);
  }

  return ul;
}

// ------------------------------------------------------------------
// Styles
// ------------------------------------------------------------------

function injectStyles(): void {
  if (document.getElementById("toc-panel-styles")) return;

  const style = document.createElement("style");
  style.id = "toc-panel-styles";
  style.textContent = `
    /* TOC sidebar — collapsed by default */
    #toc-panel {
      width: 0;
      flex-shrink: 0;
      overflow: hidden;
      background: #16213e;
      border-right: 0 solid #0f3460;
      display: flex;
      flex-direction: column;
      transition: width 0.2s ease, border-right-width 0.2s ease;
    }
    #toc-panel.toc-panel--open {
      width: 260px;
      border-right-width: 1px;
      overflow-y: auto;
    }
    .toc-panel-inner {
      width: 260px;
      padding: 1rem 0;
      display: flex;
      flex-direction: column;
      gap: 0.5rem;
    }
    .toc-header {
      padding: 0 1rem 0.5rem;
      border-bottom: 1px solid #0f3460;
    }
    .toc-title {
      font-size: 0.78rem;
      font-weight: 600;
      color: #a0a0b0;
      text-transform: uppercase;
      letter-spacing: 0.04em;
    }
    .toc-content {
      overflow-y: auto;
      flex: 1;
    }
    .toc-placeholder,
    .toc-empty {
      padding: 1rem;
      font-size: 0.82rem;
      color: #606070;
      margin: 0;
    }
    /* Reset list styles */
    .toc-list {
      list-style: none;
      margin: 0;
      padding: 0;
    }
    .toc-item {
      display: flex;
      flex-direction: column;
    }
    /* Clickable entry */
    .toc-entry {
      display: block;
      width: 100%;
      padding: 0.38rem 0.75rem;
      background: none;
      border: none;
      color: #c0c8d8;
      font-size: 0.84rem;
      text-align: left;
      cursor: pointer;
      line-height: 1.4;
      font-family: inherit;
      word-break: break-word;
    }
    button.toc-entry:hover {
      background: #0f3460;
      color: #e0e8f8;
    }
    button.toc-entry:focus-visible {
      outline: 2px solid #a8d8ea;
      outline-offset: -2px;
    }
    /* Non-navigable (no destination) */
    .toc-entry--disabled {
      color: #50566a;
      cursor: default;
      font-style: italic;
    }
    /* Active page highlight */
    button.toc-entry--active {
      background: #1a3a6a;
      color: #e8f0ff;
      border-left: 3px solid #a8d8ea;
    }
    button.toc-entry--active:hover {
      background: #1f4580;
    }
    /* Contents toggle button in the header */
    #btn-toc-toggle {
      padding: 0.4rem 0.9rem;
      background: #0f3460;
      color: #e0e0e0;
      border: none;
      border-radius: 4px;
      cursor: pointer;
      font-size: 0.85rem;
      transition: background 0.15s;
    }
    #btn-toc-toggle:hover {
      background: #1a5276;
    }
    #btn-toc-toggle.toc-toggle--active {
      background: #1a5276;
      color: #a8d8ea;
    }
  `;
  document.head.appendChild(style);
}
