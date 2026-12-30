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
import {
  reportClientError,
  getNarrationPlan,
  getNarrationVoices,
  pageChunkUrl,
  startRecording,
  getRecordProgress,
  stopRecording,
  recordDownloadUrl,
} from "../core/api.js";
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
   * After a page refresh: if this tab was listening to the book just bound
   * with setBook, pick the narration up at the same page and second. Returns
   * true when it did. (A browser may refuse to start sound without a click;
   * the narration then waits, paused at that place, for Play.)
   */
  resumeSaved(): boolean;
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

/** Where this tab is in a narration; kept in session storage across a refresh. */
const SESSION_KEY = "reader.narration";
interface SavedNarration {
  bookId: number;
  page: number; // 0-based
  chunk: number;
  /** Seconds into that chunk. */
  offset: number;
  playing: boolean;
  rate: number;
  follow: boolean;
}

interface ChunkState {
  url: string;
  /** Seconds; 0 until the chunk's metadata has been probed. */
  duration: number;
  ready: boolean;
}

const SPEED_OPTIONS = [0.75, 1, 1.25, 1.5, 2];

/** How much sound is made ahead of the page being read, in seconds. */
const AHEAD_SECONDS = 180;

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
  const recordStopBtn = bar.querySelector<HTMLButtonElement>("#narrate-record-stop-btn")!;
  const recordScopeSel = bar.querySelector<HTMLSelectElement>("#narrate-record-scope")!;
  const whenPlaying = bar.querySelector<HTMLElement>("#narrate-when-playing")!;
  const voiceSel = bar.querySelector<HTMLSelectElement>("#narrate-voice")!;

  // ---- Bound book ----
  let bookId: number | null = null;
  let pageCount = 0;
  // ---- Chapter spans (derived from outline) for record chapter modes ----
  let chapters: ChapterSpan[] = [];
  // ---- Live reader page (1-based); updated via onPageChange ----
  let currentReaderPage = 1;

  // ---- Recording job state ----
  let recordJobId: string | null = null;
  let recordPollInterval: ReturnType<typeof setInterval> | null = null;

  // ---- Voice ----
  // The non-default voice to read in, or undefined for the default voice (whose
  // requests carry no voice at all). The choice is remembered across visits.
  let voice: string | undefined;
  let hasVoiceChoice = false; // this Mac has more than one voice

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
    saveSession();
  }

  // ------------------------------------------------------------------
  // The narration survives a page refresh: where it is, is written down as it
  // plays, and read back by resumeSaved() once the book is open again.
  // ------------------------------------------------------------------
  let pendingResume: SavedNarration | null = null;

  function saveSession(): void {
    try {
      if (bookId === null || status === "idle" || status === "error") {
        sessionStorage.removeItem(SESSION_KEY);
        return;
      }
      const saved: SavedNarration = {
        bookId,
        page: narratingPage,
        chunk: currentChunk,
        offset: srcIsCurrent() ? audio.currentTime || 0 : 0,
        playing: status !== "paused",
        rate: playbackRate,
        follow: followCb.checked,
      };
      sessionStorage.setItem(SESSION_KEY, JSON.stringify(saved));
    } catch { /* storage blocked */ }
  }

  function readSession(): SavedNarration | null {
    try {
      const s = JSON.parse(sessionStorage.getItem(SESSION_KEY) ?? "null") as SavedNarration | null;
      return s && typeof s.bookId === "number" && s.page >= 0 ? s : null;
    } catch {
      return null;
    }
  }

  window.addEventListener("pagehide", () => {
    if (status !== "idle" && status !== "error") saveSession();
  });

  /** What went wrong, shown beside "Narration error" and sent to the server's log. */
  let errorDetail = "";
  function fail(detail: string): void {
    errorDetail = detail;
    reportClientError("narration", `book ${bookId} page ${narratingPage + 1} part ${currentChunk + 1}: ${detail}`);
    setStatus("error");
  }

  /** Set status text; clears success styling unless `success` is true. */
  function setStatusText(text: string, success = false): void {
    if (success) {
      statusEl.classList.add("narrate-status--success");
    } else {
      statusEl.classList.remove("narrate-status--success");
    }
    statusEl.textContent = text;
  }

  function updateControls(): void {
    const active = status !== "idle"; // a narration session is running
    const playing = status === "playing";
    const isActive = status === "generating" || status === "playing" || status === "paused";
    // While a record job is running, Play is disabled (#52 mutual exclusion).
    const recordRunning = recordJobId !== null;
    playBtn.textContent = playing ? "⏸ Pause" : "▶ Play";
    playBtn.disabled = bookId === null || recordRunning;
    // The voice is chosen before Play: while a session runs the toggle steps
    // aside, so the playing bar is laid out exactly as it always was.
    voiceSel.hidden = !hasVoiceChoice || isActive;
    voiceSel.disabled = recordRunning; // a recording keeps the voice it started in
    stopBtn.disabled = !active;
    prevBtn.disabled = !active || narratingPage <= 0;
    nextBtn.disabled = !active || narratingPage >= pageCount - 1;
    seek.disabled = !active;

    // Show/hide the inline listen controls cluster
    whenPlaying.hidden = !isActive;

    if (status === "generating") setStatusText(`Generating page ${narratingPage + 1}…`);
    else if (status === "playing") setStatusText(`Reading page ${narratingPage + 1}`);
    else if (status === "paused") setStatusText(`Paused — page ${narratingPage + 1}`);
    else if (status === "error") {
      setStatusText(`Narration error on page ${narratingPage + 1}${errorDetail ? `: ${errorDetail}` : ""}. Press Play to try again.`);
    }
    else setStatusText(bookId === null ? "Open a book to listen." : "");

    updateRecordControls(recordJobId !== null);
  }

  // ------------------------------------------------------------------
  // Record: synthesize page range → downloadable MP3
  // ------------------------------------------------------------------

  // (chapter lookup uses chapterForPage from ../core/chapters.ts, applied to `chapters`)

  function updateRecordControls(locked = false): void {
    const disabled = bookId === null;
    // While narration is playing/generating/paused, record controls are locked too (#52).
    const playLocked = status === "playing" || status === "generating" || status === "paused";
    const effectiveLocked = locked || playLocked;
    // While a job is running (locked=true): disable trigger + scope + inputs + submit.
    recordBtn.disabled = disabled || effectiveLocked;
    recordScopeSel.disabled = disabled || effectiveLocked;
    const isRange = recordScopeSel.value === "range";
    recordFromEl.disabled = disabled || effectiveLocked || !isRange;
    recordToEl.disabled = disabled || effectiveLocked || !isRange;
    recordStopBtn.hidden = !locked;
    recordStopBtn.disabled = !locked;
    // The trigger button itself is also locked while recording.
    const recordTriggerEl = bar.querySelector<HTMLButtonElement>("#narrate-record-trigger");
    if (recordTriggerEl) recordTriggerEl.disabled = effectiveLocked;
    if (bookId !== null && pageCount > 0) {
      recordFromEl.max = String(pageCount);
      recordToEl.max = String(pageCount);
      if (isRange) {
        // Range scope: auto-default only if user hasn't manually set the input.
        if (!recordFromEl.dataset["userSet"]) recordFromEl.value = String(currentReaderPage);
        if (!recordToEl.dataset["userSet"]) recordToEl.value = String(currentReaderPage);
      } else {
        // Chapter-based scopes: always derive BOTH bounds from the chapter span.
        // User overrides do not apply here — the scope itself defines the range.
        const ch = chapterForPage(chapters, currentReaderPage);
        if (ch) {
          if (recordScopeSel.value === "entire-chapter") {
            recordFromEl.value = String(ch.startPage);
            recordToEl.value = String(ch.endPage);
          } else {
            // rest-of-chapter
            recordFromEl.value = String(currentReaderPage);
            recordToEl.value = String(ch.endPage);
          }
        } else {
          // No chapter found — fall back to current page only.
          recordFromEl.value = String(currentReaderPage);
          recordToEl.value = String(currentReaderPage);
        }
      }
    }
  }

  function lockRecordControls(): void {
    updateRecordControls(true);
    playBtn.disabled = true;             // #52: lock Play while recording
    recordBtn.classList.add("recording");
  }

  function unlockRecordControls(): void {
    updateRecordControls(false);
    playBtn.disabled = bookId === null;  // #52: re-enable Play when recording ends
    recordBtn.classList.remove("recording");
    recordJobId = null;
  }

  function clearRecordPoll(): void {
    if (recordPollInterval !== null) {
      clearInterval(recordPollInterval);
      recordPollInterval = null;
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
      setStatusText("Record: start page must be <= end page.");
      return;
    }

    // Clear any stale poll from a previous job.
    clearRecordPoll();

    // Lock controls immediately so the user can't double-trigger.
    lockRecordControls();
    setStatusText(`Starting recording for pages ${from}–${to}…`);

    const currentBookId = bookId;

    let jobId: string;
    try {
      // Backend uses 0-based pages; UI shows 1-based
      const result = await startRecording(currentBookId, from - 1, to - 1, voice);
      jobId = result.jobId;
      recordJobId = jobId;
    } catch (err: unknown) {
      setStatusText(`Record failed: ${err instanceof Error ? err.message : String(err)}`);
      unlockRecordControls();
      return;
    }

    // Poll every ~1 s for progress.
    recordPollInterval = setInterval(() => {
      void (async () => {
        // Guard: if the book changed or job was cleared, bail.
        if (recordJobId !== jobId || bookId !== currentBookId) {
          clearRecordPoll();
          unlockRecordControls();
          return;
        }
        let progress: Awaited<ReturnType<typeof getRecordProgress>>;
        try {
          progress = await getRecordProgress(currentBookId, jobId);
        } catch {
          // Transient fetch error — keep polling.
          return;
        }

        const { status: jobStatus, pagesDone, totalPages, percent, error, downloadReady } = progress;

        if (jobStatus === "running") {
          setStatusText(`Recording page ${pagesDone}/${totalPages} (${Math.round(percent)}%)…`);
          return;
        }

        // Terminal state: done, stopped, or error.
        clearRecordPoll();

        if (jobStatus === "error") {
          setStatusText(`Record failed: ${error ?? "unknown error"}`);
          unlockRecordControls();
          return;
        }

        // done or stopped — trigger native download if the file is ready.
        if (downloadReady) {
          const a = document.createElement("a");
          a.href = recordDownloadUrl(currentBookId, jobId);
          a.download = "";
          document.body.appendChild(a);
          a.click();
          a.remove();
          if (jobStatus === "stopped") {
            setStatusText(`Partial save — pages up to ${pagesDone}.`);
          } else {
            setStatusText(`✓ Saved pages ${from}–${to}`, true);
          }
        } else {
          setStatusText(
            jobStatus === "stopped"
              ? `Recording stopped (no audio ready yet).`
              : `Recording done but file not available.`
          );
        }
        unlockRecordControls();
      })();
    }, 1000);
  });

  recordStopBtn.addEventListener("click", () => {
    const jobId = recordJobId;
    if (jobId === null || bookId === null) return;
    const currentBookId = bookId;
    setStatusText("Stopping recording…");
    stopRecording(currentBookId, jobId).catch(() => {
      // Ignore stop errors; the poll loop will pick up the final state.
    });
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
    return pageChunkUrl(bookId!, narratingPage, currentChunk, voice);
  }

  function srcIsCurrent(): boolean {
    return audio.src.endsWith(expectedSrcSuffix());
  }

  function playChunk(i: number, auto: boolean): void {
    if (bookId === null) return;
    const url = pageChunkUrl(bookId, narratingPage, i, voice);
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
    if (i >= chunkCount && chunkCount > 0) {
      // The whole page is made: go on making the sound of what comes next.
      if (aheadToken !== token) {
        aheadToken = token;
        void makeAhead(page + 1, token, AHEAD_SECONDS);
      }
      return;
    }
    if (i < 0 || i >= chunkCount) return;
    const existing = chunks[i];
    if (existing?.ready) {
      probeChunk(page, i + 1, token);
      return;
    }
    const url = pageChunkUrl(bookId, page, i, voice);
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
      if (token !== loadToken) return;
      // The listener is waiting for exactly this part: say so, instead of
      // showing "Generating…" for ever. Otherwise leave it un-ready; it is
      // asked for again when it is actually needed.
      if (waitingForChunk === i) {
        waitingForChunk = null;
        currentChunk = i;
        fail("the sound for the next part could not be made");
      }
    };
    probe.addEventListener("loadedmetadata", onMeta);
    probe.addEventListener("error", onErr);
    probe.src = url;
  }

  /**
   * Keep making sound past the page being read, so a page turn does not wait
   * for the voice: once the current page is fully made, the pieces of the next
   * page(s) are asked for, one after the other, until about AHEAD_SECONDS of
   * sound lies ahead. The server keeps every piece it makes, so when the
   * listener gets there it plays at once. Stops as soon as the listener jumps
   * elsewhere (the token changes) — the new place starts its own.
   */
  let aheadToken = -1;
  async function makeAhead(page: number, token: number, budget: number): Promise<void> {
    const id = bookId;
    while (id !== null && id === bookId && token === loadToken && page < pageCount && budget > 0) {
      let count = 0;
      try {
        count = (await getNarrationPlan(id, page, voice)).chunk_count;
      } catch (err: unknown) {
        if (!String(err).includes("422")) return; // not "a page with no text": stop quietly
      }
      for (let i = 0; i < count && budget > 0; i++) {
        if (token !== loadToken || id !== bookId) return;
        try {
          const res = await fetch(pageChunkUrl(id, page, i, voice));
          if (!res.ok) return;
          const bytes = (await res.arrayBuffer()).byteLength;
          // WAV here is 24 kHz, 16-bit, one channel: 48 000 bytes a second.
          // Other formats are compressed; count a typical piece.
          const isWav = (res.headers.get("Content-Type") ?? "").includes("wav");
          budget -= isWav ? bytes / 48000 : 10;
        } catch {
          return;
        }
      }
      page++;
    }
  }

  function showPage(page: number): void {
    narratingPage = page;
    view?.markNarrating(page + 1);
    if (followCb.checked) view?.goToPage(page + 1);
  }

  function loadPage(page: number, auto: boolean, startAt?: { chunk: number; offset: number }): void {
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

    const id = bookId;
    getNarrationPlan(id, page, voice)
      .then((plan) => {
        if (token !== loadToken) return;
        chunkCount = plan.chunk_count;
        if (chunkCount <= 0) {
          advancePastEmptyPage(page);
          return;
        }
        // Parts the server has already made come with their length, so a made
        // page shows its full length from the first second.
        (plan.durations ?? []).forEach((d, i) => {
          if (typeof d === "number" && d > 0 && i < chunkCount) {
            chunks[i] = { url: pageChunkUrl(id, page, i, voice), duration: d, ready: true };
          }
        });
        recomputeDuration();
        if (startAt && startAt.chunk < chunkCount) {
          // Pick up inside the page: the earlier parts are probed too, so the
          // time bar knows how long they are.
          pendingSeekOffset = startAt.offset;
          playChunk(startAt.chunk, auto);
          probeChunk(page, 0, token);
        } else {
          playChunk(0, auto);
          probeChunk(page, 1, token);
        }
      })
      .catch((err: unknown) => {
        if (token !== loadToken) return;
        if (String(err).includes("422")) {
          advancePastEmptyPage(page);
          return;
        }
        fail(`the server did not answer for this page (${err instanceof Error ? err.message : String(err)})`);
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
    setStatusText("Finished narrating.");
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

  let lastSessionSave = 0;
  audio.addEventListener("timeupdate", () => {
    if (scrubbing) return; // don't fight a drag
    setElapsed(cumulativeBefore(currentChunk) + audio.currentTime);
    const now = Date.now();
    if (now - lastSessionSave > 2000) {
      lastSessionSave = now;
      saveSession();
    }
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
    const e = audio.error;
    fail(`the sound for this part could not be loaded${e ? ` (${e.message || `media error ${e.code}`})` : ""}`);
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
    setStatusText(message);
  }

  prevBtn.addEventListener("click", () => {
    if (status === "idle") return;
    loadPage(Math.max(0, narratingPage - 1), true);
  });
  nextBtn.addEventListener("click", () => {
    if (status === "idle") return;
    loadPage(Math.min(pageCount - 1, narratingPage + 1), true);
  });

  // ---- Voice toggle: shown only when this Mac has more than one voice ----
  const VOICE_KEY = "narration-voice";
  let defaultVoiceId = "";
  getNarrationVoices()
    .then((voices) => {
      if (voices.length < 2) return; // one voice: no toggle, the bar is as it was
      defaultVoiceId = voices[0]!.id;
      for (const v of voices) voiceSel.add(new Option(v.name, v.id));
      let saved: string | null = null;
      try { saved = localStorage.getItem(VOICE_KEY); } catch { /* storage blocked */ }
      if (saved && voices.some((v) => v.id === saved)) voiceSel.value = saved;
      voice = voiceSel.value === defaultVoiceId ? undefined : voiceSel.value;
      hasVoiceChoice = true;
      updateControls();
    })
    .catch(() => { /* backend without voices: default voice only */ });

  voiceSel.addEventListener("change", () => {
    voice = voiceSel.value === defaultVoiceId ? undefined : voiceSel.value;
    try { localStorage.setItem(VOICE_KEY, voiceSel.value); } catch { /* storage blocked */ }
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
  // Popover wiring — Record only (Listen popover removed; controls are inline)
  // ------------------------------------------------------------------

  const recordTrigger = bar.querySelector<HTMLButtonElement>("#narrate-record-trigger")!;
  const recordPopover = bar.querySelector<HTMLElement>("#narrate-record-popover")!;

  function openRecordPopover(): void {
    recordPopover.hidden = false;
    recordTrigger.setAttribute("aria-expanded", "true");
  }

  function closeRecordPopover(): void {
    recordPopover.hidden = true;
    recordTrigger.setAttribute("aria-expanded", "false");
  }

  recordTrigger.addEventListener("click", (e) => {
    e.stopPropagation();
    if (recordPopover.hidden) {
      openRecordPopover();
    } else {
      closeRecordPopover();
    }
  });

  // Close on outside click
  document.addEventListener("click", (e) => {
    const target = e.target as Node;
    if (!bar.contains(target)) closeRecordPopover();
  });

  // Close on Escape
  document.addEventListener("keydown", (e: KeyboardEvent) => {
    if (e.key === "Escape") closeRecordPopover();
  });

  // ------------------------------------------------------------------
  // Controller
  // ------------------------------------------------------------------

  return {
    setBook(id: number, count: number): void {
      // Read what this tab was listening to BEFORE stopping wipes it.
      const saved = readSession();
      pendingResume = saved && saved.bookId === id && saved.page < count ? saved : null;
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
    resumeSaved(): boolean {
      const saved = pendingResume;
      pendingResume = null;
      if (!saved || bookId !== saved.bookId) return false;
      followCb.checked = saved.follow;
      if (SPEED_OPTIONS.includes(saved.rate)) {
        rateSel.value = String(saved.rate);
        playbackRate = saved.rate;
      }
      loadPage(saved.page, saved.playing, { chunk: saved.chunk, offset: saved.offset });
      return true;
    },
    reset(): void {
      pendingResume = null;
      clearRecordPoll();
      recordJobId = null;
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
      updateRecordControls(recordJobId !== null);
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

      <!-- 1. LEFT: page-navigation buttons moved in from the old <nav> at runtime -->
      <span class="narrate-nav-slot"></span>

      <!-- 2. Play/Pause — always visible, immediately after nav -->
      <button id="narrate-play" class="narrate-btn narrate-btn--primary" aria-label="Play narration" data-tip="Play / Pause">▶ Play</button>
      <select id="narrate-voice" class="narrate-select" aria-label="Narration voice" data-tip="Voice" hidden></select>

      <!-- 3. Inline listen controls — hidden when idle, shown as inline-flex when active -->
      <span id="narrate-when-playing" hidden>
        <button id="narrate-prev" class="narrate-btn narrate-icon-btn" aria-label="Narrate previous page" data-tip="Previous page">⏮</button>
        <button id="narrate-stop" class="narrate-btn narrate-icon-btn" aria-label="Stop narration" data-tip="Stop">⏹</button>
        <button id="narrate-next" class="narrate-btn narrate-icon-btn" aria-label="Narrate next page" data-tip="Next page">⏭</button>
        <span id="narrate-elapsed" class="narrate-time">0:00</span>
        <input id="narrate-seek" class="narrate-seek" type="range" min="0" max="100" step="0.5" value="0" aria-label="Seek narration" />
        <span id="narrate-duration" class="narrate-time">0:00</span>
        <button class="narrate-btn narrate-seek-rel" data-delta="-20" aria-label="Seek back 20 seconds" data-tip="Back 20s">−20s</button>
        <button class="narrate-btn narrate-seek-rel" data-delta="-10" aria-label="Seek back 10 seconds" data-tip="Back 10s">−10s</button>
        <button class="narrate-btn narrate-seek-rel" data-delta="-5" aria-label="Seek back 5 seconds" data-tip="Back 5s">−5s</button>
        <button class="narrate-btn narrate-seek-rel" data-delta="5" aria-label="Seek forward 5 seconds" data-tip="Forward 5s">+5s</button>
        <button class="narrate-btn narrate-seek-rel" data-delta="10" aria-label="Seek forward 10 seconds" data-tip="Forward 10s">+10s</button>
        <button class="narrate-btn narrate-seek-rel" data-delta="20" aria-label="Seek forward 20 seconds" data-tip="Forward 20s">+20s</button>
        <label class="narrate-field narrate-field--compact">
          Speed
          <select id="narrate-rate" class="narrate-select" aria-label="Playback speed">${speedOptions}</select>
        </label>
        <label class="narrate-field narrate-field--compact">
          <input id="narrate-follow" type="checkbox" checked />
          Follow
        </label>
      </span>

      <!-- 4. Status — inline, truncating -->
      <span id="narrate-status" class="narrate-status" aria-live="polite"></span>

      <!-- 5. Record — far right via margin-left:auto on the wrapper -->
      <span class="narrate-popover-wrap narrate-record-wrap" id="narrate-record-wrap">
        <button
          class="narrate-btn narrate-btn--record"
          id="narrate-record-trigger"
          aria-haspopup="true"
          aria-expanded="false"
          aria-label="Record narration"
          data-tip="Record narration to file"
        >Record</button>
        <div class="narrate-popover narrate-record-popover" id="narrate-record-popover" hidden>
          <select id="narrate-record-scope" class="narrate-select narrate-record-scope" aria-label="Record scope" disabled>
            <option value="range">Range</option>
            <option value="rest-of-chapter">Rest of chapter</option>
            <option value="entire-chapter">Entire chapter</option>
          </select>
          <input id="narrate-record-from" class="narrate-page-input" type="number" min="1" value="1" aria-label="Record from page" />
          <span class="narrate-record-sep">–</span>
          <input id="narrate-record-to" class="narrate-page-input" type="number" min="1" value="1" aria-label="Record to page" />
          <button id="narrate-record-btn" class="narrate-record-submit" aria-label="Start recording" data-tip="Start recording" disabled>
            <span class="narrate-record-dot__disc" aria-hidden="true"></span>
          </button>
          <button id="narrate-record-stop-btn" class="narrate-btn narrate-btn--record-stop" aria-label="Stop recording and keep partial" data-tip="Stop and keep partial" disabled hidden>
            Stop
          </button>
        </div>
      </span>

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
    /* ---- Bar shell ---- */
    #narration-bar {
      flex-shrink: 0;
      width: 100%;
      padding: 0 1rem;
      background: var(--surface);
      border-top: 1px solid var(--border);
      display: flex;
      flex-direction: column;
    }

    /* ---- One row while there is room; when the reader column is narrow (a
       side panel is open) the controls wrap onto more lines instead of
       spilling over the panel beside it. ---- */
    .narrate-row--single {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 0.35rem;
      min-height: 2.5rem;
      min-width: 0;
      padding: 0.3rem 0;
    }

    /* ---- Left nav slot ---- */
    .narrate-nav-slot {
      display: flex;
      align-items: center;
      gap: 0.35rem;
      flex-wrap: nowrap;
      flex-shrink: 0;
    }
    .narrate-nav-slot button {
      padding: 0.28rem 0.55rem;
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
      flex-shrink: 0;
    }
    /* Go-to page input inside nav slot */
    .narrate-nav-slot input[type="number"] {
      width: 48px;
      padding: 0.2rem 0.28rem;
      background: var(--surface2);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 4px;
      font-size: 0.82rem;
      text-align: center;
      flex-shrink: 0;
    }

    /* ---- Standard buttons ---- */
    .narrate-btn {
      padding: 0.28rem 0.55rem;
      background: var(--surface2);
      color: var(--text);
      border: none;
      border-radius: 4px;
      cursor: pointer;
      font-size: 0.82rem;
      flex-shrink: 0;
      line-height: 1;
      white-space: nowrap;
    }
    .narrate-btn:hover:not(:disabled) { background: var(--border); }
    /* Play button: nudged right from the nav cluster with a margin + subtle
       left border acting as a visual section divider. */
    #narrate-play {
      margin-left: 0.75rem;
      padding-left: 0.75rem;
      border-left: 1px solid var(--border);
    }
    .narrate-btn--primary {
      background: var(--accent2);
      color: var(--accent2-text, #ffffff);
      font-weight: 600;
      letter-spacing: 0.01em;
    }
    .narrate-btn--primary:hover:not(:disabled) {
      background: var(--accent2-hover);
      color: var(--accent2-text, #ffffff);
    }
    /* Record trigger: tasteful red text button */
    .narrate-btn--record {
      background: #d9453f;
      color: #ffffff;
      font-weight: 600;
      letter-spacing: 0.01em;
    }
    .narrate-btn--record:hover:not(:disabled) {
      background: #c23c37;
      color: #ffffff;
    }
    .narrate-btn:disabled { opacity: 0.45; cursor: not-allowed; }

    /* Square icon button (no text label) */
    .narrate-icon-btn {
      width: 1.9rem;
      height: 1.9rem;
      padding: 0;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font-size: 0.95rem;
    }

    /* ---- Inline when-playing cluster ---- */
    #narrate-when-playing {
      display: inline-flex;
      align-items: center;
      gap: 0.3rem;
      flex-shrink: 1;
      min-width: 0;
      flex-wrap: wrap;
    }

    /* Seek slider: the ONE element that grows */
    #narrate-seek {
      flex: 1 1 5rem;
      min-width: 4rem;
      max-width: 14rem;
      accent-color: var(--accent2-hover);
      flex-shrink: 0;
    }

    /* Seek preset buttons: compact */
    #narrate-when-playing .narrate-seek-rel {
      padding: 0.2rem 0.28rem;
      font-size: 0.72rem;
      min-width: 1.9rem;
    }

    /* Speed / Follow inline labels */
    .narrate-field--compact {
      display: inline-flex;
      align-items: center;
      gap: 0.25rem;
      font-size: 0.78rem;
      color: var(--text);
      opacity: 0.85;
      flex-shrink: 0;
      white-space: nowrap;
    }

    /* ---- Status span: wraps to full text, never truncates ---- */
    .narrate-status {
      font-size: 0.78rem;
      color: var(--accent);
      flex-shrink: 1;
      min-width: 0;
      white-space: normal;
      word-break: break-word;
    }

    /* ---- Success state: green text ---- */
    .narrate-status--success {
      color: #22a94a;
      font-weight: 600;
    }

    /* ---- Time displays ---- */
    .narrate-time {
      font-size: 0.75rem;
      color: var(--accent2-hover);
      font-variant-numeric: tabular-nums;
      min-width: 2.2rem;
      text-align: center;
      flex-shrink: 0;
      white-space: nowrap;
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
    .narrate-select {
      padding: 0.16rem 0.24rem;
      background: var(--surface2);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 4px;
      font-size: 0.78rem;
    }
    .narrate-record-scope { min-width: 6rem; }

    /* ---- Record popover wrapper (position anchor) ---- */
    .narrate-record-wrap {
      position: relative;
      flex-shrink: 0;
      margin-left: auto;
    }

    /* ---- Record popover: ONE horizontal line, no scrollbars ---- */
    .narrate-record-popover {
      position: absolute;
      top: calc(100% + 8px);
      right: 0;
      z-index: 9999;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 8px;
      box-shadow: 0 10px 28px rgba(0,0,0,0.45);
      padding: 0.55rem 0.75rem;
      display: flex;
      flex-direction: row;
      flex-wrap: nowrap;
      align-items: center;
      gap: 0.45rem;
      width: max-content;
      white-space: nowrap;
    }

    /* ---- Page range inputs ---- */
    .narrate-page-input {
      width: 3.2rem;
      padding: 0.16rem 0.24rem;
      background: var(--surface2);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 4px;
      font-size: 0.8rem;
      text-align: center;
      flex-shrink: 0;
    }
    .narrate-page-input:disabled { opacity: 0.45; }
    .narrate-record-sep {
      font-size: 0.8rem;
      color: var(--text);
      opacity: 0.7;
      flex-shrink: 0;
    }

    /* ---- Round red record SUBMIT button (inside popover only) ---- */
    .narrate-record-submit {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 2rem;
      height: 2rem;
      border-radius: 50%;
      border: 2px solid rgba(255,255,255,0.18);
      background: var(--surface2);
      cursor: pointer;
      flex-shrink: 0;
      padding: 0;
      transition: border-color 0.15s, box-shadow 0.15s;
    }
    .narrate-record-submit:hover:not(:disabled) {
      border-color: rgba(255,255,255,0.38);
      box-shadow: 0 0 0 2px rgba(224,53,43,0.3);
    }
    .narrate-record-submit:disabled {
      opacity: 0.45;
      cursor: not-allowed;
    }
    /* The solid red disc inside — the ONE red dot in the app */
    .narrate-record-dot__disc {
      display: block;
      width: 0.8rem;
      height: 0.8rem;
      border-radius: 50%;
      background: #e0352b;
      transition: transform 0.15s;
    }
    /* While recording: disc pulses */
    .narrate-record-submit.recording .narrate-record-dot__disc {
      border-radius: 3px;
      animation: narrate-rec-pulse 0.9s ease-in-out infinite alternate;
    }
    .narrate-record-submit.recording {
      border-color: #e0352b;
      box-shadow: 0 0 0 3px rgba(224,53,43,0.35);
    }
    @keyframes narrate-rec-pulse {
      from { opacity: 1;   transform: scale(1);    background: #e0352b; }
      to   { opacity: 0.55; transform: scale(0.82); background: #ff5c54; }
    }

    /* ---- Stop recording button (inside popover, only shown while job running) ---- */
    .narrate-btn--record-stop {
      background: #555;
      color: #fff;
      font-weight: 600;
      font-size: 0.78rem;
      padding: 0.2rem 0.55rem;
      border-radius: 4px;
      flex-shrink: 0;
    }
    .narrate-btn--record-stop:hover:not(:disabled) {
      background: #444;
    }
    .narrate-btn--record-stop:disabled {
      opacity: 0.45;
      cursor: not-allowed;
    }
  `;
  document.head.appendChild(style);
}
