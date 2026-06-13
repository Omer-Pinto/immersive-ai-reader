/**
 * Tests for Issue #26: cross-chunk seek must STOP the old chunk so its stale
 * 'ended' event cannot advance playback to currentChunk+1 from offset 0.
 *
 * ROOT CAUSE: before the fix, seekTo() targeting a different chunk would switch
 * `currentChunk` and call `playChunk(c)` (or park as `pendingSeekChunk`) WITHOUT
 * pausing the old audio element.  The old chunk kept playing.  When it reached its
 * end, the 'ended' handler called `playChunk(currentChunk+1, true)` — which played
 * that chunk from offset 0 ("repeat from chunk start").  For a far seek into an
 * unready chunk the parked-seek resolver + the independent 'ended' advance left
 * playback stranded → "stops ~12s later".
 *
 * FIX: seekTo() now:
 *   1. Calls `audio.pause()` for every cross-chunk seek (prevents new 'ended').
 *   2. Bumps `seekToken` to invalidate any 'ended' that was already dispatched.
 *   3. `playChunk(i)` records `currentChunkSeekToken = seekToken` at call time.
 *   4. The 'ended' handler bails if `currentChunkSeekToken !== seekToken`.
 *
 * These tests model the engine state machine (including seekToken accounting)
 * deterministically without a DOM.  They assert:
 *   - After a cross-chunk seek, a stale 'ended' from the OLD chunk does NOT
 *     call playChunk(next) — no chunk-replay from offset 0.
 *   - Playback proceeds from the seek target: after canplay the global position
 *     (cumulativeBefore(currentChunk) + audioCurrentTime) equals the seek target,
 *     and subsequent timeupdate ticks advance monotonically forward from there.
 *   - For parked seeks (target chunk not yet ready): probeChunk resolution drives
 *     playback from the offset; a stale 'ended' from the old chunk still doesn't
 *     advance independently.
 */
import { describe, it, expect, beforeEach } from "vitest";

// ---------------------------------------------------------------------------
// Engine model — mirrors narration-panel.ts INCLUDING the Issue-26 fix
// ---------------------------------------------------------------------------

interface ChunkState {
  duration: number;
  ready: boolean;
}

class NarrationEngine {
  // Chunk playlist
  chunkCount = 0;
  chunks: ChunkState[] = [];
  currentChunk = 0;

  // Audio element model
  audioCurrentTime = 0;
  audioReadyState = 0;   // 0=HAVE_NOTHING, 1=HAVE_METADATA+
  audioPaused = true;

  // Seek state
  pendingSeekOffset: number | null = null;
  pendingSeekChunk: number | null = null;
  seekingAhead = false;
  seekingInChunk = false;

  // Position tracking
  committedPos = 0;

  // Seek-ownership tokens (Issue #26 fix)
  seekToken = 0;
  currentChunkSeekToken = 0;

  status: "idle" | "playing" | "paused" | "generating" = "idle";

  // Observable side-effects for assertions
  playChunkCalls: Array<{ chunk: number; autoPlay: boolean }> = [];
  audioPauseCalls = 0;

  // ---- helpers ----

  setElapsed(t: number): void {
    this.committedPos = t;
  }

  cumulativeBefore(i: number): number {
    let s = 0;
    for (let k = 0; k < i && k < this.chunks.length; k++) s += this.chunks[k]?.duration || 0;
    return s;
  }

  globalPos(): number {
    return this.cumulativeBefore(this.currentChunk) + this.audioCurrentTime;
  }

  // ---- playChunk — mirrors narration-panel.ts (with seekToken snapshot) ----
  playChunk(i: number, autoPlay: boolean): void {
    this.playChunkCalls.push({ chunk: i, autoPlay });
    this.currentChunk = i;
    // Record seekToken at the moment this chunk starts playing.
    // The 'ended' handler checks this to detect displacement by a later seek.
    this.currentChunkSeekToken = this.seekToken;
    this.audioCurrentTime = 0;
    this.audioReadyState = 0;
    this.audioPaused = true;
    // canplay fires asynchronously — call triggerCanPlay() explicitly in tests
  }

  // ---- audio.pause() model ----
  audioPause(): void {
    this.audioPaused = true;
    this.audioPauseCalls++;
    // Pausing prevents 'ended' from firing naturally; existing dispatched
    // 'ended' events are still modelled via fireEndedForChunk().
  }

