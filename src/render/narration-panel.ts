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
  // When seeking to a chunk that isn't probed yet, store the target chunk index
  // so probeChunk can trigger the seek when it becomes ready.
  let pendingSeekChunk: number | null = null;
  // Incremented on every page load / stop; stale async probe callbacks bail.
  let loadToken = 0;
  // Incremented every time a cross-chunk seek authoritatively takes over
  // playback (i.e., seekTo switches away from the current chunk — either to a
  // ready chunk or by parking for an unready one).  The 'ended' handler checks
  // this against currentChunkSeekToken: if they differ, the ended event is
  // stale (the seek already owns the next chunk) and must not call
  // playChunk(next), which would replay the skipped chunk from offset 0.
  let seekToken = 0;
  // The value of seekToken at the moment the current chunk began playing
  // (set inside playChunk).  Stays stable while the chunk plays normally;
  // changes only when seekTo bumps seekToken and calls playChunk for the new
  // target chunk.  The 'ended' handler compares these two values.
  let currentChunkSeekToken = 0;
  // Scrubbing: while the user drags the seek bar, timeupdate must not yank the
  // thumb back; the real seek is committed on pointer release.
  let scrubbing = false;
  let scrubValue = 0;
  // Seeking ahead to a not-yet-ready chunk: suppress timeupdate from the old
  // chunk overwriting the committed position while we wait for the probe.
  let seekingAhead = false;
  // True between audio.currentTime assignment and the 'seeked' event: suppress
  // timeupdate from firing before the browser applies the seek.
  let seekingInChunk = false;
  // Authoritative intended global position (page-level seconds).
  // Updated synchronously by seekTo() and by timeupdate (when not seeking).
  // relativeSeek() reads this — NOT seek.value / audio.currentTime — so that
  // rapid consecutive presses accumulate correctly even across chunk boundaries
  // while an async chunk-switch is in flight.
  let committedPos = 0;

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
    recordBtn.textContent = "⏳ Recording…";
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
      recordBtn.textContent = "⏺ Record";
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
    committedPos = t;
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
    // Snapshot the current seekToken so the 'ended' handler can detect whether
    // a cross-chunk seek displaced this chunk before it finished playing.
    currentChunkSeekToken = seekToken;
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
      } else if (pendingSeekChunk === i) {
        // A seek was requested for this chunk while it was still loading.
        pendingSeekChunk = null;
        seekingAhead = false;
        const offset = pendingSeekOffset ?? 0;
        pendingSeekOffset = null;
        const wantPlay = status === "playing" || status === "generating";
        playChunk(i, wantPlay);
        // pendingSeekOffset is read in canplay; re-set it so canplay applies it.
        pendingSeekOffset = offset;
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
    pendingSeekChunk = null;
    seekingAhead = false;
    seekingInChunk = false;
    autoPlay = auto;
    // Reset seek-ownership tokens for the new page so no stale 'ended' from
    // the previous page can advance past the first chunk.
    seekToken = 0;
    currentChunkSeekToken = 0;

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
      seekingInChunk = true; // suppress timeupdate until seeked fires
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
    if (scrubbing) return;       // don't fight a drag
    if (seekingAhead) return;    // don't revert committed seek while probe is in flight
    if (seekingInChunk) return;  // don't revert before browser applies currentTime seek
    setElapsed(cumulativeBefore(currentChunk) + audio.currentTime);
  });

  // Clear seekingInChunk once the browser has applied the currentTime change.
  audio.addEventListener("seeked", () => {
    seekingInChunk = false;
  });

  audio.addEventListener("ended", () => {
    if (!srcIsCurrent()) return;
    // Guard against stale 'ended' from the old chunk after a cross-chunk seek.
    // seekTo() bumps seekToken whenever it takes ownership of playback by
    // switching away from the current chunk.  The value captured here at
    // handler-dispatch time will differ from the module-level seekToken if
    // that happened — so we bail and let the seek drive the next chunk itself.
    if (currentChunkSeekToken !== seekToken) return;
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
    // Walk chunks to find which one contains `target`.
    // Stop as soon as the chunk boundary exceeds target (target is inside this
    // chunk) OR the chunk's duration is unknown (0 / not yet probed) — in that
    // case we cannot safely skip past it, so we park the seek here and let
    // probeChunk complete the job.  Also stop at the last chunk.
    let acc = 0;
    let c = 0;
    for (c = 0; c < chunkCount; c++) {
      const d = chunks[c]?.duration || 0;
      if (d === 0) break; // unknown duration — can't advance past here
      if (acc + d > target || c === chunkCount - 1) break;
      acc += d;
    }
    const offset = Math.max(0, target - acc);
    // Resume if we were playing OR parked "generating" at a cache boundary —
    // otherwise scrubbing out of the parked state leaves the bar frozen.
    const wantPlay = status === "playing" || status === "generating";
    if (c === currentChunk) {
      // Clear any pending ahead-seek since we've committed to the current chunk.
      seekingAhead = false;
      pendingSeekChunk = null;
      // If the audio element has loaded (has metadata), seek directly.
      // If it's still loading (readyState < HAVE_METADATA), stash the offset
      // as a pendingSeekOffset so the canplay handler applies it on load.
      if (audio.readyState >= HTMLMediaElement.HAVE_METADATA) {
        seekingInChunk = true; // suppress timeupdate until 'seeked' fires
        audio.currentTime = offset;
        pendingSeekOffset = null;
      } else {
        pendingSeekOffset = offset;
      }
      if (wantPlay && audio.paused) audio.play().then(() => setStatus("playing")).catch(() => {});
    } else if (chunks[c]?.ready) {
      // AUTHORITATIVELY take over playback: stop the old chunk so it cannot
      // independently reach its end and fire 'ended', which would call
      // playChunk(currentChunk+1) from offset 0 — the "repeat from chunk start"
      // bug.  Bumping seekToken invalidates any already-dispatched 'ended'
      // events from the old chunk that are still in the event queue.
      audio.pause();
      seekToken++;
      pendingSeekOffset = offset;
      playChunk(c, wantPlay);
    } else {
      // Chunk not synthesized yet — park the seek.  The old chunk must be
      // stopped immediately: if it plays to its end, the 'ended' handler would
      // advance to currentChunk+1 independently, ignoring pendingSeekChunk.
      // Bumping seekToken additionally invalidates any 'ended' already in-flight.
      audio.pause();
      seekToken++;
      pendingSeekChunk = c;
      pendingSeekOffset = offset;
      seekingAhead = true;
      // Keep status as-is (playing/paused) — probeChunk resolution will resume.
    }
    setElapsed(target);
  }

  // Relative seek: move currentTime by delta seconds, clamped to [0, loaded].
  //
  // Source of truth for current position: `committedPos` — the last value written
  // by setElapsed(), updated synchronously on every seekTo() call and on every
  // timeupdate (when not seeking).
  //
  // Why NOT `seek.value` / `audio.currentTime`:
  //   - After a cross-chunk seek, `playChunk` calls `audio.load()` which resets
  //     `currentTime` to 0 before `canplay` fires; reading it on the second press
  //     would see 0 and both presses would produce the same target.
  //   - `seek.value` is a string that may transiently lag or be overwritten.
  //   - `committedPos` is set atomically inside `setElapsed` for every seekTo
  //     call AND for every timeupdate tick, so two rapid presses always accumulate
  //     correctly: press-1 writes committedPos=38, press-2 reads 38→48.
  //
  // Upper-clamp strategy:
  //   Apply the upper clamp (to `totalLoaded`) ONLY when we know totalLoaded
  //   already covers the committed position — i.e., all chunks up to and including
  //   the one that contains committedPos are probed.  If we are mid-seek into an
  //   unprobed region (seekingAhead=true) or committedPos > totalLoaded, skip the
  //   upper clamp so the target can accumulate freely; seekTo will park it as a
  //   pendingSeekChunk and apply it once the probe completes.
  function relativeSeek(delta: number): void {
    if (status === "idle") return;
    // Authoritative current position — accumulates across rapid presses.
    const currentPos = scrubbing ? scrubValue : committedPos;
    let totalLoaded = 0;
    let allProbed = true;
    for (let i = 0; i < chunkCount; i++) {
      const c = chunks[i];
      if (!c?.ready) { allProbed = false; break; }
      totalLoaded += c.duration;
    }
    const rawTarget = currentPos + delta;
    // Only apply the upper clamp when ALL chunk durations are known — meaning
    // totalLoaded is the true maximum.  If any chunk is still unprobed, we
    // cannot know the real total, so we skip the upper clamp entirely.  seekTo
    // will park the seek as pendingSeekChunk and apply it once probeChunk fires.
    // This prevents the second rapid press from snapping back to the last known
    // chunk boundary when the first press crossed into an unprobed region.
    const newTarget = (allProbed && totalLoaded > 0)
      ? Math.max(0, Math.min(totalLoaded, rawTarget))
      : Math.max(0, rawTarget);
    seekTo(newTarget);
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
    <div class="narrate-inner">
      <span class="narrate-title">🔊 Listen</span>
      <button id="narrate-prev" class="narrate-btn" aria-label="Narrate previous page">⏮</button>
      <button id="narrate-play" class="narrate-btn narrate-btn--primary" aria-label="Play narration">▶ Play</button>
      <button id="narrate-next" class="narrate-btn" aria-label="Narrate next page">⏭</button>
      <button id="narrate-stop" class="narrate-btn" aria-label="Stop narration">⏹ Stop</button>
      <span id="narrate-elapsed" class="narrate-time">0:00</span>
      <input id="narrate-seek" class="narrate-seek" type="range" min="0" max="100" step="0.5" value="0" aria-label="Seek narration" />
      <span id="narrate-duration" class="narrate-time">0:00</span>
      <span class="narrate-seek-btns">
        <button class="narrate-btn narrate-seek-rel" data-delta="-20" aria-label="Seek back 20 seconds">−20s</button>
        <button class="narrate-btn narrate-seek-rel" data-delta="-10" aria-label="Seek back 10 seconds">−10s</button>
        <button class="narrate-btn narrate-seek-rel" data-delta="-5" aria-label="Seek back 5 seconds">−5s</button>
        <button class="narrate-btn narrate-seek-rel" data-delta="5" aria-label="Seek forward 5 seconds">+5s</button>
        <button class="narrate-btn narrate-seek-rel" data-delta="10" aria-label="Seek forward 10 seconds">+10s</button>
        <button class="narrate-btn narrate-seek-rel" data-delta="20" aria-label="Seek forward 20 seconds">+20s</button>
      </span>
      <label class="narrate-field">Speed
        <select id="narrate-rate" class="narrate-select" aria-label="Playback speed">${speedOptions}</select>
      </label>
      <label class="narrate-field"><input id="narrate-follow" type="checkbox" checked /> Follow</label>
      <span class="narrate-record-group">
        <select id="narrate-record-scope" class="narrate-select narrate-record-scope" aria-label="Record scope" title="Recording scope" disabled>
          <option value="range">Range</option>
          <option value="rest-of-chapter">Rest of chapter</option>
          <option value="entire-chapter">Entire chapter</option>
        </select>
        <input id="narrate-record-from" class="narrate-page-input" type="number" min="1" value="1" aria-label="Record from page" title="Record from page" />
        <span class="narrate-record-sep">–</span>
        <input id="narrate-record-to" class="narrate-page-input" type="number" min="1" value="1" aria-label="Record to page" title="Record to page" />
        <button id="narrate-record-btn" class="narrate-btn" aria-label="Record narration to file" disabled>⏺ Record</button>
      </span>
      <span id="narrate-status" class="narrate-status" aria-live="polite"></span>
      <audio id="narrate-audio" aria-hidden="true"></audio>
    </div>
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
    #narration-bar {
      flex-shrink: 0;
      width: 100%;
      padding: 0.5rem 1.5rem;
      background: var(--surface);
      border-top: 1px solid var(--border);
    }
    .narrate-inner {
      display: flex;
      align-items: center;
      gap: 0.6rem;
      flex-wrap: wrap;
    }
    .narrate-title {
      font-size: 0.85rem;
      font-weight: 600;
      color: var(--accent2-hover);
    }
    .narrate-btn {
      padding: 0.35rem 0.7rem;
      background: var(--surface2);
      color: var(--text);
      border: none;
      border-radius: 4px;
      cursor: pointer;
      font-size: 0.85rem;
    }
    .narrate-btn:hover:not(:disabled) { background: var(--border); }
    .narrate-btn--primary { background: var(--accent2); color: var(--accent2-text, #111111); }
    .narrate-btn--primary:hover:not(:disabled) { background: var(--accent2-hover); color: var(--accent2-text, #111111); }
    .narrate-btn:disabled { opacity: 0.45; cursor: not-allowed; }
    .narrate-field {
      display: flex;
      align-items: center;
      gap: 0.3rem;
      font-size: 0.82rem;
      color: var(--text);
      opacity: 0.8;
    }
    .narrate-time {
      font-size: 0.78rem;
      color: var(--accent2-hover);
      font-variant-numeric: tabular-nums;
      min-width: 2.6rem;
      text-align: center;
    }
    .narrate-seek { flex: 1; min-width: 6rem; accent-color: var(--accent2-hover); }
    .narrate-select {
      padding: 0.2rem 0.3rem;
      background: var(--surface2);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 4px;
      font-size: 0.82rem;
    }
    .narrate-status {
      font-size: 0.8rem;
      color: var(--accent);
      margin-left: auto;
      min-width: 9rem;
      text-align: right;
    }
    .narrate-seek-btns {
      display: flex;
      gap: 0.2rem;
    }
    .narrate-seek-btns .narrate-btn {
      padding: 0.3rem 0.45rem;
      font-size: 0.75rem;
      min-width: 2.4rem;
    }
    .narrate-record-group {
      display: flex;
      align-items: center;
      gap: 0.25rem;
      margin-left: 0.3rem;
    }
    .narrate-page-input {
      width: 3.8rem;
      padding: 0.2rem 0.3rem;
      background: var(--surface2);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 4px;
      font-size: 0.82rem;
      text-align: center;
    }
    .narrate-page-input:disabled { opacity: 0.45; }
    .narrate-record-sep { font-size: 0.82rem; color: var(--text); opacity: 0.7; }
    .narrate-record-scope { min-width: 6.5rem; }
  `;
  document.head.appendChild(style);
}
