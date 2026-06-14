/**
 * toc-panel.ts — clickable Table of Contents sidebar.
 *
 * Responsibilities:
 *   - Inject a LEFT sidebar with a "Contents" toggle button in the header.
 *   - When a Document is opened, parse its embedded outline (NO LLM, ADR-0003)
 *     and render the tree as a nested, indented, collapsible, clickable tree.
 *   - Clicking an entry calls the renderer's goToPage() — no duplicated scroll
 *     logic.
 *   - If the PDF has no outline, show a "No contents in this PDF" placeholder.
 *   - The sidebar is hidden by default; toggled by the Contents button.
 *
 * Collapsible tree behaviour (Issue #11):
 *   - Top-level (chapter) entries are always visible; their children start
 *     collapsed.
 *   - Auto-expansion: as the current page changes, the panel opens the
 *     ancestor path to the active entry (the chain from root down to the
 *     currently-active node) and collapses other branches. Only the active
 *     chapter is expanded; within it, only the sub-chapter path to the current
 *     position is open — sibling branches that don't contain the current page
 *     stay collapsed.
 *   - Manual toggle: clicking the disclosure chevron (▶/▼) on any node
 *     manually expands or collapses it. Manual expansion is respected until
 *     the current position moves out of the chapter entirely.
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
   * Also auto-expands the ancestor path to the active entry.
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

  // Helper: open or close the panel and keep ARIA/class in sync.
  function setPanelOpen(open: boolean): void {
    panel.classList.toggle("toc-panel--open", open);
    panel.setAttribute("aria-hidden", open ? "false" : "true");
    const toggleBtn = header?.querySelector<HTMLButtonElement>("#btn-toc-toggle");
    if (toggleBtn) {
      toggleBtn.setAttribute("aria-expanded", open ? "true" : "false");
      toggleBtn.classList.toggle("toc-toggle--active", open);
    }
  }

  if (header) {
    const toggleBtn = document.createElement("button");
    toggleBtn.id = "btn-toc-toggle";
    toggleBtn.setAttribute("aria-controls", "toc-panel");
    toggleBtn.setAttribute("aria-expanded", "false");
    toggleBtn.setAttribute("aria-label", "Contents");
    toggleBtn.setAttribute("data-tip", "Contents");
    // ≡ — a clean "list / contents" glyph (U+2261 identical-to / triple bar)
    toggleBtn.textContent = "≡";

    // Contents is the left sidebar's affordance, so its toggle lives at the
    // VERY far left of the header — before the Library icon and everything
    // else. (insertBefore firstChild = prepend.)
    if (header.firstChild) {
      header.insertBefore(toggleBtn, header.firstChild);
    } else {
      header.appendChild(toggleBtn);
    }

    toggleBtn.addEventListener("click", () => {
      const isOpen = !panel.classList.contains("toc-panel--open");
      setPanelOpen(isOpen);
      // Opening Contents must always reflect the current location immediately.
      if (isOpen) applyActivePage(lastKnownPage);
    });
  }

  // ------------------------------------------------------------------
  // Close (×) button inside the panel header
  // ------------------------------------------------------------------
  const tocHeader = panel.querySelector<HTMLElement>(".toc-header");
  if (tocHeader) {
    const closeBtn = document.createElement("button");
    closeBtn.className = "toc-close-btn";
    closeBtn.setAttribute("aria-label", "Close contents panel");
    closeBtn.setAttribute("data-tip", "Close");
    closeBtn.textContent = "×"; // ×
    closeBtn.addEventListener("click", () => {
      setPanelOpen(false);
    });
    tocHeader.appendChild(closeBtn);
  }

  // ------------------------------------------------------------------
  // TOC content element reference
  // ------------------------------------------------------------------
  const tocContent = panel.querySelector<HTMLElement>("#toc-content")!;

  // ------------------------------------------------------------------
  // Flat list of navigable entries for active-page tracking.
  // Sorted ascending by page; rebuilt on each document open.
  // Each entry holds the 1-based start page, the button element,
  // and the index path from root to this node (for ancestor tracking).
  // ------------------------------------------------------------------
  interface FlatEntry {
    page: number;
    btn: HTMLElement;
    /** Index path from root: e.g. [0, 2, 1] means nodes[0].children[2].children[1] */
    path: number[];
  }
  let flatEntries: FlatEntry[] = [];

  // The most recent reader page we've been told about. Tracked even before the
  // tree finishes building (parseOutline is async) so the FIRST highlight isn't
  // lost when the resume-position goToPage fires before the tree exists.
  let lastKnownPage = 1;

  // ------------------------------------------------------------------
  // Tree metadata: for each node (identified by its path string) we
  // track whether its children list is currently expanded.
  // ------------------------------------------------------------------
  // Map from path key (JSON-stringified path) → expanded state.
  let expandedState: Map<string, boolean> = new Map();

  function pathKey(path: number[]): string {
    return JSON.stringify(path);
  }

  function isExpanded(path: number[]): boolean {
    return expandedState.get(pathKey(path)) ?? false;
  }

  function setExpanded(path: number[], value: boolean): void {
    expandedState.set(pathKey(path), value);
  }

  // ------------------------------------------------------------------
  // Apply expanded/collapsed state to all child <ul> elements.
  // This walks the treeItems and shows/hides child lists.
  // ------------------------------------------------------------------
  interface TreeItem {
    path: number[];
    childList: HTMLElement | null;
    toggle: HTMLElement | null;
  }
  let treeItems: TreeItem[] = [];

  function applyExpandedState(): void {
    for (const item of treeItems) {
      if (item.childList === null) continue;
      const expanded = isExpanded(item.path);
      if (expanded) {
        item.childList.classList.remove("toc-list--collapsed");
        item.childList.classList.add("toc-list--expanded");
        if (item.toggle) item.toggle.textContent = "▼";
      } else {
        item.childList.classList.add("toc-list--collapsed");
        item.childList.classList.remove("toc-list--expanded");
        if (item.toggle) item.toggle.textContent = "▶";
      }
    }
  }

  // ------------------------------------------------------------------
  // Given a set of ancestor paths (the "active path"), expand only those
  // nodes and collapse all others at the SAME parent level.
  //
  // Strategy: walk treeItems. For each item that has children:
  //   - If its path is in the active ancestor set, expand it.
  //   - Otherwise, collapse it.
  //
  // "Active ancestor set" = all path prefixes of the active entry's path.
  // ------------------------------------------------------------------
  function expandActivePath(activePath: number[]): void {
    // Build set of keys for all strict prefixes of the active path.
    // e.g. active = [0, 2, 1] → ancestors = { "[]" removed, "[0]", "[0,2]" }
    // We expand a node when its own path is a strict prefix of activePath
    // (i.e. it IS an ancestor of the active node).
    const ancestorKeys = new Set<string>();
    for (let len = 1; len <= activePath.length; len++) {
      ancestorKeys.add(pathKey(activePath.slice(0, len)));
    }

    for (const item of treeItems) {
      if (item.childList === null) continue;
      // The node at item.path should be expanded if it IS an ancestor of active.
      // Ancestor means: item.path is a strict prefix of activePath.
      // i.e. item.path.length < activePath.length AND matches prefix.
      const key = pathKey(item.path);
      const shouldBeExpanded = ancestorKeys.has(key);
      setExpanded(item.path, shouldBeExpanded);
    }
    applyExpandedState();
  }

  // ------------------------------------------------------------------
  // Highlight + expand the entry whose page range contains `page`.
  // Shared by onPageChange, the document-open hook, and panel-open so the
  // current location is always reflected — including the very first time.
  // ------------------------------------------------------------------
  function applyActivePage(page: number): void {
    if (flatEntries.length === 0) return;

    // Find the last entry whose start page <= current page.
    let activeIdx = -1;
    for (let i = 0; i < flatEntries.length; i++) {
      if (flatEntries[i]!.page <= page) activeIdx = i;
    }

    for (const entry of flatEntries) {
      entry.btn.classList.remove("toc-entry--active");
    }

    if (activeIdx >= 0) {
      const active = flatEntries[activeIdx]!;
      active.btn.classList.add("toc-entry--active");
      expandActivePath(active.path);
      active.btn.scrollIntoView({ block: "nearest" });
    }
  }

  // ------------------------------------------------------------------
  // Return the controller
  // ------------------------------------------------------------------
  return {
    async onDocumentOpen(reader: Reader, goToPage: (n: number) => void): Promise<void> {
      const pdf = reader.pdfDocument;
      if (!pdf) return;

      // Parse the outline — deterministic, zero LLM tokens (ADR-0003)
      const outline = await parseOutline(pdf);

      // Reset state for the new document
      flatEntries = [];
      treeItems = [];
      expandedState = new Map();

      // Render the tree (or "no contents" state)
      tocContent.innerHTML = "";
      if (outline.length === 0) {
        const msg = document.createElement("p");
        msg.className = "toc-empty";
        msg.textContent = "No contents in this PDF.";
        tocContent.appendChild(msg);
      } else {
        const tree = buildTreeElement(outline, goToPage, 0, [], flatEntries, treeItems, isExpanded, setExpanded, applyExpandedState);
        tocContent.appendChild(tree);
        // Keep sorted by page ascending (buildTreeElement visits depth-first;
        // sorting ensures the active-entry scan is always correct).
        flatEntries.sort((a, b) => a.page - b.page);
        // Apply initial collapsed state (all nodes start collapsed)
        applyExpandedState();
        // Immediately reflect the CURRENT reader page (resume position), so the
        // panel shows the right location the first time it's opened — not only
        // after the next navigation. reader.position is the live source of truth
        // and, by the time the async tree is built, already holds the resume page.
        lastKnownPage = reader.position.page;
        applyActivePage(lastKnownPage);
      }
    },

    onPageChange(page: number): void {
      lastKnownPage = page;
      applyActivePage(page);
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
  pathPrefix: number[],
  flatEntries: Array<{ page: number; btn: HTMLElement; path: number[] }>,
  treeItems: Array<{ path: number[]; childList: HTMLElement | null; toggle: HTMLElement | null }>,
  isExpanded: (path: number[]) => boolean,
  setExpanded: (path: number[], value: boolean) => void,
  applyExpandedState: () => void,
): HTMLElement {
  const ul = document.createElement("ul");
  ul.className =
    depth === 0 ? "toc-list toc-list--root" : "toc-list toc-list--nested toc-list--collapsed";

  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]!;
    const nodePath = [...pathPrefix, i];

    const li = document.createElement("li");
    li.className = "toc-item";

    // Row: [toggle?] [entry-label]
    const row = document.createElement("div");
    row.className = "toc-row";

    // Disclosure toggle button (only for nodes with children)
    let toggleEl: HTMLElement | null = null;
    if (node.children.length > 0) {
      const toggleBtn = document.createElement("button");
      toggleBtn.className = "toc-toggle";
      toggleBtn.setAttribute("aria-label", isExpanded(nodePath) ? "Collapse" : "Expand");
      toggleBtn.textContent = isExpanded(nodePath) ? "▼" : "▶";
      toggleBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        const nowExpanded = !isExpanded(nodePath);
        setExpanded(nodePath, nowExpanded);
        applyExpandedState();
      });
      toggleEl = toggleBtn;
      row.appendChild(toggleBtn);
    } else {
      // Spacer so entry text aligns with rows that have toggles
      const spacer = document.createElement("span");
      spacer.className = "toc-toggle-spacer";
      row.appendChild(spacer);
    }

    if (node.page !== null) {
      const btn = document.createElement("button");
      btn.className = "toc-entry";
      btn.setAttribute("data-toc-page", String(node.page));
      btn.style.paddingLeft = `${0.75 + depth * 1}rem`;
      btn.textContent = node.title;
      btn.addEventListener("click", () => {
        goToPage(node.page!);
      });
      row.appendChild(btn);
      // Register in flat list for active-page tracking
      flatEntries.push({ page: node.page, btn, path: nodePath });
    } else {
      // Non-navigable entry (no resolvable destination)
      const span = document.createElement("span");
      span.className = "toc-entry toc-entry--disabled";
      span.style.paddingLeft = `${0.75 + depth * 1}rem`;
      span.textContent = node.title;
      row.appendChild(span);
    }

    li.appendChild(row);

    // Recursively build children
    let childList: HTMLElement | null = null;
    if (node.children.length > 0) {
      childList = buildTreeElement(
        node.children,
        goToPage,
        depth + 1,
        nodePath,
        flatEntries,
        treeItems,
        isExpanded,
        setExpanded,
        applyExpandedState,
      );
      li.appendChild(childList);
    }

    // Register this node in the treeItems list for expand/collapse management
    treeItems.push({ path: nodePath, childList, toggle: toggleEl });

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
      background: var(--surface);
      border-right: 0 solid var(--border);
      display: flex;
      flex-direction: column;
      transition: width 0.2s ease, border-right-width 0.2s ease;
    }
    #toc-panel.toc-panel--open {
      width: 320px;
      border-right-width: 1px;
      overflow-y: auto;
    }
    .toc-panel-inner {
      width: 320px;
      padding: 1rem 0;
      display: flex;
      flex-direction: column;
      gap: 0.5rem;
    }
    .toc-header {
      padding: 0 1rem 0.5rem;
      border-bottom: 1px solid var(--border);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.5rem;
    }
    .toc-title {
      font-size: 0.78rem;
      font-weight: 600;
      color: var(--text-muted);
      text-transform: uppercase;
      letter-spacing: 0.04em;
      flex: 1;
    }
    /* Close (×) button inside the panel header */
    .toc-close-btn {
      flex-shrink: 0;
      padding: 0 0.3rem;
      background: none;
      border: none;
      color: var(--text-muted);
      font-size: 1.1rem;
      line-height: 1;
      cursor: pointer;
      border-radius: 3px;
      opacity: 0.6;
      font-family: inherit;
    }
    .toc-close-btn:hover {
      opacity: 1;
      color: var(--text);
      background: var(--surface2);
    }
    .toc-close-btn:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 1px;
    }
    .toc-content {
      overflow-y: auto;
      flex: 1;
    }
    .toc-placeholder,
    .toc-empty {
      padding: 1rem;
      font-size: 0.82rem;
      color: var(--text-muted);
      opacity: 0.6;
      margin: 0;
    }
    /* Reset list styles */
    .toc-list {
      list-style: none;
      margin: 0;
      padding: 0;
    }
    /* Collapse/expand child lists */
    .toc-list--collapsed {
      display: none;
    }
    .toc-list--expanded {
      display: block;
    }
    .toc-item {
      display: flex;
      flex-direction: column;
    }
    /* Row containing toggle + entry */
    .toc-row {
      display: flex;
      align-items: baseline;
    }
    /* Disclosure toggle */
    .toc-toggle {
      flex-shrink: 0;
      width: 1.5rem;
      padding: 0;
      background: none;
      border: none;
      color: var(--text-muted);
      opacity: 0.5;
      font-size: 0.6rem;
      cursor: pointer;
      text-align: center;
      line-height: 1;
      font-family: inherit;
      align-self: center;
    }
    .toc-toggle:hover {
      color: var(--accent);
      opacity: 1;
    }
    .toc-toggle-spacer {
      flex-shrink: 0;
      width: 1.5rem;
      display: inline-block;
    }
    /* Clickable entry */
    .toc-entry {
      display: block;
      flex: 1;
      min-width: 0;
      padding: 0.38rem 0.75rem 0.38rem 0;
      background: none;
      border: none;
      color: var(--text);
      opacity: 0.85;
      font-size: 0.84rem;
      text-align: left;
      cursor: pointer;
      line-height: 1.4;
      font-family: inherit;
      word-break: break-word;
    }
    button.toc-entry:hover {
      background: var(--surface2);
      opacity: 1;
    }
    button.toc-entry:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: -2px;
    }
    /* Non-navigable (no destination) */
    .toc-entry--disabled {
      color: var(--text-muted);
      opacity: 0.4;
      cursor: default;
      font-style: italic;
    }
    /* Active page highlight */
    button.toc-entry--active {
      background: var(--surface2);
      color: var(--text);
      opacity: 1;
      border-left: 3px solid var(--accent);
    }
    button.toc-entry--active:hover {
      background: var(--border);
    }
    /* Contents toggle icon button in the header */
    #btn-toc-toggle {
      flex-shrink: 0;
      padding: 0.35rem 0.55rem;
      background: var(--surface2);
      color: var(--text);
      border: none;
      border-radius: 4px;
      cursor: pointer;
      /* ≡ needs a slightly larger font so it reads clearly as an icon */
      font-size: 1.15rem;
      line-height: 1;
      transition: background 0.15s, color 0.15s;
    }
    #btn-toc-toggle:hover {
      background: var(--border);
    }
    #btn-toc-toggle:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 2px;
    }
    #btn-toc-toggle.toc-toggle--active {
      background: var(--border);
      color: var(--accent);
    }
  `;
  document.head.appendChild(style);
}
