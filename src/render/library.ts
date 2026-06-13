/**
 * library — the Library view (the shelf).
 *
 * An Apple-Books-style grid of book cards: each shows a real cover thumbnail
 * (a PNG of page 0 served by the backend, with a deterministic gradient
 * fallback while/if it fails), plus title and author/page-count, with Add Book
 * (upload) and per-card delete. Picking a card opens the Reader (page-as-cursor,
 * resuming where you left off). Ported from the sibling project's React
 * Library.tsx to vanilla TS. (ADR-0010)
 */
import { listBooks, uploadBook, deleteBook, coverUrl, type Book } from "../core/api.js";
import { applyTheme, THEMES, loadPersistedTheme } from "./theme.js";

export interface LibraryOptions {
  container: HTMLElement;
  /** Called when the reader picks a book to open. */
  onOpen: (book: Book) => void;
}

export interface LibraryController {
  /** Re-fetch and re-render the book list. */
  refresh(): Promise<void>;
}

// Deterministic gradient palettes for the cover fallback (keyed by book id).
const COVER_GRADIENTS = [
  "linear-gradient(145deg, #4e6b9e 0%, #2c3e6b 100%)",
  "linear-gradient(145deg, #7b5ea7 0%, #4a2f6e 100%)",
  "linear-gradient(145deg, #c0785a 0%, #7d3c1e 100%)",
  "linear-gradient(145deg, #5a9e7b 0%, #2a6347 100%)",
  "linear-gradient(145deg, #9e5a7b 0%, #6e2a4a 100%)",
  "linear-gradient(145deg, #7b9e5a 0%, #4a6e2a 100%)",
  "linear-gradient(145deg, #9e845a 0%, #6e4f2a 100%)",
  "linear-gradient(145deg, #5a7b9e 0%, #2a4a6e 100%)",
];

function coverGradient(id: number): string {
  return COVER_GRADIENTS[id % COVER_GRADIENTS.length]!;
}

export function initLibrary(opts: LibraryOptions): LibraryController {
  const { container, onOpen } = opts;
  injectStyles();

  container.innerHTML = `
    <div class="library-root">
      <div class="library-header">
        <h1 class="library-title">📚 Library</h1>
        <div id="library-theme-picker" class="library-theme-picker" role="group" aria-label="Theme"></div>
        <input type="file" id="library-file" accept="application/pdf" class="library-file-input" aria-hidden="true" tabindex="-1" />
        <button id="library-add" class="library-add-btn"><span aria-hidden="true">+</span> Add Book</button>
      </div>
      <section id="library-status" class="library-status-strip" aria-label="Library status"></section>
      <main id="library-main" class="library-main"></main>
    </div>
  `;

  // Inject library appearance (theme swatches) into the header slot.
  const themePicker = container.querySelector<HTMLElement>("#library-theme-picker")!;
  if (themePicker) initLibraryThemePicker(themePicker);

  const fileInput = container.querySelector<HTMLInputElement>("#library-file")!;
  const addBtn = container.querySelector<HTMLButtonElement>("#library-add")!;
  const statusEl = container.querySelector<HTMLElement>("#library-status")!;
  const main = container.querySelector<HTMLElement>("#library-main")!;

  function setStatus(html: string): void {
    statusEl.innerHTML = html;
  }

  function renderBooks(books: Book[]): void {
    if (books.length === 0) {
      main.innerHTML = `
        <div class="library-empty">
          <div class="library-empty-icon" aria-hidden="true">📚</div>
          <p class="library-empty-heading">No books yet</p>
          <p class="library-empty-sub">Your library is empty — Add a book to get started.</p>
        </div>`;
      return;
    }
    const ul = document.createElement("ul");
    ul.className = "library-grid";
    ul.setAttribute("aria-label", "Book list");
    for (const book of books) ul.appendChild(renderCard(book));
    main.innerHTML = "";
    main.appendChild(ul);
  }

  function renderCard(book: Book): HTMLElement {
    const li = document.createElement("li");
    li.className = "library-book-item";
    li.innerHTML = `
      <div class="library-book-card">
        <button type="button" class="library-cover-btn" aria-label="Open ${escapeHtml(book.title)}">
          <div class="library-cover-fallback" style="background:${coverGradient(book.id)}">
            <span class="library-cover-fallback-title">${escapeHtml(book.title)}</span>
          </div>
          <img class="library-cover-img" alt="Cover of ${escapeHtml(book.title)}"
               src="${coverUrl(book.id)}" data-testid="book-cover-${book.id}" />
        </button>
        <button type="button" class="library-delete-btn" aria-label="Delete ${escapeHtml(book.title)}"
                data-testid="delete-book-${book.id}">×</button>
        <div class="library-book-meta">
          <span class="library-book-title">${escapeHtml(book.title)}</span>
          <span class="library-book-author">${book.author ? escapeHtml(book.author) : `${book.page_count} pages`}</span>
        </div>
      </div>`;

    const img = li.querySelector<HTMLImageElement>(".library-cover-img")!;
    img.addEventListener("load", () => img.classList.add("loaded"));
    img.addEventListener("error", () => img.remove()); // fall back to gradient

    li.querySelector<HTMLButtonElement>(".library-cover-btn")!
      .addEventListener("click", () => onOpen(book));
    li.querySelector<HTMLButtonElement>(".library-delete-btn")!
      .addEventListener("click", () => void handleDelete(book));
    return li;
  }

  async function handleDelete(book: Book): Promise<void> {
    if (!window.confirm(`Delete "${book.title}"? This cannot be undone.`)) return;
    try {
      await deleteBook(book.id);
      await refresh();
    } catch (err) {
      setStatus(`<p class="library-error" role="alert">${escapeHtml(String(err))}</p>`);
    }
  }

  addBtn.addEventListener("click", () => fileInput.click());
  fileInput.addEventListener("change", () => {
    void (async () => {
      const file = fileInput.files?.[0];
      fileInput.value = "";
      if (!file) return;
      addBtn.disabled = true;
      setStatus(`<div class="library-upload-progress" aria-live="polite"><span class="library-spinner" aria-hidden="true"></span> Uploading…</div>`);
      try {
        await uploadBook(file);
        setStatus("");
        await refresh();
      } catch (err) {
        setStatus(`<p class="library-error" role="alert">Upload failed — ${escapeHtml(String(err))}</p>`);
      } finally {
        addBtn.disabled = false;
      }
    })();
  });

  async function refresh(): Promise<void> {
    main.innerHTML = `<div class="library-loading" aria-live="polite"><span class="library-spinner" aria-hidden="true"></span> Loading library…</div>`;
    try {
      renderBooks(await listBooks());
    } catch (err) {
      main.innerHTML = `<p class="library-error" role="alert">Failed to load library — ${escapeHtml(String(err))}</p>`;
    }
  }

  void refresh();
  return { refresh };
}

