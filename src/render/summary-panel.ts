/**
 * ai-panel (summary-panel.ts) — DOM wiring for the unified AI panel.
 *
 * One box, one action:
 *   - The reader types into a single textarea.
 *   - Empty box  → SUMMARISE the current window (a behind-the-scenes prompt).
 *   - Non-empty  → ASK that question, grounded in the current window.
 *
 * The "window" is chosen by Granularity:
 *   - Page          → N pages from the current Position (marked orange).
 *   - Selected text → whatever the reader highlighted on the page (native
 *                     browser selection over the text layer).
 *
 * Source (grounding) selects where the answer's facts come from: Book (only the
 * window), Web (web_search, no book text), or Both.
 *
 * Per ADR-0003: no AI call until the reader clicks Run.
 * Per ADR-0006: BYO key from .env, direct browser → OpenAI call.
 *
 * Layout (Task #34): #ai-panel is a RIGHT slide-in panel, closed by default.
 * A ✨ toggle button is injected into the reader header. The panel slides in
 * from the right when the .ai-panel--open class is toggled.
 */
import type { PDFDocumentProxy } from "pdfjs-dist";
import type { Reader } from "../core/reader.js";
import type { PageSelection } from "./renderer.js";
import { extractPageWindow } from "../core/text-extraction.js";
import {
  runAiAction,
  loadKeyStatus,
  saveModel,
  loadModel,
  DEFAULT_MODEL,
  MissingApiKeyError,
  LlmApiError,
} from "../core/llm.js";
import type { AiSource, AiMode } from "../core/llm.js";

// ------------------------------------------------------------------
// Types
// ------------------------------------------------------------------

/**
 * The subset of the renderer's controller the panel needs for visual marking
 * and chosen-text selection. Optional so the panel still works headless in
 * fixtures that don't wire the renderer.
 */
export interface ReaderViewControls {
  setSelectionMode(enabled: boolean): void;
  onSelection(cb: (sel: PageSelection | null) => void): void;
  clearSelection(): void;
  markPageRange(startPage: number, endPage: number): void;
  clearPageMarks(): void;
  goToPage(n: number): void;
}

export interface AiPanelOptions {
  /** The container element that holds the panel (usually #app-body or a sidebar). */
  container: HTMLElement;
  /** The headless reader — used to read current Position. */
  reader: Reader;
  /** Renderer controls for visual marking + chosen-text selection. */
  view?: ReaderViewControls;
}

type Granularity = "page" | "selection";

/** The instruction sent when the reader leaves the box empty. */
const SUMMARISE_INSTRUCTION =
  "Summarise the following passage in 3–5 sentences, preserving the key ideas " +
  "and any important terms. Do not add information that is not in the passage.";

/** Number of characters shown from each end of a long selection preview. */
const PREVIEW_END_CHARS = 45;

/**
 * Render a selection as "start words … end words" so the reader can see both
 * boundaries of what was picked (and spot over-capture). Short selections are
 * shown whole.
 */
function endsPreview(text: string): string {
  const t = text.replace(/\s+/g, " ").trim();
  if (t.length <= PREVIEW_END_CHARS * 2 + 5) return t;
  return `${t.slice(0, PREVIEW_END_CHARS).trim()} … ${t.slice(-PREVIEW_END_CHARS).trim()}`;
}

// ------------------------------------------------------------------
// Bootstrap
// ------------------------------------------------------------------

/**
 * Inject and wire the AI panel into the given container.
 * Idempotent: calling it twice won't duplicate the panel.
 */
