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
 *   - Chapter       → the current chapter's page range from the PDF outline
 *                     (the chapter map), marked orange.
 *
 * Source (grounding) selects where the answer's facts come from: Book (only the
 * window), Web (web_search, no book text), or Both.
 *
 * Per ADR-0003: no AI call until the reader clicks Run.
 * Per ADR-0006: BYO key from .env, direct browser → OpenAI call.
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

  const panel = document.createElement("aside");
  panel.id = "ai-panel";
  panel.setAttribute("aria-label", "AI Companion panel");
  panel.innerHTML = buildPanelHTML();
  container.appendChild(panel);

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
      <h2 class="ai-panel-title">AI Companion</h2>

      <section class="ai-section" aria-label="API key status">
        <span id="ai-key-status" class="ai-key-status"></span>
      </section>

      <!-- Granularity: what window the action runs on -->
      <section id="ai-granularity-section" class="ai-section" aria-label="Granularity">
        <span class="ai-label">Window</span>
        <div class="ai-radio-col">
          <label class="ai-radio-label">
            <input type="radio" name="ai-granularity" id="ai-granularity-selection" value="selection" checked />
            Selected text <span class="ai-mark-swatch ai-mark-swatch--selection" title="blue highlight"></span>
          </label>
          <label class="ai-radio-label">
            <input type="radio" name="ai-granularity" id="ai-granularity-page" value="page" />
            <span id="ai-num-wrap" class="ai-num-wrap">
              <input type="number" id="ai-num-n" class="ai-input ai-input-small" min="1" max="50" value="1" />
            </span>
            page(s) from here <span class="ai-mark-swatch ai-mark-swatch--page" title="marked orange"></span>
          </label>
        </div>
        <div class="ai-select-hint" id="ai-select-hint">
          <span id="ai-select-status">Highlight text on the page with your cursor to pick it.</span>
        </div>
      </section>

      <!-- Source (grounding). Web/Both are disabled pending a real spec — see
           .scratch/.../issues/11-redeclare-web-and-both-source-modes.md -->
      <section class="ai-section" aria-label="Source">
        <span class="ai-label">Source</span>
        <div class="ai-radio-row">
          <label class="ai-radio-label">
            <input type="radio" name="ai-source" id="ai-source-book" value="book" checked />
            Book
          </label>
          <label class="ai-radio-label ai-radio-label--disabled">
            <input type="radio" name="ai-source" id="ai-source-web" value="web" disabled />
            Web
          </label>
          <label class="ai-radio-label ai-radio-label--disabled">
            <input type="radio" name="ai-source" id="ai-source-both" value="both" disabled />
            Both
          </label>
        </div>
        <span class="ai-disabled-note">Web &amp; Both are off until their behaviour is re-specced.</span>
      </section>

      <!-- Model -->
      <section class="ai-section" aria-label="Model">
        <label for="ai-model" class="ai-label">Model</label>
        <select id="ai-model" class="ai-select">
          ${modelOptions}
        </select>
      </section>

      <!-- The one box -->
      <section class="ai-section" aria-label="Ask or summarise">
        <textarea
          id="ai-question"
          class="ai-textarea"
          rows="3"
          placeholder="Ask anything about what you're reading. Say nothing and I'll summarise nicely…"
        ></textarea>
      </section>

      <!-- Run + Result -->
      <section class="ai-section" aria-label="Run">
        <button id="ai-run-btn" class="ai-btn-primary">Run</button>
        <div id="ai-status" class="ai-status"></div>
        <div id="ai-result" class="ai-result" aria-live="polite"></div>
      </section>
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
    #ai-panel {
      width: 320px;
      flex-shrink: 0;
      background: var(--surface);
      border-left: 1px solid var(--border);
      overflow-y: auto;
      display: flex;
      flex-direction: column;
    }
    .ai-panel-inner {
      padding: 1.25rem;
      display: flex;
      flex-direction: column;
      gap: 1.1rem;
    }
    .ai-panel-title {
      margin: 0;
      font-size: 0.95rem;
      font-weight: 600;
      color: var(--accent);
    }
    .ai-section {
      display: flex;
      flex-direction: column;
      gap: 0.45rem;
    }
    .ai-label {
      font-size: 0.78rem;
      color: var(--text-muted);
      font-weight: 500;
      text-transform: uppercase;
      letter-spacing: 0.04em;
    }
    .ai-radio-row {
      display: flex;
      gap: 0.75rem;
      flex-wrap: wrap;
    }
    .ai-radio-col {
      display: flex;
      flex-direction: column;
      gap: 0.25rem;
    }
    .ai-radio-label {
      font-size: 0.85rem;
      color: var(--text);
      display: flex;
      align-items: center;
      gap: 0.35rem;
      cursor: pointer;
    }
    .ai-radio-label--disabled {
      color: var(--text-muted);
      opacity: 0.4;
      cursor: not-allowed;
    }
    .ai-disabled-note {
      font-size: 0.72rem;
      color: var(--text-muted);
      opacity: 0.5;
      font-style: italic;
    }
    .ai-mark-swatch {
      display: inline-block;
      width: 0.7rem;
      height: 0.7rem;
      border-radius: 2px;
      vertical-align: middle;
      margin-left: 0.15rem;
    }
    .ai-mark-swatch--page {
      background: rgba(255, 140, 0, 0.5);
      border: 1px solid rgba(255, 140, 0, 0.9);
    }
    .ai-mark-swatch--selection {
      background: rgba(80, 140, 240, 0.5);
      border: 1px solid rgba(80, 140, 240, 0.9);
    }
    .ai-num-wrap {
      display: inline-block;
    }
    .ai-num-wrap .ai-input-small {
      flex: 0 0 auto;
      width: 3.2rem;
      padding: 0.15rem 0.25rem;
    }
    .ai-select-hint {
      font-size: 0.78rem;
      color: var(--text-muted);
      line-height: 1.4;
      margin-top: 0.2rem;
    }
    #ai-select-status[data-picked="true"] {
      color: var(--accent);
    }
    .ai-row {
      display: flex;
      align-items: center;
      gap: 0.5rem;
      margin-top: 0.2rem;
    }
    .ai-input {
      flex: 1;
      padding: 0.35rem 0.5rem;
      background: var(--surface2);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 4px;
      font-size: 0.85rem;
    }
    .ai-input-small {
      flex: 0 0 70px;
      width: 70px;
      text-align: center;
    }
    .ai-textarea {
      padding: 0.4rem 0.5rem;
      background: var(--surface2);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 4px;
      font-size: 0.85rem;
      resize: vertical;
      font-family: inherit;
    }
    .ai-select {
      padding: 0.35rem 0.5rem;
      background: var(--surface2);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 4px;
      font-size: 0.85rem;
      width: 100%;
    }
    .ai-btn-primary {
      padding: 0.45rem 1rem;
      background: var(--surface2);
      color: var(--text);
      border: none;
      border-radius: 4px;
      cursor: pointer;
      font-size: 0.9rem;
      font-weight: 600;
      width: 100%;
    }
    .ai-btn-primary:hover:not(:disabled) {
      background: var(--border);
    }
    .ai-btn-primary:disabled {
      opacity: 0.5;
      cursor: not-allowed;
    }
    .ai-key-status {
      font-size: 0.75rem;
      color: #e87070;
    }
    .ai-key-status[data-has-key="true"] {
      color: #7ec8a0;
    }
    .ai-status {
      font-size: 0.8rem;
      min-height: 1.2em;
      color: var(--accent);
    }
    .ai-status[data-type="error"] {
      color: #e87070;
    }
    .ai-status[data-type="success"] {
      color: #7ec8a0;
    }
    .ai-result {
      font-size: 0.875rem;
      line-height: 1.6;
      color: var(--text);
      white-space: pre-wrap;
      word-break: break-word;
    }
    /* App layout: reader column + AI panel side-by-side */
    #reader-column {
      flex: 1;
      min-width: 0;
      display: flex;
      flex-direction: column;
    }
  `;
  document.head.appendChild(style);
}