  // ---- canplay handler ----
  triggerCanPlay(chunkDuration: number): void {
    this.chunks[this.currentChunk] = { duration: chunkDuration, ready: true };
    if (this.pendingSeekOffset != null) {
      this.seekingInChunk = true;
      this.audioCurrentTime = Math.min(this.pendingSeekOffset, chunkDuration);
      this.pendingSeekOffset = null;
      this.triggerSeeked();
    }
    if (this.status === "playing" || this.status === "generating") {
      this.audioReadyState = 1;
      this.audioPaused = false;
    }
  }

  triggerSeeked(): void {
    this.seekingInChunk = false;
  }

  // ---- timeupdate handler ----
  triggerTimeUpdate(): void {
    if (this.seekingAhead) return;
    if (this.seekingInChunk) return;
    this.setElapsed(this.cumulativeBefore(this.currentChunk) + this.audioCurrentTime);
  }

  // ---- ended handler — mirrors narration-panel.ts with Issue-26 fix ----
  // `fromChunk` is the chunk that "ended" (audio.src at end-time).
  // In the real engine, srcIsCurrent() checks audio.src vs currentChunk.
  // We model it: the ended event is stale if fromChunk !== currentChunk
  // OR if currentChunkSeekToken !== seekToken.
  fireEndedForChunk(fromChunk: number): boolean {
    // srcIsCurrent() equivalent
    if (fromChunk !== this.currentChunk) return false; // stale: chunk displaced

    // Issue-26 fix: seek-ownership guard
    if (this.currentChunkSeekToken !== this.seekToken) return false; // stale: seek took over

    // Natural chunk advance
    const next = this.currentChunk + 1;
    if (next < this.chunkCount) {
      if (this.chunks[next]?.ready) {
        this.playChunk(next, true);
      } else {
        // waitingForChunk path (simplified)
        this.status = "generating";
      }
      return true;
    }
    // End of page
    this.status = "idle";
    return true;
  }

  // ---- probeChunk resolution ----
  triggerProbeComplete(chunkIndex: number, duration: number): void {
    this.chunks[chunkIndex] = { duration, ready: true };
    if (this.pendingSeekChunk === chunkIndex) {
      this.pendingSeekChunk = null;
      this.seekingAhead = false;
      const offset = this.pendingSeekOffset ?? 0;
      this.pendingSeekOffset = null;
      const wantPlay = this.status === "playing" || this.status === "generating";
      this.playChunk(chunkIndex, wantPlay);
      this.pendingSeekOffset = offset; // re-set for canplay
    }
  }

  // ---- seekTo — mirrors narration-panel.ts with Issue-26 fix ----
  seekTo(target: number): void {
    if (this.status === "idle") return;
    let acc = 0;
    let c = 0;
    for (c = 0; c < this.chunkCount; c++) {
      const d = this.chunks[c]?.duration || 0;
      if (d === 0) break;
      if (acc + d > target || c === this.chunkCount - 1) break;
      acc += d;
    }
    const offset = Math.max(0, target - acc);
    const wantPlay = this.status === "playing" || this.status === "generating";

    if (c === this.currentChunk) {
      // Same-chunk seek: no pause, no token bump
      this.seekingAhead = false;
      this.pendingSeekChunk = null;
      if (this.audioReadyState >= 1) {
        this.seekingInChunk = true;
        this.audioCurrentTime = offset;
        this.pendingSeekOffset = null;
        this.triggerSeeked();
      } else {
        this.pendingSeekOffset = offset;
      }
      if (wantPlay && this.audioPaused) this.audioPaused = false;
    } else if (this.chunks[c]?.ready) {
      // Cross-chunk to a READY chunk: stop old, take ownership
      this.audioPause();          // FIX: stop old chunk
      this.seekToken++;           // FIX: invalidate stale 'ended'
      this.pendingSeekOffset = offset;
      this.playChunk(c, wantPlay);
    } else {
      // Cross-chunk to an UNREADY chunk: park and stop old
      this.audioPause();          // FIX: stop old chunk
      this.seekToken++;           // FIX: invalidate stale 'ended'
      this.pendingSeekChunk = c;
      this.pendingSeekOffset = offset;
      this.seekingAhead = true;
    }
    this.setElapsed(target);
  }