export function initSummaryPanel(opts: AiPanelOptions): void {
  const { container, reader, view } = opts;

  if (container.querySelector("#ai-panel") ?? container.querySelector("#summary-panel")) return;

  injectStyles();

  // ------------------------------------------------------------------
  // Task #34 — Inject the ✨ toggle button into the reader header
  // ------------------------------------------------------------------
  const readerHeader = opts.container.querySelector<HTMLElement>("#reader-column header");
  if (readerHeader && !readerHeader.querySelector("#btn-ai-toggle")) {
    const toggleBtn = document.createElement("button");
    toggleBtn.id = "btn-ai-toggle";
    toggleBtn.setAttribute("aria-label", "AI Companion");
    toggleBtn.setAttribute("data-tip", "AI Companion");
    toggleBtn.setAttribute("aria-controls", "ai-panel");
    toggleBtn.setAttribute("aria-expanded", "false");
    toggleBtn.textContent = "✨";
    // Place at the right end of the header
    readerHeader.appendChild(toggleBtn);

    toggleBtn.addEventListener("click", () => {
      const panel = container.querySelector<HTMLElement>("#ai-panel");
      if (!panel) return;
      const isOpen = panel.classList.toggle("ai-panel--open");
      panel.setAttribute("aria-hidden", isOpen ? "false" : "true");
      toggleBtn.setAttribute("aria-expanded", isOpen ? "true" : "false");
      toggleBtn.classList.toggle("ai-toggle--active", isOpen);
    });
  }

  // ------------------------------------------------------------------
  // Build the panel element
  // ------------------------------------------------------------------
  const panel = document.createElement("aside");
  panel.id = "ai-panel";
  panel.setAttribute("aria-label", "AI Companion panel");
  panel.setAttribute("aria-hidden", "true");
  panel.innerHTML = buildPanelHTML();
  container.appendChild(panel);

  // ------------------------------------------------------------------
  // Close button inside the panel
  // ------------------------------------------------------------------
  const closeBtn = panel.querySelector<HTMLButtonElement>("#ai-panel-close")!;
  closeBtn.addEventListener("click", () => {
    panel.classList.remove("ai-panel--open");
    panel.setAttribute("aria-hidden", "true");
    const toggleBtn = container.querySelector<HTMLElement>("#btn-ai-toggle");
    if (toggleBtn) {
      toggleBtn.setAttribute("aria-expanded", "false");
      toggleBtn.classList.remove("ai-toggle--active");
    }
  });

  // ------------------------------------------------------------------
  // Element references
  // ------------------------------------------------------------------
  const keyStatus = panel.querySelector<HTMLElement>("#ai-key-status")!;

  const granPage = panel.querySelector<HTMLInputElement>("#ai-granularity-page")!;
  const granSelection = panel.querySelector<HTMLInputElement>("#ai-granularity-selection")!;
  const numNInput = panel.querySelector<HTMLInputElement>("#ai-num-n")!;
  const numWrap = panel.querySelector<HTMLElement>("#ai-num-wrap")!;
  const selectHint = panel.querySelector<HTMLElement>("#ai-select-hint")!;
  const selectStatus = panel.querySelector<HTMLElement>("#ai-select-status")!;

  const questionInput = panel.querySelector<HTMLTextAreaElement>("#ai-question")!;

  const sourceWeb = panel.querySelector<HTMLInputElement>("#ai-source-web")!;
  const sourceBoth = panel.querySelector<HTMLInputElement>("#ai-source-both")!;

  const modelSelect = panel.querySelector<HTMLSelectElement>("#ai-model")!;

  const runBtn = panel.querySelector<HTMLButtonElement>("#ai-run-btn")!;
  const resultArea = panel.querySelector<HTMLElement>("#ai-result")!;
  const statusArea = panel.querySelector<HTMLElement>("#ai-status")!;

  // ------------------------------------------------------------------
  // Key status
  // ------------------------------------------------------------------
  // The key lives on the server now; ask the backend whether it's configured.
  let hasKey = false;
  keyStatus.textContent = "Checking OpenAI key…";
  keyStatus.dataset["hasKey"] = "false";
  void loadKeyStatus().then((ok) => {
    hasKey = ok;
    keyStatus.textContent = ok
      ? "OpenAI key loaded on the server"
      : "No OpenAI key — set OPENAI_API_KEY on the server and restart";
    keyStatus.dataset["hasKey"] = ok ? "true" : "false";
  });

  // ------------------------------------------------------------------
  // Model: load persisted value
  // ------------------------------------------------------------------
  modelSelect.value = loadModel();
  // If a previously-saved model is no longer offered (e.g. the removed
  // gpt-5.5-pro), the select ends up with an empty value — fall back to the
  // default so we never POST an empty/invalid model.
  if (!modelSelect.value) {
    modelSelect.value = DEFAULT_MODEL;
    saveModel(DEFAULT_MODEL);
  }
  modelSelect.addEventListener("change", () => saveModel(modelSelect.value));

  // ------------------------------------------------------------------
  // Current chosen-text selection (native highlight on the page)
  // ------------------------------------------------------------------
  let currentSelection: PageSelection | null = null;

  view?.onSelection((sel) => {
    currentSelection = sel;
    if (sel && sel.text.trim()) {
      // Show both ENDS of the pick ("start … end") so you can immediately see
      // exactly where the selection begins and ends — and catch over-capture.
      // For multi-page selections show the full page range (e.g. "pp.28–29").
      const pageLabel = sel.endPage > sel.page
        ? `pp.${sel.page}–${sel.endPage}`
        : `p.${sel.page}`;
      selectStatus.textContent =
        `Picked ${sel.text.length} chars on ${pageLabel}: "${endsPreview(sel.text)}"`;
      selectStatus.dataset["picked"] = "true";
    } else {
      selectStatus.textContent = "Highlight text on the page with your cursor to pick it.";
      selectStatus.dataset["picked"] = "false";
    }
  });

  // ------------------------------------------------------------------
  // Granularity UI
  // ------------------------------------------------------------------
  function currentGranularity(): Granularity {
    return granSelection.checked ? "selection" : "page";
  }

  function updateGranularityUI(): void {
    const g = currentGranularity();
    // The page-count input lives inline with the Page radio and only shows
    // when Page is chosen (it's irrelevant to a text selection).
    numWrap.style.display = g === "page" ? "" : "none";
    selectHint.style.display = g === "selection" ? "" : "none";
    view?.setSelectionMode(g === "selection");
    if (g !== "selection") view?.clearSelection();
  }

  granPage.addEventListener("change", updateGranularityUI);
  granSelection.addEventListener("change", updateGranularityUI);
  updateGranularityUI();

  // ------------------------------------------------------------------
  // Run action
  // ------------------------------------------------------------------
  runBtn.addEventListener("click", () => void handleRun());

  async function handleRun(): Promise<void> {
    const pdf: PDFDocumentProxy | null = reader.pdfDocument;
    const question = questionInput.value.trim();
    const mode: AiMode = question ? "ask" : "summarize";
    const instruction = question || SUMMARISE_INSTRUCTION;

    let source: AiSource = "book";
    if (sourceWeb.checked) source = "web";
    else if (sourceBoth.checked) source = "both";

    const model = modelSelect.value || DEFAULT_MODEL;
    if (!hasKey) {
      showStatus(
        "No OpenAI key — set OPENAI_API_KEY on the server and restart.",
        "error"
      );
      return;
    }

    // Web-only with no question: nothing to summarise from the web.
    if (source === "web" && !question) {
      showStatus("Type a question — Web source has no book passage to summarise.", "error");
      return;
    }

    let windowText = "";
    const needsBook = source === "book" || source === "both";

    if (needsBook) {
      if (!pdf) {
        showStatus("Open a Document first.", "error");
        return;
      }

      runBtn.disabled = true;
      resultArea.textContent = "";
      const g = currentGranularity();

      try {
        if (g === "selection") {
          if (!currentSelection || !currentSelection.text.trim()) {
            showStatus("Highlight some text on the page first.", "error");
            runBtn.disabled = false;
            return;
          }
          view?.clearPageMarks();
          windowText = currentSelection.text;
          const actionPageLabel = currentSelection.endPage > currentSelection.page
            ? `pp.${currentSelection.page}–${currentSelection.endPage}`
            : `p.${currentSelection.page}`;
          showStatus(`${verb(mode)} your selection on ${actionPageLabel}…`, "info");
        } else {
          // page
          const numN = parseInt(numNInput.value, 10);
          if (isNaN(numN) || numN < 1) {
            showStatus("Enter a valid number of pages (≥ 1).", "error");
            runBtn.disabled = false;
            return;
          }
          showStatus("Extracting text…", "info");
          const { text, startPage, endPage } = await extractPageWindow({
            pdf,
            startPage: reader.position.page,
            numPages: numN,
          });
          if (!text) {
            showStatus("No text found in the selected page range.", "error");
            runBtn.disabled = false;
            return;
          }
          windowText = text;
          view?.clearSelection();
          view?.markPageRange(startPage, endPage);
          view?.goToPage(startPage);
          showStatus(`${verb(mode)} pages ${startPage}–${endPage} (orange)…`, "info");
        }
      } catch (err) {
        showStatus(`Extraction error: ${String(err)}`, "error");
        runBtn.disabled = false;
        return;
      }
    } else {
      // Web-only
      runBtn.disabled = true;
      resultArea.textContent = "";
      showStatus("Searching the web…", "info");
    }

    try {
      const result = await runAiAction({ mode, instruction, windowText, source, model });
      resultArea.textContent = result;
      showStatus("Done.", "success");
    } catch (err) {
      if (err instanceof MissingApiKeyError) {
        showStatus(
          "No OpenAI key — set OPENAI_API_KEY on the server and restart.",
          "error"
        );
      } else if (err instanceof LlmApiError) {
        showStatus(`API error (${err.status}): ${err.message}`, "error");
      } else {
        showStatus(`Error: ${err instanceof Error ? err.message : String(err)}`, "error");
      }
    } finally {
      runBtn.disabled = false;
    }
  }

  function verb(mode: AiMode): string {
    return mode === "ask" ? "Asking about" : "Summarising";
  }

  function showStatus(message: string, type: "info" | "error" | "success"): void {
    statusArea.textContent = message;
    statusArea.dataset["type"] = type;
  }
}