// ------------------------------------------------------------------
// Library theme picker (Issue #37): swatch chips in the library header.
// ------------------------------------------------------------------

function initLibraryThemePicker(container: HTMLElement): void {
  injectLibraryThemeStyles();

  const currentTheme = loadPersistedTheme();

  // Build one chip per theme
  const chips = Object.entries(THEMES).map(([id, scheme]) => {
    const bg = scheme.vars["--bg"] ?? "#888";
    const accent = scheme.vars["--accent"] ?? "#fff";
    const isActive = id === currentTheme;
    return `<button
      class="lib-theme-chip${isActive ? " lib-theme-chip--active" : ""}"
      data-theme-id="${id}"
      aria-pressed="${isActive}"
      aria-label="Theme: ${scheme.label}"
      title="${scheme.label}"
      style="background:${bg};border-color:${isActive ? accent : "transparent"};"
    ></button>`;
  }).join("");

  container.innerHTML = chips;

  container.addEventListener("click", (e) => {
    const chip = (e.target as HTMLElement).closest<HTMLButtonElement>(".lib-theme-chip");
    if (!chip?.dataset["themeId"]) return;
    const id = chip.dataset["themeId"];
    applyTheme(id);
    // Update active state on all chips in this picker
    for (const c of container.querySelectorAll<HTMLButtonElement>(".lib-theme-chip")) {
      const chipId = c.dataset["themeId"];
      const active = chipId === id;
      c.classList.toggle("lib-theme-chip--active", active);
      c.setAttribute("aria-pressed", String(active));
      // Update border to accent of the now-selected theme (or clear it)
      if (active) {
        const accent = THEMES[id]?.vars["--accent"] ?? "var(--accent)";
        c.style.borderColor = accent;
      } else {
        c.style.borderColor = "transparent";
      }
    }
  });
}