  // ---- relativeSeek — mirrors narration-panel.ts ----
  relativeSeek(delta: number): void {
    if (this.status === "idle") return;
    const currentPos = this.committedPos;
    let total = 0;
    let allProbed = true;
    for (let i = 0; i < this.chunkCount; i++) {
      const c = this.chunks[i];
      if (!c?.ready) { allProbed = false; break; }
      total += c.duration;
    }
    const rawTarget = currentPos + delta;
    const newTarget = (allProbed && total > 0)
      ? Math.max(0, Math.min(total, rawTarget))
      : Math.max(0, rawTarget);
    this.seekTo(newTarget);
  }

  // ---- startPlaying helper ----
  startPlaying(chunkCount: number, chunksReady: ChunkState[]): void {
    this.chunkCount = chunkCount;
    this.chunks = chunksReady.map((c) => ({ ...c }));
    this.currentChunk = 0;
    this.currentChunkSeekToken = 0;
    this.seekToken = 0;
    this.audioReadyState = 1;
    this.audioPaused = false;
    this.audioCurrentTime = 0;
    this.committedPos = 0;
    this.status = "playing";
    this.seekingAhead = false;
    this.seekingInChunk = false;
    this.pendingSeekOffset = null;
    this.pendingSeekChunk = null;
    this.playChunkCalls = [];
    this.audioPauseCalls = 0;
  }

  advanceTo(time: number): void {
    this.audioCurrentTime = time - this.cumulativeBefore(this.currentChunk);
    this.triggerTimeUpdate();
  }
}

// ---------------------------------------------------------------------------
// Tests: stale 'ended' after cross-chunk seek to a READY chunk
// ---------------------------------------------------------------------------

describe("Issue #26 fix — stale ended after cross-chunk seek to READY chunk", () => {
  let eng: NarrationEngine;

  beforeEach(() => {
    eng = new NarrationEngine();
    // 3 chunks, all ready: 0=30s, 1=30s, 2=30s. Total=90s.
    eng.startPlaying(3, [
      { duration: 30, ready: true },
      { duration: 30, ready: true },
      { duration: 30, ready: true },
    ]);
  });

  it("+10 from 28s: audio.pause() is called before playChunk(1)", () => {
    eng.advanceTo(28);
    const pausesBefore = eng.audioPauseCalls;
    eng.relativeSeek(10); // target=38, crosses into chunk 1

    expect(eng.audioPauseCalls).toBe(pausesBefore + 1); // FIX: pause was called
    expect(eng.playChunkCalls).toHaveLength(1);
    expect(eng.playChunkCalls[0]).toEqual({ chunk: 1, autoPlay: true });
  });

  it("+10 from 28s: seekToken bumped so stale ended from chunk 0 is rejected", () => {
    eng.advanceTo(28);
    const tokenBefore = eng.seekToken;
    eng.relativeSeek(10);

    expect(eng.seekToken).toBe(tokenBefore + 1); // FIX: token bumped
    // currentChunkSeekToken was set by playChunk(1) to the new seekToken
    expect(eng.currentChunkSeekToken).toBe(eng.seekToken);
  });

  it("+10 from 28s: stale ended from old chunk 0 does NOT advance to chunk 1+1=2", () => {
    eng.advanceTo(28);
    eng.relativeSeek(10); // switches to chunk 1

    // Simulate: the old chunk 0 'ended' event was already in the browser's
    // event queue when the seek happened.  fireEndedForChunk(0) models it
    // dispatching after the seek has already changed currentChunk=1.
    const advancedByStaleEnded = eng.fireEndedForChunk(0); // must be rejected

    // FIX: the stale ended is rejected (fromChunk=0 !== currentChunk=1)
    expect(advancedByStaleEnded).toBe(false);

    // Chunk 2 was NOT activated by the stale ended
    const playChunkCallsForChunk2 = eng.playChunkCalls.filter((c) => c.chunk === 2);
    expect(playChunkCallsForChunk2).toHaveLength(0);
  });

  it("canplay for chunk 1 applies seek offset, global pos moves to seek target", () => {
    eng.advanceTo(28);
    eng.relativeSeek(10); // target=38, offset=8 in chunk 1

    // canplay fires for chunk 1
    eng.triggerCanPlay(30);

    // Global position should be at seek target: cumulativeBefore(1)=30 + 8 = 38
    expect(eng.globalPos()).toBe(38);
    expect(eng.audioCurrentTime).toBe(8);
  });

  it("after seek + canplay, timeupdate moves FORWARD from 38s — no backward jump", () => {
    eng.advanceTo(28);
    eng.relativeSeek(10); // target=38

    eng.triggerCanPlay(30);
    expect(eng.globalPos()).toBe(38);

    // Simulate playback advancing: 1s, 2s, 3s after seek
    for (let delta = 1; delta <= 5; delta++) {
      const prevPos = eng.globalPos();
      eng.audioCurrentTime = 8 + delta; // advancing in chunk 1
      eng.triggerTimeUpdate();
      expect(eng.committedPos).toBeGreaterThan(prevPos); // monotonic forward
      expect(eng.committedPos).toBe(30 + 8 + delta); // 38+delta
    }
  });

  it("ended from NEW chunk 1 (natural playback end) DOES advance to chunk 2", () => {
    eng.advanceTo(28);
    eng.relativeSeek(10); // switches to chunk 1

    eng.triggerCanPlay(30);

    // chunk 1 plays to completion normally
    const advanced = eng.fireEndedForChunk(1);
    expect(advanced).toBe(true); // natural advance allowed

    // chunk 2 was activated
    const playChunkCallsForChunk2 = eng.playChunkCalls.filter((c) => c.chunk === 2);
    expect(playChunkCallsForChunk2).toHaveLength(1);
    expect(playChunkCallsForChunk2[0]).toEqual({ chunk: 2, autoPlay: true });
  });

  it("+20 from 25s (crosses chunk 0→chunk 1): stale ended from chunk 0 rejected, pos at 45", () => {
    eng.advanceTo(25);
    eng.relativeSeek(20); // target=45, chunk 1, offset=15

    expect(eng.committedPos).toBe(45);
    expect(eng.currentChunk).toBe(1);

    // Stale ended from chunk 0 (the chunk we just left)
    const rejected = eng.fireEndedForChunk(0);
    expect(rejected).toBe(false); // fromChunk=0 !== currentChunk=1

    eng.triggerCanPlay(30);
    expect(eng.globalPos()).toBe(45); // position at seek target, not offset 0
  });
});