// ------------------------------------------------------------------
// HTML template
// ------------------------------------------------------------------

function buildPanelHTML(): string {
  // Prices are $/1M tokens (input/output), so the choice isn't a guessing game.
  // Expensive frontier models (gpt-5.5 / gpt-5.5-pro) were removed on purpose.
  const models = [
    { value: "gpt-5.4-nano", label: "gpt-5.4-nano · $0.20/$1.25 (default)" },
    { value: "gpt-4o-mini", label: "gpt-4o-mini · cheapest $0.15/$0.60" },
    { value: "gpt-5.4-mini", label: "gpt-5.4-mini · $0.75/$4.50" },
  ];

  const modelOptions = models
    .map(
      (m) =>
        `<option value="${m.value}"${m.value === DEFAULT_MODEL ? " selected" : ""}>${m.label}</option>`
    )
    .join("\n        ");

  return `
    <div class="ai-panel-inner">

      <!-- Panel header with title and close button -->
      <div class="ai-panel-header">
        <span class="ai-panel-title">✨ AI Companion</span>
        <button id="ai-panel-close" class="ai-panel-close-btn" aria-label="Close AI Companion" data-tip="Close">&#x2715;</button>
      </div>

      <!-- API key status — always visible so the user knows if it's missing -->
      <div class="ai-key-row">
        <span id="ai-key-status" class="ai-key-status"></span>
      </div>

      <!-- ── WINDOW ── What text the action runs on -->
      <div class="ai-group">
        <div class="ai-group-label">Window</div>

        <div class="ai-radio-col">
          <label class="ai-radio-label">
            <input type="radio" name="ai-granularity" id="ai-granularity-selection" value="selection" checked />
            <span class="ai-radio-text">
              Selected text
              <span class="ai-mark-swatch ai-mark-swatch--selection" title="blue highlight"></span>
            </span>
          </label>

          <label class="ai-radio-label">
            <input type="radio" name="ai-granularity" id="ai-granularity-page" value="page" />
            <span class="ai-radio-text">
              <span id="ai-num-wrap" class="ai-num-wrap">
                <input type="number" id="ai-num-n" class="ai-input ai-input-small" min="1" max="50" value="1" />
              </span>
              page(s) from here
              <span class="ai-mark-swatch ai-mark-swatch--page" title="marked orange"></span>
            </span>
          </label>
        </div>

        <div class="ai-select-hint" id="ai-select-hint">
          <span id="ai-select-status">Highlight text on the page with your cursor to pick it.</span>
        </div>
      </div>

      <!-- ── SOURCE ── Where the facts come from -->
      <div class="ai-group">
        <div class="ai-group-label">Source</div>
        <div class="ai-radio-row">
          <label class="ai-radio-label">
            <input type="radio" name="ai-source" id="ai-source-book" value="book" checked />
            <span class="ai-radio-text">Book</span>
          </label>
          <label class="ai-radio-label ai-radio-label--disabled">
            <input type="radio" name="ai-source" id="ai-source-web" value="web" disabled />
            <span class="ai-radio-text">Web</span>
          </label>
          <label class="ai-radio-label ai-radio-label--disabled">
            <input type="radio" name="ai-source" id="ai-source-both" value="both" disabled />
            <span class="ai-radio-text">Both</span>
          </label>
        </div>
        <span class="ai-disabled-note">Web &amp; Both are off until their behaviour is re-specced.</span>
      </div>

      <!-- ── MODEL ── -->
      <div class="ai-group">
        <label for="ai-model" class="ai-group-label">Model</label>
        <select id="ai-model" class="ai-select">
          ${modelOptions}
        </select>
      </div>

      <!-- ── QUESTION ── The one box -->
      <div class="ai-group ai-group--question">
        <textarea
          id="ai-question"
          class="ai-textarea"
          rows="3"
          placeholder="Ask anything about what you're reading. Say nothing and I'll summarise nicely…"
        ></textarea>
      </div>

      <!-- ── RUN ── Action + feedback -->
      <div class="ai-run-area">
        <button id="ai-run-btn" class="ai-btn-primary">Run</button>
        <div id="ai-status" class="ai-status"></div>
        <div id="ai-result" class="ai-result" aria-live="polite"></div>
      </div>

    </div>
  `;
}

