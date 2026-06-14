/**
 * narration-panel — streaming neural-TTS narration bar (kokoro via backend).
 *
 * Replaces the old robotic Web Speech narrator with the backend's neural voice
 * (ADR-0009). A page's narration is synthesized as a sequence of small audio
 * CHUNKS; the bar fetches the chunk plan, plays chunk 0 the moment it's ready
 * (~2-3 s on a cold page instead of 10-25 s), and prefetches the rest while
 * earlier chunks play. Synthesis runs faster than playback, so later chunks are
 * ready before they're needed → continuous audio. To the reader it's one
 * continuous page with a page-level timeline; at the end of a page it
 * auto-advances. Coarse page highlight only (ADR-0005), follow-along scroll.
 *
 * Ported from the sibling project's React NarratorBar to vanilla TS. Backend
 * pages are 0-based; the reader is 1-based — this module owns the ±1 mapping.
 */
import type { Reader } from "../core/reader.js";
import { getNarrationPlan, pageChunkUrl, recordNarration } from "../core/api.js";
import { buildChapters, chapterForPage, type ChapterSpan } from "../core/chapters.js";
import type { OutlineNode } from "../core/outline.js";

// ------------------------------------------------------------------
// Types
// ------------------------------------------------------------------

export interface NarrationViewControls {
  /** Coarsely highlight the page currently being narrated (1-based, green). */
  markNarrating(page: number): void;
  /** Remove the narration highlight. */
  clearNarrating(): void;
  /** Scroll the reader to a page (1-based) so it follows the narration. */
  goToPage(n: number): void;
}

export interface NarrationPanelOptions {
  /** The reader column (must contain the <nav>); the bar is inserted after it. */
  container: HTMLElement;
  /** The headless reader — used to read the current Position. */
  reader: Reader;
  /** Renderer controls for the follow-along highlight + scroll. */
  view?: NarrationViewControls;
}

/** Controller returned to the app shell. */
export interface NarrationPanelController {
  /** Bind narration to a book (0-based pages internally). Stops any playback. */
  setBook(bookId: number, pageCount: number): void;
  /** Stop playback and unbind (e.g. when returning to the Library). */
  reset(): void;
  /**
   * Notify the panel that the reader has moved to a new page (1-based).
   * Updates the record range defaults and chapter-nav state.
   * Must be called from main.ts onPositionChange.
   */
  onPageChange(page: number): void;
  /**
   * Supply the parsed outline so the panel can derive chapter spans for the
   * "Entire chapter" / "Rest of chapter" record modes and expose chapter-nav
   * info to external callers.  Call after a new document is opened.
   */
  setOutline(outline: OutlineNode[]): void;
}

type Status = "idle" | "generating" | "playing" | "paused" | "error";

interface ChunkState {
  url: string;
  /** Seconds; 0 until the chunk's metadata has been probed. */
  duration: number;
  ready: boolean;
}

const SPEED_OPTIONS = [0.75, 1, 1.25, 1.5, 2];