// ---------------------------------------------------------------------------
// Tests: stale 'ended' after cross-chunk seek to an UNREADY (parked) chunk
// ---------------------------------------------------------------------------

describe("Issue #26 fix — stale ended after cross-chunk seek to UNREADY (parked) chunk", () => {
  let eng: NarrationEngine;

  beforeEach(() => {
    eng = new NarrationEngine();
    // chunk 0 ready (30s), chunk 1 NOT yet ready, chunk 2 NOT yet ready
    eng.startPlaying(3, [
      { duration: 30, ready: true },
      { duration: 0,  ready: false },
      { duration: 0,  ready: false },
    ]);
  });

  it("+10 from 28s into unready chunk 1: audio.pause() called, seekToken bumped", () => {
    eng.advanceTo(28);
    const pausesBefore = eng.audioPauseCalls;
    const tokenBefore = eng.seekToken;

    eng.relativeSeek(10); // target=38, chunk 1 not ready → park

    expect(eng.audioPauseCalls).toBe(pausesBefore + 1); // FIX: pause called
    expect(eng.seekToken).toBe(tokenBefore + 1);        // FIX: token bumped
    expect(eng.seekingAhead).toBe(true);
    expect(eng.pendingSeekChunk).toBe(1);
    expect(eng.pendingSeekOffset).toBe(8); // 38-30
    expect(eng.committedPos).toBe(38);
  });

  it("parked seek: stale ended from old chunk 0 does NOT advance to chunk 1 naturally", () => {
    eng.advanceTo(28);
    eng.relativeSeek(10); // park at chunk 1

    // currentChunk is still 0 (we didn't call playChunk for parked seek)
    // seekToken was bumped, but currentChunkSeekToken for chunk 0 still has OLD value
    // So: currentChunkSeekToken(old=0) !== seekToken(new=1) → rejected
    const rejected = eng.fireEndedForChunk(0);
    expect(rejected).toBe(false); // FIX: stale ended rejected

    // No new playChunk calls (the seek will drive chunk 1 via probeChunk)
    expect(eng.playChunkCalls).toHaveLength(0);
  });

  it("after parked seek: probeChunk resolution plays chunk 1 at the right offset", () => {
    eng.advanceTo(28);
    eng.relativeSeek(10); // park at chunk 1, offset=8

    // Probe completes for chunk 1 (duration=25s)
    eng.triggerProbeComplete(1, 25);

    expect(eng.playChunkCalls).toHaveLength(1);
    expect(eng.playChunkCalls[0]).toEqual({ chunk: 1, autoPlay: true });
    expect(eng.pendingSeekOffset).toBe(8); // re-set for canplay

    // canplay fires
    eng.triggerCanPlay(25);
    expect(eng.audioCurrentTime).toBe(8);
    expect(eng.globalPos()).toBe(38); // 30+8=38, the seek target
  });

  it("parked seek + probe resolution: position advances monotonically from target", () => {
    eng.advanceTo(28);
    eng.relativeSeek(10);
    eng.triggerProbeComplete(1, 25);
    eng.triggerCanPlay(25);

    expect(eng.globalPos()).toBe(38);

    for (let i = 1; i <= 5; i++) {
      const prevPos = eng.globalPos();
      eng.audioCurrentTime = 8 + i;
      eng.triggerTimeUpdate();
      expect(eng.committedPos).toBeGreaterThan(prevPos);
    }
  });

  it("two rapid presses into unprobed region: second presses accumulates, probe resolves at final target", () => {
    eng.advanceTo(28);

    eng.relativeSeek(10); // park at chunk 1, offset=8, committedPos=38
    expect(eng.committedPos).toBe(38);
    expect(eng.seekToken).toBe(1);

    // Stale ended (already dispatched before pause took effect)
    eng.fireEndedForChunk(0); // must be rejected

    // Second press — seekingAhead=true so no upper clamp
    eng.relativeSeek(10); // 38+10=48, chunk1 still unready, pendingSeekOffset=18
    expect(eng.committedPos).toBe(48);
    expect(eng.pendingSeekOffset).toBe(18); // 48-30

    // Probe arrives
    eng.triggerProbeComplete(1, 30);
    eng.triggerCanPlay(30);
    expect(eng.audioCurrentTime).toBe(18);
    expect(eng.globalPos()).toBe(48); // 30+18=48, not 38 or 30
  });

  it("far seek stops ~12s later regression: unready chunk, stale ended, no stranding", () => {
    // Repro of the "stops ~12s later" symptom:
    // User at t=5, presses +20 (target=25, still in chunk0 of 30s → same chunk)
    // then presses +20 again (target=45, chunk 1 not ready → park)
    // OLD: audio keeps playing; chunk 0 ends at t=30; ended fires → playChunk(1,true)
    //      chunk 1 plays from 0; after 12s of silence/wrong content → "stops"
    // NEW: audio paused at seek time; probe resolves → plays chunk1 from offset 15

    eng.advanceTo(5);

    // First +20: same-chunk (target=25, within chunk 0's 30s)
    eng.relativeSeek(20);
    expect(eng.currentChunk).toBe(0);
    expect(eng.committedPos).toBe(25);
    expect(eng.audioPauseCalls).toBe(0); // same-chunk: no pause

    // Move to t=25 in chunk 0
    eng.audioCurrentTime = 25;
    eng.triggerTimeUpdate();

    // Second +20: target=45, chunk 1 not ready → park
    eng.relativeSeek(20);
    expect(eng.committedPos).toBe(45);
    expect(eng.audioPauseCalls).toBe(1); // FIX: paused the old chunk
    expect(eng.seekingAhead).toBe(true);
    expect(eng.pendingSeekChunk).toBe(1);
    expect(eng.pendingSeekOffset).toBe(15); // 45-30=15

    // OLD BUG: chunk 0 would still be playing, and after ~5 more seconds
    // (from currentTime=25 to duration=30) the 'ended' would fire and
    // call playChunk(1, true) — playing from offset 0, not 15.
    // We model that stale 'ended' firing now:
    const staleEndedResult = eng.fireEndedForChunk(0);
    expect(staleEndedResult).toBe(false); // FIX: rejected

    // Probe resolves: plays chunk 1 from offset 15
    eng.triggerProbeComplete(1, 30);
    expect(eng.playChunkCalls[0]).toEqual({ chunk: 1, autoPlay: true });

    eng.triggerCanPlay(30);
    expect(eng.audioCurrentTime).toBe(15); // not 0 (which the old bug would give)
    expect(eng.globalPos()).toBe(45);
  });
});