function injectLibraryThemeStyles(): void {
  if (document.getElementById("library-theme-styles")) return;
  const style = document.createElement("style");
  style.id = "library-theme-styles";
  style.textContent = `
    .library-theme-picker {
      display: flex;
      align-items: center;
      gap: 0.3rem;
      flex-wrap: wrap;
      margin-right: 0.25rem;
    }
    .lib-theme-chip {
      width: 1.25rem;
      height: 1.25rem;
      border-radius: 4px;
      border: 2px solid transparent;
      cursor: pointer;
      padding: 0;
      transition: border-color 0.15s, transform 0.1s, box-shadow 0.15s;
      box-shadow: 0 1px 3px rgba(0,0,0,0.4);
      outline: none;
    }
    .lib-theme-chip:hover {
      transform: scale(1.18);
      box-shadow: 0 2px 6px rgba(0,0,0,0.55);
    }
    .lib-theme-chip--active {
      box-shadow: 0 0 0 2px var(--accent), 0 1px 3px rgba(0,0,0,0.4);
    }
    .lib-theme-chip:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 2px;
    }
  `;
  document.head.appendChild(style);
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// ------------------------------------------------------------------
// Styles
// ------------------------------------------------------------------

function injectStyles(): void {
  if (document.getElementById("library-styles")) return;
  const style = document.createElement("style");
  style.id = "library-styles";
  style.textContent = `
    #library-view { height: 100%; overflow-y: auto; background: var(--bg); }
    .library-root { max-width: 1100px; margin: 0 auto; padding: 2rem 1.5rem; }
    .library-header { display: flex; align-items: center; gap: 1rem; margin-bottom: 1rem; }
    .library-title { margin: 0; font-size: 1.6rem; color: var(--text-muted); flex: 1; }
    .library-file-input { display: none; }
    .library-add-btn {
      padding: 0.55rem 1.1rem; background: var(--accent2); color: #fff; border: none;
      border-radius: 6px; cursor: pointer; font-size: 0.95rem; font-weight: 600;
    }
    .library-add-btn:hover:not(:disabled) { background: var(--accent2-hover); }
    .library-add-btn:disabled { opacity: 0.5; cursor: not-allowed; }
    .library-status-strip { min-height: 1.2rem; margin-bottom: 0.5rem; }
    .library-error { color: #e87070; font-size: 0.85rem; margin: 0.3rem 0; }
    .library-upload-progress, .library-loading { color: var(--text-muted); font-size: 0.9rem; display: flex; align-items: center; gap: 0.5rem; }
    .library-spinner {
      width: 0.9rem; height: 0.9rem; border: 2px solid var(--surface2); border-top-color: var(--accent2-hover);
      border-radius: 50%; display: inline-block; animation: library-spin 0.8s linear infinite;
    }
    @keyframes library-spin { to { transform: rotate(360deg); } }
    .library-grid {
      list-style: none; margin: 0; padding: 0; display: grid;
      grid-template-columns: repeat(auto-fill, minmax(160px, 1fr)); gap: 1.5rem;
    }
    .library-book-item { position: relative; }
    .library-book-card { position: relative; }
    .library-cover-btn {
      display: block; width: 100%; aspect-ratio: 3 / 4; padding: 0; border: none;
      border-radius: 8px; overflow: hidden; cursor: pointer; position: relative;
      background: #111; box-shadow: 0 4px 18px rgba(0,0,0,0.45);
    }
    .library-cover-btn:hover { outline: 2px solid var(--accent2-hover); }
    .library-cover-fallback {
      position: absolute; inset: 0; display: flex; align-items: center; justify-content: center;
      padding: 0.8rem; text-align: center;
    }
    .library-cover-fallback-title { color: #fff; font-size: 0.9rem; font-weight: 600; }
    .library-cover-img {
      position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover;
      opacity: 0; transition: opacity 0.2s;
    }
    .library-cover-img.loaded { opacity: 1; }
    .library-delete-btn {
      position: absolute; top: 0.4rem; right: 0.4rem; width: 1.7rem; height: 1.7rem;
      border-radius: 50%; border: none; background: rgba(20,20,30,0.8); color: #fff;
      font-size: 1.1rem; line-height: 1; cursor: pointer; opacity: 0; transition: opacity 0.15s;
    }
    .library-book-card:hover .library-delete-btn { opacity: 1; }
    .library-delete-btn:hover { background: #b02a2a; }
    .library-book-meta { display: flex; flex-direction: column; gap: 0.1rem; margin-top: 0.5rem; }
    .library-book-title { color: var(--text); font-size: 0.9rem; font-weight: 600; line-height: 1.25; }
    .library-book-author { color: var(--text-muted); font-size: 0.78rem; opacity: 0.7; }
    .library-empty { text-align: center; color: var(--text-muted); padding: 4rem 1rem; opacity: 0.7; }
    .library-empty-icon { font-size: 3rem; }
    .library-empty-heading { font-size: 1.1rem; color: var(--text); margin: 0.5rem 0 0.2rem; opacity: 0.8; }
    .library-empty-sub { font-size: 0.9rem; margin: 0; }
  `;
  document.head.appendChild(style);
}