function formatTime(seconds: number): string {
  if (!isFinite(seconds) || isNaN(seconds)) return "0:00";
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${s.toString().padStart(2, "0")}`;
}

// ------------------------------------------------------------------
// Bootstrap
// ------------------------------------------------------------------

export function initNarrationPanel(opts: NarrationPanelOptions): NarrationPanelController {
  const { container, reader, view } = opts;

  injectStyles();

  const bar = document.createElement("div");
  bar.id = "narration-bar";
  bar.setAttribute("aria-label", "Narration controls");
  bar.innerHTML = buildBarHTML();

  const nav = container.querySelector("nav");
  if (nav?.nextSibling) container.insertBefore(bar, nav.nextSibling);
  else container.appendChild(bar);

  // Collapse the standalone page-navigation <nav> row INTO this bar's control
  // row so the whole reader chrome is just two rows (a control row + an audio
  // row). The nav buttons (#btn-prev, #btn-next, #btn-prev-chapter,
  // #btn-next-chapter, #page-input, …) keep their ids, so the renderer's
  // handlers — which query them by id within the reader column — keep working.
  const navSlot = bar.querySelector<HTMLElement>(".narrate-nav-slot");
  if (nav && navSlot) {
    while (nav.firstChild) navSlot.appendChild(nav.firstChild);
    nav.remove();
  }

  const audio = bar.querySelector<HTMLAudioElement>("#narrate-audio")!;
  const playBtn = bar.querySelector<HTMLButtonElement>("#narrate-play")!;
  const stopBtn = bar.querySelector<HTMLButtonElement>("#narrate-stop")!;
  const prevBtn = bar.querySelector<HTMLButtonElement>("#narrate-prev")!;
  const nextBtn = bar.querySelector<HTMLButtonElement>("#narrate-next")!;
  const rateSel = bar.querySelector<HTMLSelectElement>("#narrate-rate")!;
  const seek = bar.querySelector<HTMLInputElement>("#narrate-seek")!;
  const elapsedEl = bar.querySelector<HTMLElement>("#narrate-elapsed")!;
  const durationEl = bar.querySelector<HTMLElement>("#narrate-duration")!;
  const followCb = bar.querySelector<HTMLInputElement>("#narrate-follow")!;
  const statusEl = bar.querySelector<HTMLElement>("#narrate-status")!;
  const recordFromEl = bar.querySelector<HTMLInputElement>("#narrate-record-from")!;
  const recordToEl = bar.querySelector<HTMLInputElement>("#narrate-record-to")!;
  const recordBtn = bar.querySelector<HTMLButtonElement>("#narrate-record-btn")!;
  const recordScopeSel = bar.querySelector<HTMLSelectElement>("#narrate-record-scope")!;

  // ---- Bound book ----
  let bookId: number | null = null;
  let pageCount = 0;
  // ---- Chapter spans (derived from outline) for record chapter modes ----
  let chapters: ChapterSpan[] = [];
  // ---- Live reader page (1-based); updated via onPageChange ----
  let currentReaderPage = 1;

  // ---- Narration state ----
  let status: Status = "idle";
  let narratingPage = 0; // 0-based
  let playbackRate = 1;

  // ---- Per-page chunk playlist ----
  let chunkCount = 0;
  let chunks: ChunkState[] = [];
  let currentChunk = 0;
  let waitingForChunk: number | null = null;
  let autoPlay = true;
  let pendingSeekOffset: number | null = null;
  // Incremented on every page load / stop; stale async probe callbacks bail.
  let loadToken = 0;
  // Scrubbing: while the user drags the seek bar, timeupdate must not yank the
  // thumb back; the real seek is committed on pointer release.
  let scrubbing = false;
  let scrubValue = 0;

  // ------------------------------------------------------------------
  // UI sync
  // ------------------------------------------------------------------

  function setStatus(s: Status): void {
    status = s;
    updateControls();
  }

  function updateControls(): void {
    const active = status !== "idle"; // a narration session is running
    const playing = status === "playing";
    playBtn.textContent = playing ? "⏸ Pause" : "▶ Play";
    playBtn.disabled = bookId === null;
    stopBtn.disabled = !active;
    prevBtn.disabled = !active || narratingPage <= 0;
    nextBtn.disabled = !active || narratingPage >= pageCount - 1;
    seek.disabled = !active;

    if (status === "generating") statusEl.textContent = `Generating page ${narratingPage + 1}…`;
    else if (status === "playing") statusEl.textContent = `Reading page ${narratingPage + 1}`;
    else if (status === "paused") statusEl.textContent = `Paused — page ${narratingPage + 1}`;
    else if (status === "error") statusEl.textContent = "Narration error.";
    else statusEl.textContent = bookId === null ? "Open a book to listen." : "";

    updateRecordControls();
  }

  // ------------------------------------------------------------------
  // Record: synthesize page range → downloadable WAV
  // ------------------------------------------------------------------

  // (chapter lookup uses chapterForPage from ../core/chapters.ts, applied to `chapters`)

  function updateRecordControls(): void {
    const disabled = bookId === null;
    recordBtn.disabled = disabled;
    recordScopeSel.disabled = disabled;
    const isRange = recordScopeSel.value === "range";
    recordFromEl.disabled = disabled || !isRange;
    recordToEl.disabled = disabled || !isRange;
    if (bookId !== null && pageCount > 0) {
      recordFromEl.max = String(pageCount);
      recordToEl.max = String(pageCount);
      // Default to the live current page (updated via onPageChange on every nav).
      if (!recordFromEl.dataset["userSet"]) recordFromEl.value = String(currentReaderPage);
      if (!recordToEl.dataset["userSet"]) recordToEl.value = String(currentReaderPage);
    }
  }

  // Mark a page input as user-modified so we stop auto-defaulting it.
  recordFromEl.addEventListener("input", () => { recordFromEl.dataset["userSet"] = "1"; });
  recordToEl.addEventListener("input", () => { recordToEl.dataset["userSet"] = "1"; });

  /** Compute the [from, to] (1-based, inclusive) page range from the current scope selection. */
  function resolveRecordRange(): { from: number; to: number } | null {
    if (bookId === null) return null;
    const scope = recordScopeSel.value;
    if (scope === "range") {
      const from = Math.max(1, parseInt(recordFromEl.value, 10) || 1);
      const to = Math.min(pageCount, parseInt(recordToEl.value, 10) || pageCount);
      return { from, to };
    }
    // Chapter-based scopes: use the derived chapter spans (set via setOutline).
    const ch = chapterForPage(chapters, currentReaderPage);
    if (!ch) {
      // No chapter found — fall back to current page only.
      return { from: currentReaderPage, to: currentReaderPage };
    }
    if (scope === "entire-chapter") {
      return { from: ch.startPage, to: ch.endPage };
    }
    // scope === "rest-of-chapter"
    return { from: currentReaderPage, to: ch.endPage };
  }

  recordScopeSel.addEventListener("change", () => {
    updateRecordControls();
  });

  recordBtn.addEventListener("click", async () => {
    if (bookId === null) return;
    const range = resolveRecordRange();
    if (!range) return;
    const { from, to } = range;
    if (from > to) {
      statusEl.textContent = "Record: start page must be <= end page.";
      return;
    }
    recordBtn.disabled = true;
    recordBtn.classList.add("recording");
    recordBtn.dataset["tip"] = "Recording…";
    statusEl.textContent = `Recording pages ${from}–${to}…`;
    try {
      // Backend uses 0-based pages; UI shows 1-based
      const blob = await recordNarration(bookId, from - 1, to - 1);
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `narration-p${from}-${to}.wav`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      statusEl.textContent = `Downloaded narration-p${from}-${to}.wav`;
    } catch (err: unknown) {
      statusEl.textContent = `Record failed: ${err instanceof Error ? err.message : String(err)}`;
    } finally {
      recordBtn.disabled = bookId === null;
      recordBtn.classList.remove("recording");
      recordBtn.dataset["tip"] = "Start recording";
    }
  });

  function cumulativeBefore(i: number): number {
    let s = 0;
    for (let k = 0; k < i && k < chunks.length; k++) s += chunks[k]?.duration || 0;
    return s;
  }

  function recomputeDuration(): void {
    let s = 0;
    for (const c of chunks) s += c?.duration || 0;
    durationEl.textContent = formatTime(s);
    seek.max = String(s > 0 ? s : 100);
  }

  function setElapsed(t: number): void {
    elapsedEl.textContent = formatTime(t);
    seek.value = String(t);
  }

  // ------------------------------------------------------------------
  // Chunk playback
  // ------------------------------------------------------------------

  function expectedSrcSuffix(): string {
    return pageChunkUrl(bookId!, narratingPage, currentChunk);
  }

  function srcIsCurrent(): boolean {
    return audio.src.endsWith(expectedSrcSuffix());
  }

  function playChunk(i: number, auto: boolean): void {
    if (bookId === null) return;
    const url = pageChunkUrl(bookId, narratingPage, i);
    if (!chunks[i]) chunks[i] = { url, duration: 0, ready: false };
    currentChunk = i;
    autoPlay = auto;
    audio.src = url;
    audio.load(); // resets playbackRate to 1; re-applied in the canplay handler
  }

  /**
   * Probe chunk `i` with a throwaway Audio element: records its duration and
   * warms the server cache so the main element plays it instantly. Chains to
   * i+1 to stay synth-ahead of playback.
   */
  function probeChunk(page: number, i: number, token: number): void {
    if (bookId === null || token !== loadToken) return;
    if (i < 0 || i >= chunkCount) return;
    const existing = chunks[i];
    if (existing?.ready) {
      probeChunk(page, i + 1, token);
      return;
    }
    const url = pageChunkUrl(bookId, page, i);
    chunks[i] = { url, duration: existing?.duration || 0, ready: false };

    const probe = new Audio();
    probe.preload = "metadata";
    const cleanup = (): void => {
      probe.removeEventListener("loadedmetadata", onMeta);
      probe.removeEventListener("error", onErr);
      probe.removeAttribute("src");
    };
    const onMeta = (): void => {
      cleanup();
      if (token !== loadToken) return;
      const d = isFinite(probe.duration) ? probe.duration : 0;
      chunks[i] = { url, duration: d, ready: true };
      recomputeDuration();
      if (waitingForChunk === i) {
        waitingForChunk = null;
        playChunk(i, true);
      }
      probeChunk(page, i + 1, token);
    };
    const onErr = (): void => {
      cleanup();
      // Leave un-ready; retried when actually needed (ended handler re-probes).
    };
    probe.addEventListener("loadedmetadata", onMeta);
    probe.addEventListener("error", onErr);
    probe.src = url;
  }

  function showPage(page: number): void {
    narratingPage = page;
    view?.markNarrating(page + 1);
    if (followCb.checked) view?.goToPage(page + 1);
  }

  function loadPage(page: number, auto: boolean): void {
    if (bookId === null) return;
    const token = ++loadToken;

    chunkCount = 0;
    chunks = [];
    currentChunk = 0;
    waitingForChunk = null;
    pendingSeekOffset = null;
    autoPlay = auto;

    audio.pause();
    audio.removeAttribute("src");
    audio.load();

    showPage(page);
    setStatus("generating");
    setElapsed(0);
    durationEl.textContent = "0:00";

    getNarrationPlan(bookId, page)
      .then((plan) => {
        if (token !== loadToken) return;
        chunkCount = plan.chunk_count;
        if (chunkCount <= 0) {
          advancePastEmptyPage(page);
          return;
        }
        playChunk(0, auto);
        probeChunk(page, 1, token);
      })
      .catch((err: unknown) => {
        if (token !== loadToken) return;
        if (String(err).includes("422")) {
          advancePastEmptyPage(page);
          return;
        }
        setStatus("error");
      });
  }

  function advancePastEmptyPage(page: number): void {
    const next = page + 1;
    if (next >= pageCount) {
      finish();
      return;
    }
    loadPage(next, true);
  }

  function finish(): void {
    setStatus("idle");
    view?.clearNarrating();
    statusEl.textContent = "Finished narrating.";
  }

  // ------------------------------------------------------------------
  // Audio element events
  // ------------------------------------------------------------------

  audio.addEventListener("canplay", () => {
    if (!srcIsCurrent()) return;
    const i = currentChunk;
    if (isFinite(audio.duration) && audio.duration > 0) {
      chunks[i] = { url: chunks[i]?.url ?? audio.src, duration: audio.duration, ready: true };
      recomputeDuration();
    }
    // load() (called by playChunk) reset playbackRate to 1; restore the user's choice.
    audio.playbackRate = playbackRate;
    if (pendingSeekOffset != null) {
      audio.currentTime = Math.min(
        pendingSeekOffset,
        isFinite(audio.duration) ? audio.duration : pendingSeekOffset
      );
      pendingSeekOffset = null;
    }
    if (autoPlay) {
      setStatus("playing");
      audio.play().catch(() => setStatus("paused"));
    } else {
      setStatus("paused");
    }
  });

  audio.addEventListener("timeupdate", () => {
    if (scrubbing) return; // don't fight a drag
    setElapsed(cumulativeBefore(currentChunk) + audio.currentTime);
  });

  audio.addEventListener("ended", () => {
    if (!srcIsCurrent()) return;
    const next = currentChunk + 1;
    if (next < chunkCount) {
      if (chunks[next]?.ready) {
        playChunk(next, true);
      } else {
        waitingForChunk = next;
        setStatus("generating");
        probeChunk(narratingPage, next, loadToken);
      }
      return;
    }
    // End of page → auto-advance.
    const nextPage = narratingPage + 1;
    if (nextPage >= pageCount) {
      finish();
      return;
    }
    loadPage(nextPage, true);
  });

  audio.addEventListener("error", () => {
    if (!srcIsCurrent()) return;
    setStatus("error");
  });

  // ------------------------------------------------------------------
  // Transport
  // ------------------------------------------------------------------

  playBtn.addEventListener("click", () => {
    if (bookId === null) return;
    if (status === "idle" || status === "error") {
      loadPage(reader.position.page - 1, true); // reader page is 1-based
    } else if (status === "playing") {
      audio.pause();
      setStatus("paused");
    } else if (status === "paused") {
      audio.play().catch(() => {});
      setStatus("playing");
    }
  });

  stopBtn.addEventListener("click", () => stopPlayback("Stopped."));

  function stopPlayback(message: string): void {
    loadToken++; // invalidate in-flight probes
    audio.pause();
    audio.removeAttribute("src");
    audio.load();
    setStatus("idle");
    view?.clearNarrating();
    statusEl.textContent = message;
  }

  prevBtn.addEventListener("click", () => {
    if (status === "idle") return;
    loadPage(Math.max(0, narratingPage - 1), true);
  });
  nextBtn.addEventListener("click", () => {
    if (status === "idle") return;
    loadPage(Math.min(pageCount - 1, narratingPage + 1), true);
  });

  rateSel.addEventListener("change", () => {
    playbackRate = parseFloat(rateSel.value);
    audio.playbackRate = playbackRate;
  });

  function seekTo(target: number): void {
    // target = page-level seconds
    if (status === "idle") return;
    let acc = 0;
    let c = 0;
    for (c = 0; c < chunkCount; c++) {
      const d = chunks[c]?.duration || 0;
      if (acc + d > target || c === chunkCount - 1) break;
      acc += d;
    }
    const offset = Math.max(0, target - acc);
    // Resume if we were playing OR parked "generating" at a cache boundary —
    // otherwise scrubbing out of the parked state leaves the bar frozen.
    const wantPlay = status === "playing" || status === "generating";
    if (c === currentChunk) {
      audio.currentTime = offset;
      if (wantPlay && audio.paused) audio.play().then(() => setStatus("playing")).catch(() => {});
    } else if (chunks[c]?.ready) {
      pendingSeekOffset = offset;
      playChunk(c, wantPlay);
    } else {
      return; // chunk not synthesized yet — ignore (genuine race only)
    }
    setElapsed(target);
  }

  // Relative seek: move the playhead by `delta` seconds from the current
  // position, clamped to [0, total loaded].  Deliberately simple/best-effort —
  // reliable seeking across the streamed per-chunk audio files is its own effort
  // (Web Audio timeline rewrite, see open_issues.md #32).
  function relativeSeek(delta: number): void {
    if (status === "idle") return;
    const currentPos = scrubbing
      ? scrubValue
      : cumulativeBefore(currentChunk) + audio.currentTime;
    let totalLoaded = 0;
    for (const c of chunks) totalLoaded += c?.duration || 0;
    const raw = currentPos + delta;
    const target = totalLoaded > 0 ? Math.max(0, Math.min(totalLoaded, raw)) : Math.max(0, raw);
    seekTo(target);
  }

  bar.querySelectorAll<HTMLButtonElement>(".narrate-seek-rel").forEach((btn) => {
    btn.addEventListener("click", () => {
      const delta = parseInt(btn.dataset.delta ?? "0", 10);
      relativeSeek(delta);
    });
  });

  // `input` fires continuously during a drag; while dragging we only move the
  // thumb and commit the real seek on pointer-up. A change with no active drag
  // (keyboard arrows / programmatic) seeks immediately.
  seek.addEventListener("input", () => {
    const v = parseFloat(seek.value);
    if (scrubbing) {
      scrubValue = v;
      setElapsed(v);
    } else {
      seekTo(v);
    }
  });
  seek.addEventListener("pointerdown", () => {
    if (status === "idle") return;
    scrubbing = true;
    scrubValue = parseFloat(seek.value);
  });
  function endScrub(): void {
    if (!scrubbing) return;
    scrubbing = false;
    seekTo(scrubValue);
  }
  seek.addEventListener("pointerup", endScrub);
  seek.addEventListener("pointercancel", endScrub);

  updateControls();

  // ------------------------------------------------------------------
  // Popover wiring — Listen + Record
  // ------------------------------------------------------------------

  const listenTrigger = bar.querySelector<HTMLButtonElement>("#narrate-listen-trigger")!;
  const listenPopover = bar.querySelector<HTMLElement>("#narrate-listen-popover")!;
  const recordTrigger = bar.querySelector<HTMLButtonElement>("#narrate-record-trigger")!;
  const recordPopover = bar.querySelector<HTMLElement>("#narrate-record-popover")!;

  function openPopover(trigger: HTMLButtonElement, popover: HTMLElement): void {
    popover.hidden = false;
    trigger.setAttribute("aria-expanded", "true");
  }

  function closePopover(trigger: HTMLButtonElement, popover: HTMLElement): void {
    popover.hidden = true;
    trigger.setAttribute("aria-expanded", "false");
  }

  function closeAllPopovers(): void {
    closePopover(listenTrigger, listenPopover);
    closePopover(recordTrigger, recordPopover);
  }

  listenTrigger.addEventListener("click", (e) => {
    e.stopPropagation();
    const willOpen = listenPopover.hidden;
    closeAllPopovers();
    if (willOpen) openPopover(listenTrigger, listenPopover);
  });

  recordTrigger.addEventListener("click", (e) => {
    e.stopPropagation();
    const willOpen = recordPopover.hidden;
    closeAllPopovers();
    if (willOpen) openPopover(recordTrigger, recordPopover);
  });

  // Close on outside click
  document.addEventListener("click", (e) => {
    const target = e.target as Node;
    const inBar = bar.contains(target);
    if (!inBar) closeAllPopovers();
  });

  // Close on Escape
  document.addEventListener("keydown", (e: KeyboardEvent) => {
    if (e.key === "Escape") closeAllPopovers();
  });

  // ------------------------------------------------------------------
  // Controller
  // ------------------------------------------------------------------

  return {
    setBook(id: number, count: number): void {
      stopPlayback("");
      bookId = id;
      pageCount = count;
      // Reset chapter spans; they will be supplied via setOutline once the
      // new document's outline is parsed.
      chapters = [];
      currentReaderPage = 1;
      // Reset user-set flags so page inputs default to current reader position.
      delete recordFromEl.dataset["userSet"];
      delete recordToEl.dataset["userSet"];
      updateControls();
    },
    reset(): void {
      stopPlayback("");
      bookId = null;
      pageCount = 0;
      chapters = [];
      currentReaderPage = 1;
      delete recordFromEl.dataset["userSet"];
      delete recordToEl.dataset["userSet"];
      updateControls();
    },
    onPageChange(page: number): void {
      currentReaderPage = page;
      // Refresh the record range defaults (only if not user-overridden).
      updateRecordControls();
    },
    setOutline(outline: OutlineNode[]): void {
      chapters = buildChapters(outline, pageCount);
    },
  };
}

// ------------------------------------------------------------------
// HTML template
// ------------------------------------------------------------------

function buildBarHTML(): string {
  const speedOptions = SPEED_OPTIONS.map(
    (s) => `<option value="${s}"${s === 1 ? " selected" : ""}>${s}×</option>`
  ).join("");
  return `
    <div class="narrate-row narrate-row--single">
      <!-- LEFT: page-navigation buttons moved in from the old <nav> at runtime -->
      <span class="narrate-nav-slot"></span>

      <!-- RIGHT cluster -->
      <span class="narrate-right-cluster">

        <!-- Play/Pause — always visible, one-click -->
        <button id="narrate-play" class="narrate-btn narrate-btn--primary" aria-label="Play narration" data-tip="Play / Pause">▶ Play</button>

        <!-- Status — inline, truncating -->
        <span id="narrate-status" class="narrate-status" aria-live="polite"></span>

        <!-- Listen popover trigger -->
        <span class="narrate-popover-wrap" id="narrate-listen-wrap">
          <button
            class="narrate-btn narrate-icon-btn"
            id="narrate-listen-trigger"
            aria-haspopup="true"
            aria-expanded="false"
            aria-label="Listen controls"
            data-tip="Listen controls"
          >&#127911;</button>
          <div class="narrate-popover" id="narrate-listen-popover" hidden>
            <!-- Transport row -->
            <div class="narrate-pop-row">
              <button id="narrate-prev" class="narrate-btn narrate-icon-btn" aria-label="Narrate previous page" data-tip="Previous page">⏮</button>
              <button id="narrate-stop" class="narrate-btn narrate-icon-btn" aria-label="Stop narration" data-tip="Stop">⏹</button>
              <button id="narrate-next" class="narrate-btn narrate-icon-btn" aria-label="Narrate next page" data-tip="Next page">⏭</button>
            </div>
            <!-- Seek row -->
            <div class="narrate-pop-row narrate-pop-seek-row">
              <span id="narrate-elapsed" class="narrate-time">0:00</span>
              <input id="narrate-seek" class="narrate-seek" type="range" min="0" max="100" step="0.5" value="0" aria-label="Seek narration" />
              <span id="narrate-duration" class="narrate-time">0:00</span>
            </div>
            <!-- Relative seek presets -->
            <div class="narrate-pop-row narrate-seek-btns">
              <button class="narrate-btn narrate-seek-rel" data-delta="-20" aria-label="Seek back 20 seconds" data-tip="Back 20s">−20s</button>
              <button class="narrate-btn narrate-seek-rel" data-delta="-10" aria-label="Seek back 10 seconds" data-tip="Back 10s">−10s</button>
              <button class="narrate-btn narrate-seek-rel" data-delta="-5" aria-label="Seek back 5 seconds" data-tip="Back 5s">−5s</button>
              <button class="narrate-btn narrate-seek-rel" data-delta="5" aria-label="Seek forward 5 seconds" data-tip="Forward 5s">+5s</button>
              <button class="narrate-btn narrate-seek-rel" data-delta="10" aria-label="Seek forward 10 seconds" data-tip="Forward 10s">+10s</button>
              <button class="narrate-btn narrate-seek-rel" data-delta="20" aria-label="Seek forward 20 seconds" data-tip="Forward 20s">+20s</button>
            </div>
            <!-- Speed + Follow row -->
            <div class="narrate-pop-row narrate-pop-settings-row">
              <label class="narrate-field">
                Speed
                <select id="narrate-rate" class="narrate-select" aria-label="Playback speed">${speedOptions}</select>
              </label>
              <label class="narrate-field narrate-follow-label">
                <input id="narrate-follow" type="checkbox" checked />
                Follow
              </label>
            </div>
          </div>
        </span>

        <!-- Record popover trigger -->
        <span class="narrate-popover-wrap" id="narrate-record-wrap">
          <button
            class="narrate-record-dot"
            id="narrate-record-trigger"
            aria-haspopup="true"
            aria-expanded="false"
            aria-label="Record narration"
            data-tip="Record narration to file"
          ><span class="narrate-record-dot__disc" aria-hidden="true"></span></button>
          <div class="narrate-popover narrate-popover--right" id="narrate-record-popover" hidden>
            <div class="narrate-pop-row narrate-pop-record-row">
              <select id="narrate-record-scope" class="narrate-select narrate-record-scope" aria-label="Record scope" disabled>
                <option value="range">Range</option>
                <option value="rest-of-chapter">Rest of chapter</option>
                <option value="entire-chapter">Entire chapter</option>
              </select>
            </div>
            <div class="narrate-pop-row">
              <input id="narrate-record-from" class="narrate-page-input" type="number" min="1" value="1" aria-label="Record from page" />
              <span class="narrate-record-sep">–</span>
              <input id="narrate-record-to" class="narrate-page-input" type="number" min="1" value="1" aria-label="Record to page" />
            </div>
            <div class="narrate-pop-row">
              <button id="narrate-record-btn" class="narrate-record-dot narrate-record-submit" aria-label="Start recording" data-tip="Start recording" disabled>
                <span class="narrate-record-dot__disc" aria-hidden="true"></span>
              </button>
            </div>
          </div>
        </span>

      </span><!-- /narrate-right-cluster -->
    </div>
    <audio id="narrate-audio" aria-hidden="true"></audio>
  `;
}

// ------------------------------------------------------------------
// Styles
// ------------------------------------------------------------------

function injectStyles(): void {
  if (document.getElementById("narration-bar-styles")) return;
  const style = document.createElement("style");
  style.id = "narration-bar-styles";
  style.textContent = `
    /* ---- Bar shell: single row ---- */
    #narration-bar {
      flex-shrink: 0;
      width: 100%;
      padding: 0 1.5rem;
      background: var(--surface);
      border-top: 1px solid var(--border);
      display: flex;
      flex-direction: column;
    }

    /* ---- Single row layout ---- */
    .narrate-row--single {
      display: flex;
      align-items: center;
      gap: 0.45rem;
      min-height: 2.5rem;
    }

    /* ---- Left nav slot ---- */
    .narrate-nav-slot {
      display: flex;
      align-items: center;
      gap: 0.4rem;
      flex-wrap: wrap;
      flex-shrink: 0;
    }
    .narrate-nav-slot button {
      padding: 0.28rem 0.6rem;
      background: var(--surface2);
      color: var(--text);
      border: none;
      border-radius: 4px;
      cursor: pointer;
      font-size: 0.82rem;
      flex-shrink: 0;
    }
    .narrate-nav-slot button:hover:not(:disabled) { background: var(--border); }
    .narrate-nav-slot button:disabled { opacity: 0.45; cursor: not-allowed; }
    .narrate-nav-slot label {
      font-size: 0.8rem;
      color: var(--text);
      opacity: 0.85;
      white-space: nowrap;
    }

    /* ---- Right cluster: pushed to far right ---- */
    .narrate-right-cluster {
      display: flex;
      align-items: center;
      gap: 0.35rem;
      margin-left: auto;
      flex-shrink: 0;
    }

    /* ---- Standard buttons ---- */
    .narrate-btn {
      padding: 0.3rem 0.6rem;
      background: var(--surface2);
      color: var(--text);
      border: none;
      border-radius: 4px;
      cursor: pointer;
      font-size: 0.82rem;
      flex-shrink: 0;
      line-height: 1;
    }
    .narrate-btn:hover:not(:disabled) { background: var(--border); }
    .narrate-btn--primary {
      background: var(--accent2);
      color: var(--accent2-text, #111111);
      font-weight: 600;
      letter-spacing: 0.01em;
    }
    .narrate-btn--primary:hover:not(:disabled) {
      background: var(--accent2-hover);
      color: var(--accent2-text, #111111);
    }
    .narrate-btn:disabled { opacity: 0.45; cursor: not-allowed; }

    /* Square icon button (no text label) */
    .narrate-icon-btn {
      width: 2rem;
      height: 2rem;
      padding: 0;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font-size: 1rem;
    }

    /* ---- Status span: inline, truncating ---- */
    .narrate-status {
      font-size: 0.78rem;
      color: var(--accent);
      max-width: 14rem;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      flex-shrink: 1;
    }

    /* ---- Popover wrapper (relative position anchor) ---- */
    .narrate-popover-wrap {
      position: relative;
      flex-shrink: 0;
    }

    /* ---- Popover panel — matches Appearance/Search visual language ----
       The narration bar sits near the TOP of the reading area, so popovers
       open DOWNWARD (below the trigger) to avoid being clipped off the top. */
    .narrate-popover {
      position: absolute;
      top: calc(100% + 8px);
      right: 0;
      z-index: 9999;
      max-height: 70vh;
      overflow-y: auto;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 8px;
      box-shadow: 0 10px 28px rgba(0,0,0,0.45);
      padding: 0.65rem 0.85rem;
      min-width: 220px;
      display: flex;
      flex-direction: column;
      gap: 0.5rem;
    }

    /* ---- Row inside a popover ---- */
    .narrate-pop-row {
      display: flex;
      align-items: center;
      gap: 0.35rem;
      flex-wrap: nowrap;
    }

    /* Seek slider row: slider eats remaining width */
    .narrate-pop-seek-row {
      gap: 0.4rem;
    }
    .narrate-pop-seek-row .narrate-seek {
      flex: 1 1 5rem;
      min-width: 4rem;
      accent-color: var(--accent2-hover);
    }

    /* Seek preset buttons row */
    .narrate-seek-btns {
      justify-content: center;
      gap: 0.15rem;
    }
    .narrate-seek-btns .narrate-btn {
      padding: 0.22rem 0.3rem;
      font-size: 0.72rem;
      min-width: 2rem;
    }

    /* Speed + Follow row */
    .narrate-pop-settings-row {
      border-top: 1px solid var(--border);
      padding-top: 0.4rem;
      margin-top: 0.1rem;
      gap: 0.75rem;
    }

    /* Record scope row */
    .narrate-pop-record-row .narrate-record-scope {
      width: 100%;
    }

    /* ---- Time displays ---- */
    .narrate-time {
      font-size: 0.75rem;
      color: var(--accent2-hover);
      font-variant-numeric: tabular-nums;
      min-width: 2.4rem;
      text-align: center;
      flex-shrink: 0;
    }

    /* ---- Form controls ---- */
    .narrate-field {
      display: flex;
      align-items: center;
      gap: 0.3rem;
      font-size: 0.8rem;
      color: var(--text);
      opacity: 0.85;
      flex-shrink: 0;
      white-space: nowrap;
    }
    .narrate-follow-label {
      margin-left: auto;
    }
    .narrate-select {
      padding: 0.18rem 0.28rem;
      background: var(--surface2);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 4px;
      font-size: 0.8rem;
    }
    .narrate-record-scope { min-width: 6rem; }

    /* ---- Page range inputs ---- */
    .narrate-page-input {
      width: 3.4rem;
      padding: 0.18rem 0.28rem;
      background: var(--surface2);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 4px;
      font-size: 0.8rem;
      text-align: center;
    }
    .narrate-page-input:disabled { opacity: 0.45; }
    .narrate-record-sep {
      font-size: 0.8rem;
      color: var(--text);
      opacity: 0.7;
      flex-shrink: 0;
    }

    /* ---- Round red record button (trigger + submit inside popover) ---- */
    .narrate-record-dot {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 1.9rem;
      height: 1.9rem;
      border-radius: 50%;
      border: 2px solid rgba(255,255,255,0.18);
      background: var(--surface2);
      cursor: pointer;
      flex-shrink: 0;
      padding: 0;
      transition: border-color 0.15s, box-shadow 0.15s;
    }
    .narrate-record-dot:hover:not(:disabled) {
      border-color: rgba(255,255,255,0.38);
      box-shadow: 0 0 0 2px rgba(224,53,43,0.3);
    }
    .narrate-record-dot:disabled {
      opacity: 0.45;
      cursor: not-allowed;
    }
    /* Submit button inside record popover is slightly larger */
    .narrate-record-submit {
      width: 2.25rem;
      height: 2.25rem;
      margin: 0 auto;
    }
    /* The solid red disc inside */
    .narrate-record-dot__disc {
      display: block;
      width: 0.8rem;
      height: 0.8rem;
      border-radius: 50%;
      background: #e0352b;
      transition: transform 0.15s;
    }
    /* While recording: disc pulses */
    .narrate-record-dot.recording .narrate-record-dot__disc {
      border-radius: 3px;
      animation: narrate-rec-pulse 0.9s ease-in-out infinite alternate;
    }
    .narrate-record-dot.recording {
      border-color: #e0352b;
      box-shadow: 0 0 0 3px rgba(224,53,43,0.35);
    }
    @keyframes narrate-rec-pulse {
      from { opacity: 1;   transform: scale(1);    background: #e0352b; }
      to   { opacity: 0.55; transform: scale(0.82); background: #ff5c54; }
    }
  `;
  document.head.appendChild(style);
}