// ---------------------------------------------------------------------------
// Tests: seekToken accounting — multiple seeks, natural ended still works
// ---------------------------------------------------------------------------

describe("Issue #26 fix — seekToken accounting across multiple seeks and natural ended", () => {
  let eng: NarrationEngine;

  beforeEach(() => {
    eng = new NarrationEngine();
    eng.startPlaying(4, [
      { duration: 20, ready: true },
      { duration: 20, ready: true },
      { duration: 20, ready: true },
      { duration: 20, ready: true },
    ]);
  });

  it("natural ended (no seek) has token match → advances correctly", () => {
    // No seek; seekToken=0, currentChunkSeekToken=0 (from startPlaying)
    expect(eng.seekToken).toBe(0);
    expect(eng.currentChunkSeekToken).toBe(0);

    const advanced = eng.fireEndedForChunk(0);
    expect(advanced).toBe(true); // natural advance allowed
    expect(eng.currentChunk).toBe(1);
  });

  it("two consecutive cross-chunk seeks: each bump seekToken, only second target is played", () => {
    eng.advanceTo(5);

    // Seek 1: chunk 0 → chunk 1 (offset=15, target=35? no: chunk0=20s)
    // Actually: advanceTo(5), +20 → target=25, chunk1 (20-40s), offset=5
    eng.relativeSeek(20);
    expect(eng.seekToken).toBe(1);
    expect(eng.currentChunk).toBe(1);
    expect(eng.pendingSeekOffset).toBe(5); // 25-20=5

    // Seek 2 (before canplay): chunk 1 → chunk 2 (target=45? committedPos=25, +20=45 → chunk2, offset=5)
    eng.relativeSeek(20);
    expect(eng.seekToken).toBe(2);
    expect(eng.currentChunk).toBe(2);
    expect(eng.pendingSeekOffset).toBe(5); // 45-40=5

    // Stale ended from chunk 0 (fromChunk=0 !== currentChunk=2) → rejected by srcIsCurrent check
    const fromChunk0 = eng.fireEndedForChunk(0);
    expect(fromChunk0).toBe(false);

    // Stale ended from chunk 1 (intermediate seek target; now displaced)
    // fromChunk=1 !== currentChunk=2 → rejected
    const fromChunk1 = eng.fireEndedForChunk(1);
    expect(fromChunk1).toBe(false);

    // canplay for chunk 2
    eng.triggerCanPlay(20);
    expect(eng.globalPos()).toBe(45);

    // Natural ended from chunk 2 → allowed (fromChunk=currentChunk=2, tokens match)
    const naturalEnded = eng.fireEndedForChunk(2);
    expect(naturalEnded).toBe(true);
    expect(eng.currentChunk).toBe(3); // advanced to chunk 3
  });

  it("seek then natural chunk end then seek again: seekToken increments correctly", () => {
    eng.advanceTo(5);

    // Seek: chunk 0 → chunk 1
    eng.relativeSeek(20);
    expect(eng.seekToken).toBe(1);
    eng.triggerCanPlay(20);

    // Chunk 1 plays naturally to end → natural ended
    eng.advanceTo(40);
    const advanced = eng.fireEndedForChunk(1); // natural: tokens match
    expect(advanced).toBe(true);
    expect(eng.currentChunk).toBe(2);
    // seekToken unchanged (natural advance doesn't bump it)
    expect(eng.seekToken).toBe(1);
    // currentChunkSeekToken set by playChunk(2) inside fireEndedForChunk
    expect(eng.currentChunkSeekToken).toBe(1); // matches seekToken

    // Seek from chunk 2: chunk 2 → chunk 3
    eng.advanceTo(60); // in chunk 2
    eng.relativeSeek(20); // target=80? 60+20=80, chunk3(60-80), offset=20...
    // Actually: chunks are 20s each: chunk3 starts at 60. 80=60+20=end of chunk3 → clamp to 80
    expect(eng.seekToken).toBe(2);
    expect(eng.currentChunk).toBe(3);
  });

  it("backward cross-chunk seek: token bumped, stale ended rejected", () => {
    // Set up: playing in chunk 2
    eng.currentChunk = 2;
    eng.currentChunkSeekToken = 0;
    eng.audioReadyState = 1;
    eng.audioPaused = false;
    eng.audioCurrentTime = 15; // global pos = 20+20+15 = 55
    eng.status = "playing";
    eng.triggerTimeUpdate();
    expect(eng.committedPos).toBe(55);

    // Seek back to chunk 0
    eng.seekTo(5);
    expect(eng.seekToken).toBe(1);
    expect(eng.currentChunk).toBe(0);
    expect(eng.audioPauseCalls).toBe(1);

    // Stale ended from old chunk 2
    const staleEnded = eng.fireEndedForChunk(2);
    // fromChunk=2 !== currentChunk=0 → rejected
    expect(staleEnded).toBe(false);

    // Natural playback from chunk 0 at offset 5
    eng.triggerCanPlay(20);
    expect(eng.audioCurrentTime).toBe(5);
    expect(eng.globalPos()).toBe(5);
  });
});

