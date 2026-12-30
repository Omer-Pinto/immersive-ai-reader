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
 * The model is a Claude Code session on the Mac (ADR-0012): the first Run of a
 * book starts a conversation, later Runs continue it (the model remembers), and
 * Clear starts over. The thread and the command that opens the same
 * conversation in a terminal are shown under Run. One conversation per book,
 * remembered by the browser.
 *
 * Per ADR-0003: no AI call until the reader clicks Run.
 *
 * Layout (Task #34): #ai-panel is a RIGHT slide-in panel, closed by default.
 * A ✨ toggle button is injected into the reader header. The panel slides in
 * from the right when the .ai-panel--open class is toggled.
 *
 * Inside, it is a chat window: the top (title, Window, Source, Model) and the
 * bottom (question box, Run, Clear) stay put; only the conversation between
 * them scrolls. Messages are bubbles — the reader's on the right, the model's
 * on the left. The panel's left edge can be dragged to change its width.
 */
import type { PDFDocumentProxy } from "pdfjs-dist";
import type { Reader } from "../core/reader.js";
import type { PageSelection } from "./renderer.js";
import { extractPageWindow } from "../core/text-extraction.js";
import {
  runAiAction,
  loadAiStatus,
  saveModel,
  loadModel,
  loadConversation,
  saveConversation,
  clearConversation,
  SessionGoneError,
  LlmApiError,
} from "../core/llm.js";
import type { AiMode, Conversation } from "../core/llm.js";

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

/** Controller returned to the app shell. */
export interface AiPanelController {
  /**
   * Bind the panel to a book: its conversation (if the browser remembers one)
   * is shown and continued. `key` is the Library book's id, "local" for a file
   * opened outside the Library, or null when no book is open.
   */
  setBook(key: string | null): void;
}

type Granularity = "page" | "selection";

/** The instruction sent when the reader leaves the box empty. */
const SUMMARISE_INSTRUCTION =
  "Summarise the following passage in 3–5 sentences, preserving the key ideas " +
  "and any important terms. Do not add information that is not in the passage.";

/** The panel's width: remembered by the browser, never narrower than MIN_WIDTH,
 *  and it always leaves MIN_READER_WIDTH for the book. Default is in the CSS. */
const LS_WIDTH = "reader.ai.panelWidth";
/** Whether the panel was open in this tab: it comes back open after a refresh. */
const SS_OPEN = "reader.ai.open";
const RESUME_LABEL = "Continue in a terminal ⧉";
const MIN_WIDTH = 340;
const MIN_READER_WIDTH = 320;

// ------------------------------------------------------------------
// Answer formatting: the model answers in light Markdown. Draw the common
// parts (paragraphs, lists, headings, code, bold, italic) instead of showing
// the raw marks. Built node by node, so nothing in an answer runs as HTML.
// ------------------------------------------------------------------

function renderInline(parent: HTMLElement, text: string): void {
  const re = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\*[^*\s][^*\n]*\*)/g;
  let last = 0;
  for (const m of text.matchAll(re)) {
    const tok = m[0];
    const at = m.index ?? 0;
    parent.append(text.slice(last, at));
    const tag = tok.startsWith("`") ? "code" : tok.startsWith("**") ? "strong" : "em";
    const el = document.createElement(tag);
    el.textContent = tag === "strong" ? tok.slice(2, -2) : tok.slice(1, -1);
    parent.append(el);
    last = at + tok.length;
  }
  parent.append(text.slice(last));
}

