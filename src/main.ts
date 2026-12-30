import { initReader } from "./render/renderer.js";
import { initSummaryPanel } from "./render/summary-panel.js";
import { initNarrationPanel } from "./render/narration-panel.js";
import { initTocPanel } from "./render/toc-panel.js";
import { initSearchBar } from "./render/search-bar.js";
import { initLibrary } from "./render/library.js";
import { initTheme } from "./render/theme.js";
import { bookFileUrl, getPosition, listBooks, setPosition, type Book } from "./core/api.js";
import { loadBook } from "./core/book-store.js";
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
// Three-zone header redesign: the label + title now live together in
// #book-label-group (LEFT zone). Toggle the whole group, not individual
// elements. #header-title-sep has been removed from the markup.
// ------------------------------------------------------------------
const bookTitleEl = readerColumn.querySelector<HTMLElement>("#book-title");
const bookLabelGroup = readerColumn.querySelector<HTMLElement>("#book-label-group");

function showBookTitle(title: string): void {
  if (!bookTitleEl) return;
  bookTitleEl.textContent = title;
  if (bookLabelGroup) bookLabelGroup.hidden = false;
}

function hideBookTitle(): void {
  if (!bookTitleEl) return;
  bookTitleEl.textContent = "";
  if (bookLabelGroup) bookLabelGroup.hidden = true;
}

// ------------------------------------------------------------------
// Issue #28 / #37: PDF page background and theme are now both controlled
// via the unified Appearance menu in theme.ts. initTheme() applies both
// persisted choices on load and injects the combined picker button.
// ------------------------------------------------------------------

// ------------------------------------------------------------------
// Theme system: inject the unified Appearance button into the reader header.
// Applied before the first render so there is no flash of wrong colour.
// ------------------------------------------------------------------
const readerHeader = readerColumn.querySelector<HTMLElement>("header");
if (readerHeader) {
  initTheme(readerHeader);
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
// Surviving a page refresh.
//   - Which book is open lives in the address ("#book=3"), so a refresh (or a
//     bookmark) comes back to the book instead of the Library.
//   - Where exactly the reader was — the page and how far down it — lives in
//     this tab's session storage, saved as the reader scrolls. It is finer and
//     fresher than the server's resume position (a page number, saved late).
// ------------------------------------------------------------------
const VIEW_KEY = "reader.view";

interface SavedView {
  bookId: number;
  page: number; // 1-based
  /** How far down that page the top of the window was: 0 = its top, 1 = its end. */
  frac: number;
}

function bookIdInAddress(): number | null {
  const m = /^#book=(\d+)$/.exec(location.hash);
  return m ? Number(m[1]) : null;
}

function setBookInAddress(id: number | null): void {
  const url = id === null ? location.pathname + location.search : `#book=${id}`;
  try { history.replaceState(null, "", url); } catch { /* address stays as is */ }
}

function pageSlot(page: number): HTMLElement | null {
  return canvasContainer!.querySelector<HTMLElement>(`.page-slot[data-page="${page}"]`);
}

function saveView(): void {
  if (currentBookId === null) return;
  const page = readerView.reader.position.page;
  const slot = pageSlot(page);
  if (!slot || slot.offsetHeight === 0) return;
  const frac = (canvasContainer!.scrollTop - slot.offsetTop) / slot.offsetHeight;
  const view: SavedView = { bookId: currentBookId, page, frac: Math.min(Math.max(frac, 0), 1) };
  try { sessionStorage.setItem(VIEW_KEY, JSON.stringify(view)); } catch { /* storage blocked */ }
}

function loadView(bookId: number): SavedView | null {
  try {
    const v = JSON.parse(sessionStorage.getItem(VIEW_KEY) ?? "null") as SavedView | null;
    return v && v.bookId === bookId && v.page >= 1 ? v : null;
  } catch {
    return null;
  }
}

function restoreView(view: SavedView): void {
  readerView.goToPage(view.page);
  const slot = pageSlot(view.page);
  if (slot) canvasContainer!.scrollTop = slot.offsetTop + view.frac * slot.offsetHeight;
}

let viewTimer: ReturnType<typeof setTimeout> | null = null;
canvasContainer.addEventListener("scroll", () => {
  if (viewTimer) return;
  viewTimer = setTimeout(() => { viewTimer = null; saveView(); }, 250);
});
// The last word before the page goes away (a refresh).
window.addEventListener("pagehide", saveView);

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

const companion = initSummaryPanel({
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

  // Read what this tab remembers of this book BEFORE anything scrolls.
  const savedView = loadView(book.id);
  currentBookId = null; // nothing is saved while the new book is loading
  setBookInAddress(book.id);

  // Issue #23: display the book title in the reader header.
  showBookTitle(book.title);

  // Clear the old book's pages BEFORE the network fetch so the user never
  // sees the previous book's content during the fetch + arrayBuffer round-trip.
  readerView.beginLoading();

  // The book's bytes: the browser's own kept copy when the server says it is
  // unchanged, a download otherwise (see core/book-store.ts).
  const { bytes } = await loadBook(bookFileUrl(book.id));
  await readerView.openBytes(bytes);
  currentBookId = book.id;

  // Bind narration to this book and resume the saved reading position.
  narration.setBook(book.id, book.page_count);
  companion.setBook(String(book.id));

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

  if (savedView) {
    // A refresh of this tab: back to the same page, the same distance down it.
    restoreView(savedView);
  } else {
    try {
      const pos = await getPosition(book.id); // 0-based
      if (pos.page > 0) readerView.goToPage(pos.page + 1);
    } catch {
      /* no saved position → start at page 1 */
    }
  }

  // Was this tab listening to this book when it was refreshed? Pick it up at
  // the same place. With Follow on, the narration scrolls the reader to its
  // page; put the window back where it was afterwards.
  if (narration.resumeSaved() && savedView) restoreView(savedView);
}

function returnToLibrary(): void {
  setBookInAddress(null);
  try { sessionStorage.removeItem(VIEW_KEY); } catch { /* storage blocked */ }
  narration.reset();
  companion.setBook(null);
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
    companion.setBook("local");
    libraryView.hidden = true;
    app.hidden = false;
  }
});

// ------------------------------------------------------------------
// A refresh (or a link) with a book in the address: open it straight away,
// without showing the Library first.
// ------------------------------------------------------------------
const bookToReopen = bookIdInAddress();
if (bookToReopen !== null) {
  libraryView.hidden = true;
  app.hidden = false;
  readerView.beginLoading();
  try {
    const book = (await listBooks()).find((b) => b.id === bookToReopen);
    if (!book) throw new Error("the book is no longer in the Library");
    await openBook(book);
  } catch {
    returnToLibrary();
  }
}