// ---------------------------------------------------------------------------
// Tests: audio continuity — global position is monotonically forward after seek
// ---------------------------------------------------------------------------

describe("Issue #26 fix — audio continuity: monotonic forward from seek target", () => {
  it("cross-chunk seek: position never jumps back to old chunk boundary (no replay)", () => {
    const eng = new NarrationEngine();
    eng.startPlaying(2, [
      { duration: 30, ready: true },
      { duration: 30, ready: true },
    ]);

    // Playing at t=28 in chunk 0
    eng.advanceTo(28);
    const posBeforeSeek = eng.committedPos;
    expect(posBeforeSeek).toBe(28);

    // Press +10: seek to t=38 (chunk 1)
    eng.relativeSeek(10);
    expect(eng.committedPos).toBe(38); // immediately at target, not at 30 (chunk boundary)

    // canplay fires, offset applied
    eng.triggerCanPlay(30);
    expect(eng.globalPos()).toBe(38); // correct: 30+8=38

    // timeupdate sequence: must be >= 38 always, never go back to 30 or 0
    const positions: number[] = [];
    for (let i = 0; i < 6; i++) {
      eng.audioCurrentTime = 8 + i; // advancing from offset 8
      eng.triggerTimeUpdate();
      positions.push(eng.committedPos);
    }

    // Every position must be >= seek target (38) — no backward jump
    positions.forEach((p) => expect(p).toBeGreaterThanOrEqual(38));

    // Positions are monotonically increasing
    for (let i = 1; i < positions.length; i++) {
      const prev = positions[i - 1]!;
      const curr = positions[i]!;
      expect(curr).toBeGreaterThanOrEqual(prev);
    }
  });

  it("parked seek: position never jumps back to chunk 0 end (no stale-ended replay)", () => {
    const eng = new NarrationEngine();
    eng.startPlaying(2, [
      { duration: 30, ready: true },
      { duration: 0,  ready: false },
    ]);

    eng.advanceTo(28);
    eng.relativeSeek(10); // target=38, parked at chunk 1

    // Stale ended from chunk 0 fires (e.g. was queued before pause took effect)
    eng.fireEndedForChunk(0);

    // committedPos must NOT have been reset to 30 or 0 (old chunk start)
    expect(eng.committedPos).toBe(38); // still at seek target

    // Probe arrives
    eng.triggerProbeComplete(1, 30);
    eng.triggerCanPlay(30);

    // Position at seek target
    expect(eng.globalPos()).toBe(38);
    expect(eng.audioCurrentTime).toBe(8); // NOT 0 (which stale-ended would give)

    // Subsequent ticks are monotonically forward from 38
    const positions: number[] = [];
    for (let i = 1; i <= 5; i++) {
      eng.audioCurrentTime = 8 + i;
      eng.triggerTimeUpdate();
      positions.push(eng.committedPos);
    }
    positions.forEach((p) => expect(p).toBeGreaterThanOrEqual(38));
    for (let i = 1; i < positions.length; i++) {
      const prev = positions[i - 1]!;
      const curr = positions[i]!;
      expect(curr).toBeGreaterThan(prev);
    }
  });
});