function renderAnswer(parent: HTMLElement, text: string): void {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  let para: string[] = [];
  let list: HTMLElement | null = null;
  const flushPara = (): void => {
    if (!para.length) return;
    const p = document.createElement("p");
    renderInline(p, para.join("\n"));
    parent.append(p);
    para = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trimStart().startsWith("```")) {
      flushPara();
      list = null;
      const code: string[] = [];
      for (i++; i < lines.length && !lines[i]!.trimStart().startsWith("```"); i++) code.push(lines[i]!);
      const pre = document.createElement("pre");
      pre.textContent = code.join("\n");
      parent.append(pre);
      continue;
    }
    const heading = /^#{1,6}\s+(.*)$/.exec(line);
    if (heading) {
      flushPara();
      list = null;
      const h = document.createElement("div");
      h.className = "ai-md-h";
      renderInline(h, heading[1]!);
      parent.append(h);
      continue;
    }
    const item = /^\s*(?:([-*•])|(\d+)[.)])\s+(.*)$/.exec(line);
    if (item) {
      flushPara();
      const tag = item[2] ? "ol" : "ul";
      if (!list || list.tagName.toLowerCase() !== tag) {
        list = document.createElement(tag);
        parent.append(list);
      }
      const li = document.createElement("li");
      if (item[2]) li.value = Number(item[2]);
      renderInline(li, item[3]!);
      list.append(li);
      continue;
    }
    if (!line.trim()) {
      flushPara();
      list = null;
      continue;
    }
    list = null;
    para.push(line);
  }
  flushPara();
}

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
export function initSummaryPanel(opts: AiPanelOptions): AiPanelController {
  const { container, reader, view } = opts;

  if (container.querySelector("#ai-panel") ?? container.querySelector("#summary-panel")) {
    return { setBook: () => {} };
  }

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
      try { sessionStorage.setItem(SS_OPEN, isOpen ? "1" : "0"); } catch { /* storage blocked */ }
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
    try { sessionStorage.setItem(SS_OPEN, "0"); } catch { /* storage blocked */ }
    panel.setAttribute("aria-hidden", "true");
    const toggleBtn = container.querySelector<HTMLElement>("#btn-ai-toggle");
    if (toggleBtn) {
      toggleBtn.setAttribute("aria-expanded", "false");
      toggleBtn.classList.remove("ai-toggle--active");
    }
  });

  let wasOpen = false;
  try { wasOpen = sessionStorage.getItem(SS_OPEN) === "1"; } catch { /* storage blocked */ }
  if (wasOpen) {
    // Straight to open, without the slide-in.
    panel.classList.add("ai-panel--resizing", "ai-panel--open");
    panel.setAttribute("aria-hidden", "false");
    const toggleBtn = container.querySelector<HTMLElement>("#btn-ai-toggle");
    toggleBtn?.setAttribute("aria-expanded", "true");
    toggleBtn?.classList.add("ai-toggle--active");
    requestAnimationFrame(() => panel.classList.remove("ai-panel--resizing"));
  }

  // ------------------------------------------------------------------
  // Width: drag the panel's left edge; the width is remembered. A double
  // click on the edge goes back to the default.
  // ------------------------------------------------------------------
  const resizeHandle = panel.querySelector<HTMLElement>("#ai-resize-handle")!;
  const setWidth = (px: number | null): void => {
    if (px === null) panel.style.removeProperty("--ai-panel-width");
    else panel.style.setProperty("--ai-panel-width", `${Math.round(px)}px`);
  };
  try {
    const saved = Number(localStorage.getItem(LS_WIDTH));
    if (saved >= MIN_WIDTH) setWidth(saved);
  } catch { /* storage blocked */ }

  resizeHandle.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    resizeHandle.setPointerCapture(e.pointerId);
    panel.classList.add("ai-panel--resizing");
    const right = panel.getBoundingClientRect().right;
    let width = panel.getBoundingClientRect().width;
    const move = (ev: PointerEvent): void => {
      const max = Math.max(MIN_WIDTH, window.innerWidth - MIN_READER_WIDTH);
      width = Math.min(Math.max(right - ev.clientX, MIN_WIDTH), max);
      setWidth(width);
    };
    const up = (): void => {
      resizeHandle.removeEventListener("pointermove", move);
      panel.classList.remove("ai-panel--resizing");
      try { localStorage.setItem(LS_WIDTH, String(Math.round(width))); } catch { /* storage blocked */ }
    };
    resizeHandle.addEventListener("pointermove", move);
    resizeHandle.addEventListener("pointerup", up, { once: true });
    resizeHandle.addEventListener("pointercancel", up, { once: true });
  });
  resizeHandle.addEventListener("dblclick", () => {
    setWidth(null);
    try { localStorage.removeItem(LS_WIDTH); } catch { /* storage blocked */ }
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

  const modelSelect = panel.querySelector<HTMLSelectElement>("#ai-model")!;

  const runBtn = panel.querySelector<HTMLButtonElement>("#ai-run-btn")!;
  const clearBtn = panel.querySelector<HTMLButtonElement>("#ai-clear-btn")!;
  const resumeRow = panel.querySelector<HTMLElement>("#ai-resume")!;
  const resumeInput = panel.querySelector<HTMLInputElement>("#ai-resume-command")!;
  const resumeCopyBtn = panel.querySelector<HTMLButtonElement>("#ai-resume-copy")!;
  const resultArea = panel.querySelector<HTMLElement>("#ai-result")!;
  const statusArea = panel.querySelector<HTMLElement>("#ai-status")!;

  // ------------------------------------------------------------------
  // Claude Code status + the models it offers
  // ------------------------------------------------------------------
  let ready = false;
  const NOT_READY = "Claude Code is not signed in on this Mac — run `claude` in a terminal once";
  keyStatus.textContent = "Checking Claude Code…";
  keyStatus.dataset["hasKey"] = "false";
  void loadAiStatus().then((status) => {
    ready = status.ready;
    keyStatus.textContent = ready ? "Claude Code · signed in on this Mac" : NOT_READY;
    keyStatus.dataset["hasKey"] = ready ? "true" : "false";
    for (const m of status.models) modelSelect.add(new Option(m.name, m.id));
    const saved = loadModel();
    modelSelect.value = saved && status.models.some((m) => m.id === saved) ? saved : status.defaultModel;
  });
  modelSelect.addEventListener("change", () => saveModel(modelSelect.value));

  // ------------------------------------------------------------------
  // The conversation of the open book
  // ------------------------------------------------------------------
  let bookKey: string | null = null;
  let conversation: Conversation | null = null;
  let running = false;
  /** The folded messages of the open conversation ("<turn number>:you|ai"). */
  const folded = new Set<string>();

  /**
   * One message: who said it (small label) above a bubble. With a `foldKey`
   * the label is a button that folds the bubble down to its first line, and
   * unfolds it again; a click on the folded line unfolds too.
   */
  function message(
    who: "you" | "ai",
    bubbleClass: string,
    text: string,
    foldKey?: string,
  ): { row: HTMLElement; bubble: HTMLElement } {
    const row = document.createElement("div");
    row.className = `ai-msg ai-msg--${who}`;
    const name = who === "you" ? "You" : "Claude";
    const bubble = document.createElement("div");
    bubble.className = `ai-bubble ${bubbleClass}`;
    if (foldKey === undefined) {
      const label = document.createElement("div");
      label.className = "ai-msg-who";
      label.textContent = name;
      row.append(label, bubble);
      return { row, bubble };
    }
    const label = document.createElement("button");
    label.type = "button";
    label.className = "ai-msg-who ai-msg-fold";
    label.textContent = name;
    // The folded form: the message's first line, cut with "…".
    const preview = document.createElement("div");
    preview.className = "ai-bubble ai-fold-preview";
    preview.textContent = text.replace(/[`*#]/g, "").replace(/\s+/g, " ").trim();
    const apply = (): void => {
      const isFolded = folded.has(foldKey);
      row.classList.toggle("ai-msg--folded", isFolded);
      bubble.hidden = isFolded;
      preview.hidden = !isFolded;
      label.setAttribute("aria-expanded", isFolded ? "false" : "true");
      label.title = isFolded ? "Unfold this message" : "Fold this message";
    };
    const toggle = (): void => {
      if (folded.has(foldKey)) folded.delete(foldKey);
      else folded.add(foldKey);
      apply();
    };
    label.addEventListener("click", toggle);
    preview.addEventListener("click", toggle);
    apply();
    row.append(label, bubble, preview);
    return { row, bubble };
  }

  /** Bring the newest exchange into view, starting at its question. */
  function scrollToLatest(): void {
    const last = resultArea.lastElementChild as HTMLElement | null;
    if (last) resultArea.scrollTop = last.offsetTop - 8;
  }

  function renderConversation(): void {
    resultArea.replaceChildren();
    let shown = 0;
    for (const turn of conversation?.turns ?? []) {
      const el = document.createElement("div");
      el.className = "ai-turn";
      const n = shown++;
      const ask = message("you", "ai-turn-ask", turn.ask, `${n}:you`);
      ask.bubble.textContent = turn.ask;
      const answer = message("ai", "ai-turn-answer", turn.answer, `${n}:ai`);
      renderAnswer(answer.bubble, turn.answer);
      el.append(ask.row, answer.row);
      resultArea.appendChild(el);
    }
    scrollToLatest();
    clearBtn.disabled = running || conversation === null;
    resumeRow.hidden = !conversation?.resumeCommand;
    resumeInput.value = conversation?.resumeCommand ?? "";
    resumeCopyBtn.textContent = RESUME_LABEL;
  }

  clearBtn.addEventListener("click", () => {
    if (bookKey !== null) clearConversation(bookKey);
    conversation = null;
    folded.clear();
    renderConversation();
    showStatus("Conversation cleared. The next Run starts a new one.", "info");
  });

  resumeCopyBtn.addEventListener("click", () => {
    const text = resumeInput.value;
    const done = (): void => { resumeCopyBtn.textContent = "Copied. Paste it in a terminal"; };
    // The clipboard API exists only on https or localhost; the app is also served over plain http.
    const fallback = (): void => {
      resumeInput.select();
      if (document.execCommand("copy")) done();
    };
    if (navigator.clipboard?.writeText) navigator.clipboard.writeText(text).then(done, fallback);
    else fallback();
  });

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

  // Enter sends a typed question; Shift+Enter makes a new line. An empty box
  // is sent only by the Run button, so a stray Enter never starts a summary.
  questionInput.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || e.shiftKey || e.isComposing) return;
    if (!questionInput.value.trim()) return;
    e.preventDefault();
    void handleRun();
  });

  // The box grows with what is typed, up to a limit.
  const MAX_BOX_HEIGHT = 180;
  const fitQuestionBox = (): void => {
    questionInput.style.height = "auto";
    const wanted = questionInput.scrollHeight + 2;
    questionInput.style.height = `${Math.min(wanted, MAX_BOX_HEIGHT)}px`;
    // A scrollbar only once the text is taller than the box may grow.
    questionInput.style.overflowY = wanted > MAX_BOX_HEIGHT ? "auto" : "hidden";
    // The button says what it will do: an empty box summarises, a typed one asks.
    const asking = questionInput.value.trim() !== "";
    runBtn.textContent = asking ? "Ask" : "Summarise";
    runBtn.title = asking
      ? "Ask this about the chosen text · Enter sends, Shift+Enter adds a line"
      : "Summarise the chosen text · type a question to ask one instead";
  };
  fitQuestionBox();
  questionInput.addEventListener("input", fitQuestionBox);

  async function handleRun(): Promise<void> {
    if (running) return;
    const pdf: PDFDocumentProxy | null = reader.pdfDocument;
    const question = questionInput.value.trim();
    const mode: AiMode = question ? "ask" : "summarize";
    const instruction = question || SUMMARISE_INSTRUCTION;

    if (!ready) {
      showStatus(`${NOT_READY}.`, "error");
      return;
    }
    if (!pdf) {
      showStatus("Open a Document first.", "error");
      return;
    }

    let windowText = "";
    let scope = ""; // "pages 3–5", "your selection on p.12": for the status line and the thread
    try {
      if (currentGranularity() === "selection") {
        if (!currentSelection || !currentSelection.text.trim()) {
          showStatus("Highlight some text on the page first.", "error");
          return;
        }
        view?.clearPageMarks();
        windowText = currentSelection.text;
        scope = currentSelection.endPage > currentSelection.page
          ? `your selection on pp.${currentSelection.page}–${currentSelection.endPage}`
          : `your selection on p.${currentSelection.page}`;
      } else {
        const numN = parseInt(numNInput.value, 10);
        if (isNaN(numN) || numN < 1) {
          showStatus("Enter a valid number of pages (≥ 1).", "error");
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
          return;
        }
        windowText = text;
        view?.clearSelection();
        view?.markPageRange(startPage, endPage);
        view?.goToPage(startPage);
        scope = startPage === endPage ? `page ${startPage}` : `pages ${startPage}–${endPage}`;
      }
    } catch (err) {
      showStatus(`Extraction error: ${String(err)}`, "error");
      return;
    }

    const runKey = bookKey; // the book this answer belongs to, even if another is opened meanwhile
    const before = conversation;
    running = true;
    runBtn.disabled = true;
    clearBtn.disabled = true;
    showStatus(`${verb(mode)} ${scope}${scope.startsWith("pages") || scope.startsWith("page ") ? " (orange)" : ""}…`, "info");

    // Show the question at once, with a waiting bubble until the answer comes.
    const pending = document.createElement("div");
    pending.className = "ai-pending";
    const pendingText = question || `Summarise ${scope}`;
    const pendingAsk = message("you", "ai-pending-ask", pendingText);
    pendingAsk.bubble.textContent = pendingText;
    const pendingAnswer = message("ai", "ai-pending-answer", "");
    pendingAnswer.bubble.innerHTML = '<span class="ai-dots" aria-label="Waiting for the answer"><i></i><i></i><i></i></span>';
    pending.append(pendingAsk.row, pendingAnswer.row);
    resultArea.appendChild(pending);
    scrollToLatest();
    // The box empties as the question goes up; it comes back if the run fails.
    questionInput.value = "";
    fitQuestionBox();
    let answered = false;

    try {
      const answer = await runAiAction({
        mode,
        instruction,
        windowText,
        model: modelSelect.value,
        sessionId: before?.sessionId,
        sameWindow: before !== null && before.lastWindow === windowText,
      });
      answered = true;
      const next: Conversation = {
        sessionId: answer.sessionId,
        resumeCommand: answer.resumeCommand,
        turns: [...(before?.turns ?? []), { ask: question || `Summarise ${scope}`, answer: answer.text }],
        lastWindow: windowText,
      };
      if (runKey !== null) saveConversation(runKey, next);
      if (runKey === bookKey) {
        conversation = next;
        questionInput.value = "";
        fitQuestionBox();
        renderConversation();
        showStatus(`Answered by ${answer.modelUsed}.`, "success");
      }
    } catch (err) {
      if (err instanceof SessionGoneError) {
        showStatus(err.message, "error");
      } else if (err instanceof LlmApiError) {
        showStatus(`Claude Code error (${err.status}): ${err.message}`, "error");
      } else {
        showStatus(`Error: ${err instanceof Error ? err.message : String(err)}`, "error");
      }
    } finally {
      pending.remove();
      if (!answered && !questionInput.value) {
        questionInput.value = question;
        fitQuestionBox();
      }
      running = false;
      runBtn.disabled = false;
      clearBtn.disabled = conversation === null;
    }
  }

  function verb(mode: AiMode): string {
    return mode === "ask" ? "Asking about" : "Summarising";
  }

  function showStatus(message: string, type: "info" | "error" | "success"): void {
    statusArea.textContent = message;
    statusArea.dataset["type"] = type;
  }

  renderConversation();

  return {
    setBook(key: string | null): void {
      bookKey = key;
      folded.clear();
      conversation = key === null ? null : loadConversation(key);
      renderConversation();
      showStatus("", "info");
    },
  };
}

// ------------------------------------------------------------------
// HTML template
// ------------------------------------------------------------------

/**
 * Three stacked parts, like a chat window:
 *   top    — title, Claude Code status, Window / Source / Model. Never scrolls.
 *   middle — the conversation. The only part that scrolls.
 *   bottom — the question box, Run / Clear, status, the terminal command.
 */
function buildPanelHTML(): string {
  return `
    <div id="ai-resize-handle" class="ai-resize-handle" role="separator" aria-orientation="vertical"
         aria-label="Resize the AI Companion" title="Drag to resize · double-click to reset"></div>

    <div class="ai-panel-inner">

      <div class="ai-top">
        <!-- Panel header with title, status and close button -->
        <div class="ai-panel-header">
          <span class="ai-panel-title">✨ AI Companion</span>
          <!-- Claude Code status — always visible so the user knows if it's missing -->
          <span id="ai-key-status" class="ai-key-status"></span>
          <button id="ai-panel-close" class="ai-panel-close-btn" aria-label="Close AI Companion" data-tip="Close">&#x2715;</button>
        </div>

        <div class="ai-settings">
          <!-- ── WINDOW ── What text the action runs on -->
          <div class="ai-group ai-group--window">
            <div class="ai-group-label">Window</div>

            <div class="ai-radio-row">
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
          <div class="ai-group ai-group--source">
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
          <div class="ai-group ai-group--model">
            <label for="ai-model" class="ai-group-label">Model</label>
            <select id="ai-model" class="ai-select"></select>
          </div>
        </div>
      </div>

      <!-- The conversation: the only part that scrolls -->
      <div id="ai-result" class="ai-result" aria-live="polite"></div>

      <div class="ai-bottom">
        <div id="ai-status" class="ai-status"></div>

        <!-- ── QUESTION ── The one box; its actions sit in one slim line under it -->
        <textarea
          id="ai-question"
          class="ai-textarea"
          rows="1"
          placeholder="Ask about what you're reading…"
        ></textarea>
        <div class="ai-actions">
          <!-- The same conversation can be continued in a terminal: this
               copies the command that opens it there. -->
          <span id="ai-resume" class="ai-resume" hidden>
            <input id="ai-resume-command" class="ai-resume-command" type="text" readonly tabindex="-1" aria-hidden="true" />
            <button id="ai-resume-copy" class="ai-btn-link" title="Copies a command. Paste it in a terminal to continue this same conversation there."></button>
          </span>
          <button id="ai-clear-btn" class="ai-btn-secondary" title="Forget this conversation and start a new one" disabled>Clear</button>
          <button id="ai-run-btn" class="ai-btn-primary"></button>
        </div>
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
       AI panel — collapsed by default (Task #34). Its width is the reader's
       choice (dragged edge), but it always leaves room for the book.
    ---------------------------------------------------------------- */
    #ai-panel {
      --ai-w: max(300px, min(var(--ai-panel-width, 520px), calc(100vw - 320px)));
      width: 0;
      flex-shrink: 0;
      overflow: hidden;
      background: var(--surface);
      border-left: 0 solid var(--border);
      display: flex;
      flex-direction: column;
      position: relative;
      transition: width 0.22s ease, border-left-width 0.22s ease;
    }
    #ai-panel.ai-panel--open {
      width: var(--ai-w);
      border-left-width: 1px;
    }
    #ai-panel.ai-panel--resizing {
      transition: none;
      user-select: none;
    }

    /* The left edge: drag to resize */
    .ai-resize-handle {
      position: absolute;
      top: 0;
      bottom: 0;
      left: 0;
      width: 7px;
      cursor: col-resize;
      z-index: 5;
      background: transparent;
      transition: background 0.12s;
      touch-action: none;
    }
    .ai-resize-handle:hover,
    #ai-panel.ai-panel--resizing .ai-resize-handle {
      background: color-mix(in srgb, var(--accent) 45%, transparent);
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
       Panel inner layout: top (fixed) / conversation (scrolls) / bottom (fixed)
    ---------------------------------------------------------------- */
    .ai-panel-inner {
      /* The panel's 1px border is inside its width: 1px less keeps the content
         from being wider than the panel. A fixed width (not 100%) also keeps
         the content from re-flowing while the panel slides open. */
      width: calc(var(--ai-w) - 1px);
      flex: 1;
      min-height: 0;
      display: flex;
      flex-direction: column;
    }
    .ai-top,
    .ai-bottom {
      flex-shrink: 0;
      background: var(--surface);
    }
    .ai-top {
      border-bottom: 1px solid var(--border);
      box-shadow: 0 4px 10px rgba(0, 0, 0, 0.18);
      z-index: 2;
    }
    .ai-bottom {
      border-top: 1px solid var(--border);
      padding: 0.55rem 0.9rem 0.75rem;
      display: flex;
      flex-direction: column;
      gap: 0.45rem;
    }

    /* Panel header row */
    .ai-panel-header {
      display: flex;
      align-items: center;
      gap: 0.7rem;
      padding: 0.6rem 0.9rem 0.55rem;
      border-bottom: 1px solid var(--border);
    }
    .ai-panel-title {
      font-size: 0.9rem;
      font-weight: 700;
      color: var(--accent);
      letter-spacing: 0.01em;
      white-space: nowrap;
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
      margin-left: auto;
      transition: background 0.12s, color 0.12s;
    }
    .ai-panel-close-btn:hover {
      background: var(--surface2);
      color: var(--text);
    }

    /* Claude Code status, beside the title */
    .ai-key-status {
      font-size: 0.7rem;
      color: #e87070;
      min-width: 0;
      line-height: 1.3;
    }
    .ai-key-status[data-has-key="true"] {
      color: #7ec8a0;
    }

    /* ----------------------------------------------------------------
       Control groups (Window / Source / Model): compact, wrap when narrow
    ---------------------------------------------------------------- */
    .ai-settings {
      display: flex;
      flex-wrap: wrap;
      gap: 0.5rem 1.4rem;
      padding: 0.55rem 0.9rem 0.6rem;
    }
    .ai-group {
      display: flex;
      flex-direction: column;
      gap: 0.3rem;
      min-width: 0;
    }
    .ai-group--window { flex: 1 1 100%; }
    .ai-group--source { flex: 1 1 11rem; }
    .ai-group--model  { flex: 1 1 11rem; }
    .ai-group-label {
      font-size: 0.66rem;
      font-weight: 600;
      color: var(--text-muted);
      text-transform: uppercase;
      letter-spacing: 0.06em;
    }

    /* Radio controls */
    .ai-radio-row {
      display: flex;
      gap: 0.25rem 1rem;
      flex-wrap: wrap;
      align-items: center;
      min-height: 1.6rem;
    }
    .ai-radio-label {
      display: flex;
      align-items: center;
      gap: 0.35rem;
      font-size: 0.8rem;
      color: var(--text);
      cursor: pointer;
      white-space: nowrap;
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
      font-size: 0.66rem;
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
      font-size: 0.8rem;
    }
    .ai-input-small {
      width: 3.2rem;
      text-align: center;
      padding: 0.1rem 0.25rem;
    }

    /* Selection pick hint */
    .ai-select-hint {
      font-size: 0.74rem;
      color: var(--text-muted);
      line-height: 1.4;
      /* A long pick never pushes the conversation down by more than two lines */
      display: -webkit-box;
      -webkit-line-clamp: 2;
      -webkit-box-orient: vertical;
      overflow: hidden;
    }
    #ai-select-status[data-picked="true"] {
      color: var(--accent);
    }

    /* Model select */
    .ai-select {
      padding: 0.25rem 0.45rem;
      background: var(--surface2);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 4px;
      font-size: 0.8rem;
      width: 100%;
    }

    /* ----------------------------------------------------------------
       The conversation: one exchange per question, oldest first.
       The reader's messages sit on the right, the model's on the left.
    ---------------------------------------------------------------- */
    .ai-result {
      flex: 1;
      min-height: 0;
      position: relative;
      overflow-y: auto;
      overflow-x: hidden;
      background: var(--bg);
      padding: 0.9rem 0.9rem 1.2rem;
      display: flex;
      flex-direction: column;
      gap: 1.1rem;
      /* A calm reading face, smaller than the app's own text. Each device
         uses the first of these it has. */
      font-family: "Avenir Next", Avenir, "Segoe UI Variable Text", "Segoe UI", Roboto, "Helvetica Neue", sans-serif;
      font-size: 0.78rem;
      line-height: 1.6;
      letter-spacing: 0.005em;
      -webkit-font-smoothing: antialiased;
      color: color-mix(in srgb, var(--text) 92%, var(--bg));
      scrollbar-width: thin;
      scrollbar-color: color-mix(in srgb, var(--text) 28%, transparent) transparent;
    }
    .ai-turn,
    .ai-pending {
      display: flex;
      flex-direction: column;
      gap: 0.6rem;
    }
    .ai-msg {
      display: flex;
      flex-direction: column;
      gap: 0.18rem;
      max-width: 94%;
      min-width: 0;
    }
    .ai-msg--you {
      align-self: flex-end;
      align-items: flex-end;
      max-width: 82%;
    }
    .ai-msg--ai {
      align-self: flex-start;
      align-items: flex-start;
    }
    .ai-msg-who {
      font-size: 0.62rem;
      font-weight: 600;
      letter-spacing: 0.07em;
      text-transform: uppercase;
      color: var(--text-muted);
      opacity: 0.75;
      padding: 0 0.35rem;
      font-family: inherit;
    }
    /* The name is the fold button: a small arrow shows the state */
    .ai-msg-fold {
      background: none;
      border: none;
      cursor: pointer;
      border-radius: 4px;
      line-height: 1.5;
    }
    .ai-msg-fold::before {
      content: "▾";
      display: inline-block;
      width: 1.1em;
      font-size: 1.15em;
    }
    .ai-msg--folded .ai-msg-fold::before { content: "▸"; }
    .ai-msg-fold:hover { opacity: 1; color: var(--text); }
    .ai-fold-preview {
      white-space: nowrap !important;
      overflow: hidden;
      text-overflow: ellipsis;
      cursor: pointer;
      opacity: 0.7;
      padding-top: 0.3rem;
      padding-bottom: 0.3rem;
    }
    .ai-fold-preview:hover { opacity: 1; }
    .ai-bubble {
      padding: 0.5rem 0.75rem;
      border-radius: 14px;
      max-width: 100%;
      overflow-wrap: anywhere;
      user-select: text;
    }
    .ai-msg--you .ai-bubble {
      background: color-mix(in srgb, var(--accent) 22%, var(--surface));
      border: 1px solid color-mix(in srgb, var(--accent) 40%, transparent);
      border-bottom-right-radius: 4px;
      white-space: pre-wrap;
    }
    .ai-msg--ai .ai-bubble {
      background: var(--surface);
      border: 1px solid color-mix(in srgb, var(--text) 14%, transparent);
      border-bottom-left-radius: 4px;
    }

    /* The model's answer: light Markdown */
    .ai-turn-answer > :first-child { margin-top: 0; }
    .ai-turn-answer > :last-child { margin-bottom: 0; }
    .ai-turn-answer p {
      margin: 0 0 0.6em;
      white-space: pre-wrap;
    }
    .ai-turn-answer ul,
    .ai-turn-answer ol {
      margin: 0 0 0.6em;
      padding-left: 1.3em;
    }
    .ai-turn-answer li { margin: 0.15em 0; }
    .ai-turn-answer .ai-md-h {
      font-weight: 700;
      color: var(--accent);
      margin: 0.7em 0 0.3em;
    }
    .ai-turn-answer code,
    .ai-turn-answer pre {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 0.95em;
      background: color-mix(in srgb, var(--text) 9%, transparent);
      border-radius: 4px;
    }
    .ai-turn-answer code { padding: 0.05em 0.3em; }
    .ai-turn-answer pre {
      margin: 0 0 0.6em;
      padding: 0.5em 0.65em;
      /* Long code lines wrap: no sideways scrollbar inside a bubble */
      white-space: pre-wrap;
      overflow-wrap: anywhere;
    }

    /* Waiting for the answer: three soft dots */
    .ai-dots {
      display: inline-flex;
      gap: 0.28rem;
      padding: 0.3rem 0.1rem;
    }
    .ai-dots i {
      width: 0.4rem;
      height: 0.4rem;
      border-radius: 50%;
      background: var(--text-muted);
      animation: ai-dot 1.1s ease-in-out infinite;
    }
    .ai-dots i:nth-child(2) { animation-delay: 0.18s; }
    .ai-dots i:nth-child(3) { animation-delay: 0.36s; }
    @keyframes ai-dot {
      0%, 70%, 100% { opacity: 0.25; transform: translateY(0); }
      35% { opacity: 1; transform: translateY(-2px); }
    }

    /* ----------------------------------------------------------------
       Bottom: status, the question box with Run / Clear, terminal command
    ---------------------------------------------------------------- */
    .ai-status {
      font-size: 0.74rem;
      color: var(--accent);
    }
    .ai-status:empty { display: none; }
    .ai-status[data-type="error"] {
      color: #e87070;
    }
    .ai-status[data-type="success"] {
      color: #7ec8a0;
    }

    .ai-textarea {
      display: block;
      width: 100%;
      min-height: 2.1rem;
      padding: 0.45rem 0.65rem;
      background: var(--surface2);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 10px;
      font-size: 0.8rem;
      resize: none;
      overflow-y: hidden;
      font-family: "Avenir Next", Avenir, "Segoe UI Variable Text", "Segoe UI", Roboto, "Helvetica Neue", sans-serif;
      line-height: 1.5;
      transition: border-color 0.15s;
      scrollbar-width: thin;
    }
    .ai-textarea:focus {
      outline: none;
      border-color: var(--accent);
    }
    .ai-textarea::placeholder {
      color: var(--text-muted);
      opacity: 0.55;
    }

    /* One slim line of actions under the box */
    .ai-actions {
      display: flex;
      align-items: center;
      gap: 0.45rem;
      min-width: 0;
    }
    .ai-btn-secondary,
    .ai-btn-primary {
      flex-shrink: 0;
      padding: 0.22rem 0.7rem;
      border-radius: 6px;
      cursor: pointer;
      font-size: 0.74rem;
      line-height: 1.4;
    }
    .ai-btn-secondary {
      background: transparent;
      color: var(--text);
      border: 1px solid var(--border);
    }
    .ai-btn-secondary:hover:not(:disabled) { background: var(--surface2); }
    .ai-btn-primary {
      background: var(--accent);
      color: var(--surface);
      border: 1px solid var(--accent);
      font-weight: 700;
      padding-left: 1rem;
      padding-right: 1rem;
      transition: filter 0.15s;
    }
    .ai-btn-primary:hover:not(:disabled) { filter: brightness(1.1); }
    .ai-btn-secondary:disabled,
    .ai-btn-primary:disabled {
      opacity: 0.45;
      cursor: not-allowed;
    }

    /* "Continue in a terminal": a quiet text link that copies the command */
    .ai-resume { display: inline-flex; flex-shrink: 0; }
    .ai-actions { justify-content: flex-end; }
    .ai-actions .ai-resume { margin-right: auto; }
    .ai-btn-link {
      background: none;
      border: none;
      padding: 0.2rem 0.2rem;
      color: var(--text-muted);
      font-size: 0.7rem;
      cursor: pointer;
      text-decoration: underline dotted;
      text-underline-offset: 3px;
      white-space: nowrap;
    }
    .ai-btn-link:hover { color: var(--text); }
    /* The command itself is never shown; it is kept off-screen for copying */
    .ai-resume-command {
      position: absolute;
      left: -9999px;
      width: 1px;
      height: 1px;
      opacity: 0;
    }
  `;
  document.head.appendChild(style);
}
