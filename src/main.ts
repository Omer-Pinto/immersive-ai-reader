import { initReader } from "./render/renderer.js";
import { initSummaryPanel } from "./render/summary-panel.js";
import { initNarrationPanel } from "./render/narration-panel.js";
import { initTocPanel } from "./render/toc-panel.js";
import { initSearchBar } from "./render/search-bar.js";
import { initLibrary } from "./render/library.js";
import { initTheme } from "./render/theme.js";
import { bookFileUrl, getPosition, setPosition, type Book } from "./core/api.js";
import { parseOutline } from "./core/outline.js";

const appEl = document.querySelector<HTMLDivElement>("#app");
if (!appEl) throw new Error("Root element #app not found");
const app: HTMLDivElement = appEl;

const libraryEl = document.querySelector<HTMLElement>("#library-view");
if (!libraryEl) throw new Error("Root element #library-view not found");
const libraryView: HTMLElement = libraryEl;

const appBody = app.querySelector<HTMLElement>("#app-body");
if (!appBody) throw new Error("Root element #app-body not found");

const readerColumn = appBody.querySelector<HTMLElement>("#reader-column");
if (!readerColumn) throw new Error("Root element #reader-column not found");

const canvasContainer = readerColumn.querySelector<HTMLElement>("#canvas-container");
if (!canvasContainer) throw new Error("Root element #canvas-container not found");

const backBtn = readerColumn.querySelector<HTMLButtonElement>("#btn-library");
if (!backBtn) throw new Error("Root element #btn-library not found");

// ------------------------------------------------------------------
// Issue #23 / #30: Book title display alongside the persistent app name.
// ------------------------------------------------------------------
const bookTitleEl = readerColumn.querySelector<HTMLElement>("#book-title");
const bookTitleSepEl = readerColumn.querySelector<HTMLElement>("#book-title-sep");

function showBookTitle(title: string): void {
  if (!bookTitleEl) return;
  bookTitleEl.textContent = title;
  bookTitleEl.hidden = false;
  if (bookTitleSepEl) bookTitleSepEl.hidden = false;
}

function hideBookTitle(): void {
  if (!bookTitleEl) return;
  bookTitleEl.textContent = "";
  bookTitleEl.hidden = true;
  if (bookTitleSepEl) bookTitleSepEl.hidden = true;
}

// ------------------------------------------------------------------
// Issue #28: PDF page background control (independent of UI theme).
// Persisted in localStorage. Applied as a CSS custom property on <html>
// so the canvas filter rule in index.html picks it up automatically.
// ------------------------------------------------------------------
const PDF_BG_STORAGE_KEY = "reader-pdf-bg";

const PDF_BG_OPTIONS: { id: string; label: string; filter: string }[] = [
  { id: "white", label: "White", filter: "none" },
  { id: "dark",  label: "Dark",  filter: "invert(1) hue-rotate(180deg)" },
  { id: "sepia", label: "Sepia", filter: "sepia(0.5) brightness(0.95)" },
];

function applyPdfBg(bgId: string): void {
  const opt = PDF_BG_OPTIONS.find((o) => o.id === bgId) ?? PDF_BG_OPTIONS[0]!;
  document.documentElement.style.setProperty("--pdf-bg-filter", opt.filter);
  try { localStorage.setItem(PDF_BG_STORAGE_KEY, bgId); } catch { /* ignore */ }
  // Update picker active state (find the picker anywhere in the document)
  for (const btn of document.querySelectorAll<HTMLButtonElement>(".pdf-bg-btn")) {
    btn.classList.toggle("pdf-bg-btn--active", btn.dataset["bgId"] === bgId);
    btn.setAttribute("aria-pressed", String(btn.dataset["bgId"] === bgId));
  }
}

function initPdfBgControl(headerEl: HTMLElement): void {
  if (headerEl.querySelector("#pdf-bg-picker")) return; // idempotent

  const savedBg = (() => {
    try { return localStorage.getItem(PDF_BG_STORAGE_KEY) ?? "white"; } catch { return "white"; }
  })();

  const wrap = document.createElement("div");
  wrap.id = "pdf-bg-picker";
  wrap.setAttribute("aria-label", "PDF page background");
  wrap.setAttribute("role", "group");
  wrap.innerHTML = `
    <span class="pdf-bg-label">Page</span>
    ${PDF_BG_OPTIONS.map((o) =>
      `<button class="pdf-bg-btn${o.id === savedBg ? " pdf-bg-btn--active" : ""}" data-bg-id="${o.id}" aria-pressed="${o.id === savedBg}" title="PDF page: ${o.label}">${o.label}</button>`
    ).join("")}
  `;

  // Inject the style once
  if (!document.getElementById("pdf-bg-styles")) {
    const style = document.createElement("style");
    style.id = "pdf-bg-styles";
    style.textContent = `
      #pdf-bg-picker {
        display: flex;
        align-items: center;
        gap: 0.25rem;
        flex-shrink: 0;
      }
      .pdf-bg-label {
        font-size: 0.78rem;
        color: var(--text-muted);
        padding-right: 0.2rem;
        white-space: nowrap;
      }
      .pdf-bg-btn {
        padding: 0.3rem 0.55rem;
        background: var(--surface2);
        color: var(--text);
        border: 1px solid transparent;
        border-radius: 4px;
        cursor: pointer;
        font-size: 0.78rem;
        line-height: 1;
        transition: background 0.12s, border-color 0.12s;
      }
      .pdf-bg-btn:hover {
        background: var(--border);
      }
      .pdf-bg-btn--active {
        border-color: var(--accent);
        color: var(--accent);
        font-weight: 600;
      }
    `;
    document.head.appendChild(style);
  }

  wrap.addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>(".pdf-bg-btn");
    if (btn?.dataset["bgId"]) applyPdfBg(btn.dataset["bgId"]);
  });

  headerEl.appendChild(wrap);
  applyPdfBg(savedBg); // apply immediately
}