// ------------------------------------------------------------------
// Styles
// ------------------------------------------------------------------

function injectStyles(): void {
  if (document.getElementById("ai-panel-styles")) return;

  const style = document.createElement("style");
  style.id = "ai-panel-styles";
  style.textContent = `
    /* ----------------------------------------------------------------
       App layout: reader column + AI panel side-by-side.
       The AI panel collapses to width:0 when closed (mirrors TOC pattern).
    ---------------------------------------------------------------- */
    #reader-column {
      flex: 1;
      min-width: 0;
      display: flex;
      flex-direction: column;
    }

    /* ----------------------------------------------------------------
       AI panel — collapsed by default (Task #34)
    ---------------------------------------------------------------- */
    #ai-panel {
      width: 0;
      flex-shrink: 0;
      overflow: hidden;
      background: var(--surface);
      border-left: 0 solid var(--border);
      display: flex;
      flex-direction: column;
      transition: width 0.22s ease, border-left-width 0.22s ease;
    }
    #ai-panel.ai-panel--open {
      width: 320px;
      border-left-width: 1px;
      overflow-y: auto;
    }

    /* ----------------------------------------------------------------
       Toggle button in the reader header (Task #34)
    ---------------------------------------------------------------- */
    #btn-ai-toggle {
      padding: 0.3rem 0.65rem;
      background: var(--surface2);
      color: var(--text);
      border: none;
      border-radius: 4px;
      cursor: pointer;
      font-size: 1rem;
      line-height: 1;
      transition: background 0.15s;
      flex-shrink: 0;
      margin-left: auto;
    }
    #btn-ai-toggle:hover {
      background: var(--border);
    }
    #btn-ai-toggle.ai-toggle--active {
      background: var(--border);
      outline: 2px solid var(--accent);
      outline-offset: 1px;
    }

    /* ----------------------------------------------------------------
       Panel inner layout (Task #35 — visual hierarchy refactor)
    ---------------------------------------------------------------- */
    .ai-panel-inner {
      width: 320px;
      padding: 0 0 1.5rem;
      display: flex;
      flex-direction: column;
      gap: 0;
    }

    /* Panel header row */
    .ai-panel-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 0.85rem 1rem 0.75rem;
      border-bottom: 1px solid var(--border);
      flex-shrink: 0;
    }
    .ai-panel-title {
      font-size: 0.9rem;
      font-weight: 700;
      color: var(--accent);
      letter-spacing: 0.01em;
    }
    .ai-panel-close-btn {
      background: none;
      border: none;
      color: var(--text-muted);
      font-size: 0.95rem;
      cursor: pointer;
      padding: 0.2rem 0.35rem;
      border-radius: 3px;
      line-height: 1;
      transition: background 0.12s, color 0.12s;
    }
    .ai-panel-close-btn:hover {
      background: var(--surface2);
      color: var(--text);
    }

    /* API key status pill */
    .ai-key-row {
      padding: 0.5rem 1rem 0.45rem;
      border-bottom: 1px solid var(--border);
      background: var(--surface);
    }
    .ai-key-status {
      font-size: 0.73rem;
      color: #e87070;
      display: block;
    }
    .ai-key-status[data-has-key="true"] {
      color: #7ec8a0;
    }

    /* ----------------------------------------------------------------
       Control groups (Window / Source / Model / Question)
    ---------------------------------------------------------------- */
    .ai-group {
      padding: 0.8rem 1rem 0.7rem;
      border-bottom: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      gap: 0.45rem;
    }
    .ai-group--question {
      border-bottom: none;
      padding-bottom: 0.4rem;
    }
    .ai-group-label {
      font-size: 0.7rem;
      font-weight: 600;
      color: var(--text-muted);
      text-transform: uppercase;
      letter-spacing: 0.06em;
    }

    /* Radio controls */
    .ai-radio-col {
      display: flex;
      flex-direction: column;
      gap: 0.3rem;
    }
    .ai-radio-row {
      display: flex;
      gap: 0.6rem;
      flex-wrap: wrap;
    }
    .ai-radio-label {
      display: flex;
      align-items: center;
      gap: 0.4rem;
      font-size: 0.84rem;
      color: var(--text);
      cursor: pointer;
    }
    .ai-radio-label--disabled {
      color: var(--text-muted);
      opacity: 0.4;
      cursor: not-allowed;
    }
    .ai-radio-text {
      display: flex;
      align-items: center;
      gap: 0.3rem;
    }
    .ai-disabled-note {
      font-size: 0.7rem;
      color: var(--text-muted);
      opacity: 0.5;
      font-style: italic;
    }

    /* Color swatches next to granularity labels */
    .ai-mark-swatch {
      display: inline-block;
      width: 0.65rem;
      height: 0.65rem;
      border-radius: 2px;
      vertical-align: middle;
      flex-shrink: 0;
    }
    .ai-mark-swatch--page {
      background: rgba(255, 140, 0, 0.5);
      border: 1px solid rgba(255, 140, 0, 0.9);
    }
    .ai-mark-swatch--selection {
      background: rgba(80, 140, 240, 0.5);
      border: 1px solid rgba(80, 140, 240, 0.9);
    }

    /* Page-count number input inline with radio */
    .ai-num-wrap {
      display: inline-flex;
      align-items: center;
    }
    .ai-input {
      padding: 0.3rem 0.45rem;
      background: var(--surface2);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 4px;
      font-size: 0.84rem;
    }
    .ai-input-small {
      width: 3.2rem;
      text-align: center;
      padding: 0.15rem 0.25rem;
    }

    /* Selection pick hint */
    .ai-select-hint {
      font-size: 0.76rem;
      color: var(--text-muted);
      line-height: 1.45;
    }
    #ai-select-status[data-picked="true"] {
      color: var(--accent);
    }

    /* Model select */
    .ai-select {
      padding: 0.35rem 0.5rem;
      background: var(--surface2);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 4px;
      font-size: 0.83rem;
      width: 100%;
    }

    /* Textarea */
    .ai-textarea {
      width: 100%;
      padding: 0.5rem 0.6rem;
      background: var(--surface2);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 6px;
      font-size: 0.84rem;
      resize: vertical;
      font-family: inherit;
      line-height: 1.5;
      transition: border-color 0.15s;
    }
    .ai-textarea:focus {
      outline: none;
      border-color: var(--accent);
    }

    /* ----------------------------------------------------------------
       Run area — prominent action zone
    ---------------------------------------------------------------- */
    .ai-run-area {
      padding: 0.85rem 1rem 0;
      display: flex;
      flex-direction: column;
      gap: 0.55rem;
    }
    .ai-btn-primary {
      width: 100%;
      padding: 0.6rem 1rem;
      background: var(--accent);
      color: var(--surface);
      border: none;
      border-radius: 6px;
      cursor: pointer;
      font-size: 0.92rem;
      font-weight: 700;
      letter-spacing: 0.02em;
      transition: opacity 0.15s, filter 0.15s;
    }
    .ai-btn-primary:hover:not(:disabled) {
      filter: brightness(1.1);
    }
    .ai-btn-primary:disabled {
      opacity: 0.45;
      cursor: not-allowed;
    }

    /* Status line */
    .ai-status {
      font-size: 0.78rem;
      min-height: 1.1em;
      color: var(--accent);
    }
    .ai-status[data-type="error"] {
      color: #e87070;
    }
    .ai-status[data-type="success"] {
      color: #7ec8a0;
    }

    /* Result area */
    .ai-result {
      font-size: 0.875rem;
      line-height: 1.65;
      color: var(--text);
      white-space: pre-wrap;
      word-break: break-word;
      padding: 0.1rem 0;
    }
  `;
  document.head.appendChild(style);
}