// ------------------------------------------------------------------
// Theme system: inject the picker button into the reader header.
// Applied before the first render so there is no flash of wrong colour.
// ------------------------------------------------------------------
const readerHeader = readerColumn.querySelector<HTMLElement>("header");
if (readerHeader) {
  initTheme(readerHeader);
  initPdfBgControl(readerHeader);
}

// ------------------------------------------------------------------
// The currently open book + debounced resume-position persistence.
// Backend pages are 0-based; the reader is 1-based.
// ------------------------------------------------------------------
let currentBookId: number | null = null;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
const POSITION_DEBOUNCE_MS = 500;

function persistPosition(readerPage1Based: number): void {
  if (currentBookId === null) return;
  const bookId = currentBookId;
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    void setPosition(bookId, readerPage1Based - 1).catch(() => {
      /* best-effort: a failed position save must never break reading */
    });
  }, POSITION_DEBOUNCE_MS);
}

// ------------------------------------------------------------------
// Reader stack (built once; reused for every opened book).
// ------------------------------------------------------------------
const tocController = initTocPanel({ container: appBody, readerColumn });
const searchController = initSearchBar({ readerColumn, canvasContainer });

const readerView = await initReader(readerColumn, {
  onDocumentOpen: (r, goToPage) => {
    void tocController.onDocumentOpen(r, goToPage);
    if (r.pdfDocument) {
      searchController.onDocumentOpen(r.pdfDocument, goToPage);
    }
  },
  onPositionChange: (page) => {
    persistPosition(page);
    tocController.onPageChange(page);
    narration.onPageChange(page);
  },
});

initSummaryPanel({
  container: appBody,
  reader: readerView.reader,
  view: {
    setSelectionMode: readerView.setSelectionMode,
    onSelection: readerView.onSelection,
    clearSelection: readerView.clearSelection,
    markPageRange: readerView.markPageRange,
    clearPageMarks: readerView.clearPageMarks,
    goToPage: readerView.goToPage,
  },
});

const narration = initNarrationPanel({
  container: readerColumn,
  reader: readerView.reader,
  view: {
    markNarrating: readerView.markNarrating,
    clearNarrating: readerView.clearNarrating,
    goToPage: readerView.goToPage,
  },
});

// ------------------------------------------------------------------
// Library view + view switching.
// ------------------------------------------------------------------
const library = initLibrary({
  container: libraryView,
  onOpen: (book) => void openBook(book),
});

async function openBook(book: Book): Promise<void> {
  // Switch to the Reader view first so the canvas has layout to size against.
  libraryView.hidden = true;
  app.hidden = false;

  currentBookId = book.id;

  // Issue #23: display the book title in the reader header.
  showBookTitle(book.title);

  // Fetch the stored PDF bytes from the backend and render them.
  const res = await fetch(bookFileUrl(book.id));
  const bytes = new Uint8Array(await res.arrayBuffer());
  await readerView.openBytes(bytes);

  // Bind narration to this book and resume the saved reading position.
  narration.setBook(book.id, book.page_count);

  // Parse the outline and supply chapter spans to the narration panel
  // (record chapter modes) and reader (chapter nav buttons).
  if (readerView.reader.pdfDocument) {
    parseOutline(readerView.reader.pdfDocument)
      .then((outline) => {
        narration.setOutline(outline);
        readerView.setOutline(outline);
      })
      .catch(() => { /* no outline → chapter modes fall back to current page */ });
  }

  try {
    const pos = await getPosition(book.id); // 0-based
    if (pos.page > 0) readerView.goToPage(pos.page + 1);
  } catch {
    /* no saved position → start at page 1 */
  }
}

function returnToLibrary(): void {
  narration.reset();
  currentBookId = null;
  hideBookTitle();
  app.hidden = true;
  libraryView.hidden = false;
  void library.refresh();
}

backBtn.addEventListener("click", returnToLibrary);

// Fallback: opening a local file directly (the reader's hidden #open-file input)
// reveals the Reader without going through the Library. Such ad-hoc documents
// have no backend book, so narration (which needs a book id) stays unavailable.
const openInput = readerColumn.querySelector<HTMLInputElement>("#open-file");
openInput?.addEventListener("change", () => {
  if (openInput.files?.[0]) {
    currentBookId = null;
    narration.reset();
    libraryView.hidden = true;
    app.hidden = false;
  }
});
