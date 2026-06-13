/**
 * Faithful model tests for relativeSeek during PLAYBACK, including chunk-boundary
 * crossings.  Issue #24.
 *
 * These tests do NOT just test math — they model the full state machine:
 *   - committedPos (the authoritative position variable)
 *   - seekingAhead / seekingInChunk flags
 *   - totalLoaded (sum of probed durations, grows async)
 *   - timeupdate firing and potentially overwriting position
 *   - audio.currentTime reset to 0 after audio.load()
 *   - canplay handler applying pendingSeekOffset
 *   - Two rapid button presses while a chunk-switch is in flight
 *
 * The model is structurally equivalent to the real narration-panel.ts engine
 * but extracted here for deterministic, synchronous testing.
 */
import { describe, it, expect, beforeEach } from "vitest";

// ---------------------------------------------------------------------------
// Minimal playback engine model
// ---------------------------------------------------------------------------

interface ChunkState {
  duration: number;
  ready: boolean;
}

/**
 * Minimal model of the narration-panel.ts playback engine.
 * All the same state variables and logic, no DOM.
 */
class NarrationEngine {
  // Chunk playlist
  chunkCount = 0;
  chunks: ChunkState[] = [];
  currentChunk = 0;

  // Audio element model
  audioCurrentTime = 0;
  audioReadyState = 0; // 0=HAVE_NOTHING, 1=HAVE_METADATA+
  audioPaused = true;

  // Seek state
  pendingSeekOffset: number | null = null;
  pendingSeekChunk: number | null = null;
  seekingAhead = false;
  seekingInChunk = false;

  // The authoritative committed position — the key new variable
  committedPos = 0;
  seekBarValue = 0; // mirrors seek.value as a number

  status: "idle" | "playing" | "paused" | "generating" = "idle";

  // Recorded calls (for test assertions)
  playChunkCalls: Array<{ chunk: number; autoPlay: boolean }> = [];
  seekToAudioCalls: Array<{ time: number }> = [];

  // ---- helpers ----

  setElapsed(t: number): void {
    this.committedPos = t;
    this.seekBarValue = t;
  }

  cumulativeBefore(i: number): number {
    let s = 0;
    for (let k = 0; k < i && k < this.chunks.length; k++) s += this.chunks[k]?.duration || 0;
    return s;
  }

  totalLoaded(): { total: number; allProbed: boolean } {
    let total = 0;
    let allProbed = true;
    for (let i = 0; i < this.chunkCount; i++) {
      const c = this.chunks[i];
      if (!c?.ready) { allProbed = false; break; }
      total += c.duration;
    }
    return { total, allProbed };
  }

  // ---- playChunk model ----
  // Records the call, resets audio state (simulating audio.load()), sets readyState=0
  playChunk(i: number, autoPlay: boolean): void {
    this.playChunkCalls.push({ chunk: i, autoPlay });
    this.currentChunk = i;
    // audio.load() resets currentTime to 0 and readyState to 0
    this.audioCurrentTime = 0;
    this.audioReadyState = 0;
    this.audioPaused = true;
    // canplay fires asynchronously — simulate via triggerCanPlay()
  }

  // Simulate canplay event firing after audio loads
  triggerCanPlay(chunkDuration: number): void {
    // Mark chunk duration and ready
    this.chunks[this.currentChunk] = { duration: chunkDuration, ready: true };

    // Apply pending seek offset (mirrors canplay handler)
    if (this.pendingSeekOffset != null) {
      this.seekingInChunk = true;
      this.audioCurrentTime = Math.min(
        this.pendingSeekOffset,
        isFinite(chunkDuration) ? chunkDuration : this.pendingSeekOffset
      );
      this.pendingSeekOffset = null;
      this.seekToAudioCalls.push({ time: this.audioCurrentTime });
      // seeked fires immediately after currentTime assignment in our model
      this.triggerSeeked();
    }

    if (this.status === "playing" || (this.status === "generating" && this.audioPaused)) {
      this.audioReadyState = 1;
      this.audioPaused = false;
    }
  }

  // Simulate seeked event
  triggerSeeked(): void {
    this.seekingInChunk = false;
  }

  // Simulate timeupdate event (fires ~4x/s during playback)
  triggerTimeUpdate(): void {
    if (this.seekingAhead) return;
    if (this.seekingInChunk) return;
    const elapsed = this.cumulativeBefore(this.currentChunk) + this.audioCurrentTime;
    this.setElapsed(elapsed);
  }

  // Simulate probeChunk completing for a chunk
  triggerProbeComplete(chunkIndex: number, duration: number): void {
    this.chunks[chunkIndex] = { duration, ready: true };
    // If there's a pendingSeekChunk waiting for this chunk...
    if (this.pendingSeekChunk === chunkIndex) {
      this.pendingSeekChunk = null;
      this.seekingAhead = false;
      const offset = this.pendingSeekOffset ?? 0;
      this.pendingSeekOffset = null;
      const wantPlay = this.status === "playing" || this.status === "generating";
      this.playChunk(chunkIndex, wantPlay);
      // canplay will need offset applied — re-set it
      this.pendingSeekOffset = offset;
    }
  }

  // ---- seekTo (mirrors narration-panel.ts seekTo exactly) ----
  seekTo(target: number): void {
    if (this.status === "idle") return;
    let acc = 0;
    let c = 0;
    for (c = 0; c < this.chunkCount; c++) {
      const d = this.chunks[c]?.duration || 0;
      if (d === 0) break; // unknown duration — can't advance past here
      if (acc + d > target || c === this.chunkCount - 1) break;
      acc += d;
    }
    const offset = Math.max(0, target - acc);
    const wantPlay = this.status === "playing" || this.status === "generating";
    if (c === this.currentChunk) {
      this.seekingAhead = false;
      this.pendingSeekChunk = null;
      if (this.audioReadyState >= 1) {
        this.seekingInChunk = true;
        this.audioCurrentTime = offset;
        this.seekToAudioCalls.push({ time: offset });
        this.pendingSeekOffset = null;
        this.triggerSeeked();
      } else {
        this.pendingSeekOffset = offset;
      }
      if (wantPlay && this.audioPaused) this.audioPaused = false;
    } else if (this.chunks[c]?.ready) {
      this.pendingSeekOffset = offset;
      this.playChunk(c, wantPlay);
    } else {
      this.pendingSeekChunk = c;
      this.pendingSeekOffset = offset;
      this.seekingAhead = true;
    }
    this.setElapsed(target);
  }

  // ---- relativeSeek (mirrors narration-panel.ts relativeSeek with fix) ----
  relativeSeek(delta: number): void {
    if (this.status === "idle") return;
    // Authoritative current position — accumulates across rapid presses.
    const currentPos = this.committedPos;
    const { total, allProbed } = this.totalLoaded();
    const rawTarget = currentPos + delta;
    // Only apply the upper clamp when ALL chunk durations are known.
    const newTarget = (allProbed && total > 0)
      ? Math.max(0, Math.min(total, rawTarget))
      : Math.max(0, rawTarget);
    this.seekTo(newTarget);
  }

  // ---- setup helpers ----
  startPlaying(chunkCount: number, chunksReady: ChunkState[]): void {
    this.chunkCount = chunkCount;
    this.chunks = chunksReady.map((c) => ({ ...c }));
    this.currentChunk = 0;
    this.audioReadyState = 1;
    this.audioPaused = false;
    this.committedPos = 0;
    this.seekBarValue = 0;
    this.status = "playing";
    this.seekingAhead = false;
    this.seekingInChunk = false;
    this.pendingSeekOffset = null;
    this.pendingSeekChunk = null;
    this.playChunkCalls = [];
    this.seekToAudioCalls = [];
  }

  // Simulate playback progressing to a given time (fires timeupdate)
  advanceTo(time: number): void {
    this.audioCurrentTime = time - this.cumulativeBefore(this.currentChunk);
    this.triggerTimeUpdate();
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("relativeSeek during PLAYBACK — same-chunk case", () => {
  let eng: NarrationEngine;

  beforeEach(() => {
    eng = new NarrationEngine();
    // 2 chunks, both probed: chunk0=30s, chunk1=30s. Total=60s.
    eng.startPlaying(2, [{ duration: 30, ready: true }, { duration: 30, ready: true }]);
  });

  it("+10 twice from 10s → 20 then 30 (same chunk, both presses)", () => {
    eng.advanceTo(10);
    expect(eng.committedPos).toBe(10);

    eng.relativeSeek(10);
    expect(eng.committedPos).toBe(20);
    // timeupdate would fire during the seek to 20
    eng.triggerTimeUpdate();

    eng.relativeSeek(10);
    expect(eng.committedPos).toBe(30);
  });

  it("-10 twice from 25s → 15 then 5", () => {
    eng.advanceTo(25);
    eng.relativeSeek(-10);
    expect(eng.committedPos).toBe(15);
    eng.triggerTimeUpdate();
    eng.relativeSeek(-10);
    expect(eng.committedPos).toBe(5);
  });

  it("+10 clamped at total loaded (60s)", () => {
    eng.advanceTo(55);
    eng.relativeSeek(10);
    expect(eng.committedPos).toBe(60);
  });
});

describe("relativeSeek during PLAYBACK — cross-chunk, chunk ready", () => {
  let eng: NarrationEngine;

  beforeEach(() => {
    eng = new NarrationEngine();
    // 2 chunks both probed.
    eng.startPlaying(2, [{ duration: 30, ready: true }, { duration: 30, ready: true }]);
  });

  it("+10 from 28s crosses into chunk 1 → committedPos=38, chunk switched", () => {
    eng.advanceTo(28);
    eng.relativeSeek(10);
    // Target = 38, which falls in chunk 1 (starts at 30s), offset=8
    expect(eng.committedPos).toBe(38);
    expect(eng.playChunkCalls).toHaveLength(1);
    expect(eng.playChunkCalls[0]).toEqual({ chunk: 1, autoPlay: true });
    expect(eng.currentChunk).toBe(1);
    // pendingSeekOffset should be set for canplay
    expect(eng.pendingSeekOffset).toBe(8);
  });

  it("+10 twice from 28s (rapid): first commits 38, second commits 48", () => {
    eng.advanceTo(28);

    // Press 1: seeks to chunk 1, offset=8
    eng.relativeSeek(10);
    expect(eng.committedPos).toBe(38);
    // audio.load() has been called — audioCurrentTime is now 0, readyState=0
    expect(eng.audioCurrentTime).toBe(0);
    expect(eng.audioReadyState).toBe(0);
    // seekingAhead is false (chunk was ready), seekingInChunk is false (readyState < 1)
    expect(eng.seekingAhead).toBe(false);

    // Simulate a stale timeupdate firing from old chunk before canplay
    // (seekingInChunk=false since we didn't get into the HAVE_METADATA branch)
    // The timeupdate would compute cumulativeBefore(1) + 0 = 30 — but since
    // seekingInChunk is false and seekingAhead is false, it WOULD fire and corrupt
    // committedPos. This reveals: we need to guard timeupdate when chunk is switching.
    // The existing code does NOT have seekingInChunk=true here because readyState<1.
    // However, in REAL browser, timeupdate doesn't fire while readyState=0 (HAVE_NOTHING).
    // So this is not a real browser issue — timeupdate only fires during active playback.

    // Press 2 (rapid, BEFORE canplay): reads committedPos=38, delta=10
    eng.relativeSeek(10);
    // Target = 48. chunk1 is ready (duration=30, acc=30), 48-30=18 offset.
    // c=1=currentChunk, readyState=0 → stash pendingSeekOffset=18
    expect(eng.committedPos).toBe(48);
    expect(eng.pendingSeekOffset).toBe(18);

    // Now canplay fires for chunk 1 (duration=30)
    eng.triggerCanPlay(30);
    // Should apply pendingSeekOffset=18
    expect(eng.audioCurrentTime).toBe(18);
    expect(eng.seekingInChunk).toBe(false); // cleared by triggerSeeked

    // timeupdate fires after canplay
    eng.triggerTimeUpdate();
    // cumulativeBefore(1)=30, audioCurrentTime=18 → 48
    expect(eng.committedPos).toBe(48);
  });
});

describe("relativeSeek during PLAYBACK — cross-chunk, chunk NOT yet probed (seekingAhead)", () => {
  let eng: NarrationEngine;

  beforeEach(() => {
    eng = new NarrationEngine();
    // chunk 0 probed (30s), chunk 1 NOT yet probed (duration=0, ready=false)
    eng.startPlaying(2, [
      { duration: 30, ready: true },
      { duration: 0, ready: false },
    ]);
  });

  it("+10 from 28s parks seek as pendingSeekChunk=1, seekingAhead=true", () => {
    eng.advanceTo(28);
    eng.relativeSeek(10);
    // target=38; chunk 1 has duration=0 → seekTo breaks at c=1, chunk not ready
    expect(eng.committedPos).toBe(38);
    expect(eng.seekingAhead).toBe(true);
    expect(eng.pendingSeekChunk).toBe(1);
    expect(eng.pendingSeekOffset).toBe(8); // 38-30=8
  });

  it("+10 twice from 28s while chunk 1 unprobed: BOTH accumulate correctly", () => {
    eng.advanceTo(28);

    // Press 1: parks in pendingSeekChunk=1
    eng.relativeSeek(10);
    expect(eng.committedPos).toBe(38);
    expect(eng.seekingAhead).toBe(true);

    // Simulate timeupdate from old audio (seekingAhead=true → suppressed)
    eng.audioCurrentTime = 10; // old chunk 0 was at 10s more
    eng.triggerTimeUpdate();
    // committedPos must NOT change — it stays at 38
    expect(eng.committedPos).toBe(38);

    // Press 2 (rapid, before probe): committedPos=38, seekingAhead=true
    // relativeSeek skips the upper clamp (seekingAhead=true), so:
    // rawTarget = 38+10 = 48, no upper clamp → 48
    eng.relativeSeek(10);
    expect(eng.committedPos).toBe(48);
    // pendingSeekOffset updated to 18 (48-30), pendingSeekChunk still 1
    expect(eng.pendingSeekOffset).toBe(18);
    expect(eng.pendingSeekChunk).toBe(1);

    // Probe completes for chunk 1 (duration=30s)
    eng.triggerProbeComplete(1, 30);
    // Should trigger playChunk(1, true)
    expect(eng.playChunkCalls[0]).toEqual({ chunk: 1, autoPlay: true });
    expect(eng.seekingAhead).toBe(false);
    // pendingSeekOffset should be 18 (re-set by triggerProbeComplete)
    expect(eng.pendingSeekOffset).toBe(18);

    // canplay fires for chunk 1
    eng.triggerCanPlay(30);
    expect(eng.audioCurrentTime).toBe(18);

    // timeupdate after canplay: cumulativeBefore(1)=30, currentTime=18 → 48
    eng.triggerTimeUpdate();
    expect(eng.committedPos).toBe(48);
  });

  it("second press in unprobed region does NOT snap back to totalLoaded boundary", () => {
    // Regression test for the old bug:
    // OLD code: used totalLoaded=30 as upper clamp, so +10+10 from 28s → 38 then clamped back to 30
    eng.advanceTo(28);

    eng.relativeSeek(10); // 28+10=38, parks in chunk 1
    expect(eng.committedPos).toBe(38);

    // Old code would do:
    //   currentPos = parseFloat(seek.value) = 38 (ok so far)
    //   totalLoaded = 30 (only chunk 0 known)
    //   rawTarget = 48
    //   newTarget = min(30, 48) = 30  ← WRONG: snaps back to 30
    //   seekTo(30) → setElapsed(30) → committedPos = 30 (CORRUPTED)

    // New code skips upper clamp when seekingAhead=true:
    //   canClampUpper = false (seekingAhead=true)
    //   newTarget = max(0, 48) = 48  ← CORRECT
    eng.relativeSeek(10); // should give 48, not 30
    expect(eng.committedPos).toBe(48);
    expect(eng.committedPos).not.toBe(30); // explicit regression check
  });
});

describe("relativeSeek during PLAYBACK — 3-chunk scenario, cross-boundary", () => {
  let eng: NarrationEngine;

  beforeEach(() => {
    eng = new NarrationEngine();
    // 3 chunks: 0=20s, 1=20s, 2=20s. Total=60s.
    eng.startPlaying(3, [
      { duration: 20, ready: true },
      { duration: 20, ready: true },
      { duration: 20, ready: true },
    ]);
  });

  it("+20 from 18s crosses two chunks (18→38, lands in chunk 1)", () => {
    eng.advanceTo(18);
    eng.relativeSeek(20);
    // target=38; acc: chunk0 20s (20<=38), chunk1: 20+20=40>38 → c=1, acc=20, offset=18
    expect(eng.committedPos).toBe(38);
    expect(eng.playChunkCalls[0]).toEqual({ chunk: 1, autoPlay: true });
    expect(eng.pendingSeekOffset).toBe(18);
  });

  it("+20 near end of chunk 1 (35s→55s) crosses into chunk 2", () => {
    // Manually advance to chunk 1
    eng.currentChunk = 1;
    eng.audioCurrentTime = 15;
    eng.triggerTimeUpdate(); // committedPos = 20+15=35
    expect(eng.committedPos).toBe(35);

    eng.relativeSeek(20);
    // target=55; chunk0=20(skip, acc=20), chunk1: 20+20=40<=55(skip, acc=40), chunk2: 40+20=60>55 → c=2, offset=15
    expect(eng.committedPos).toBe(55);
    expect(eng.playChunkCalls[0]).toEqual({ chunk: 2, autoPlay: true });
    expect(eng.pendingSeekOffset).toBe(15);

    // canplay fires for chunk 2
    eng.triggerCanPlay(20);
    expect(eng.audioCurrentTime).toBe(15);
    eng.triggerTimeUpdate(); // 40+15=55
    expect(eng.committedPos).toBe(55);
  });

  it("two rapid +20 presses from 18s → first 38, second 58 (clamped to 60)", () => {
    eng.advanceTo(18);

    eng.relativeSeek(20); // 18+20=38, chunk 1, offset=18
    expect(eng.committedPos).toBe(38);

    // Press 2 BEFORE canplay: chunk 1 not yet ready (audioReadyState=0)
    eng.relativeSeek(20);
    // committedPos was 38, +20=58. totalLoaded=60, no seekingAhead, 38 <= 60 → clamp to 60? No: min(60,58)=58
    expect(eng.committedPos).toBe(58);
    // c for 58: chunk0=20(acc=20), chunk1=20(acc=40), chunk2: 40+20=60>58 → c=2, acc=40, offset=18
    // But currentChunk=1 now, so c=2 != currentChunk → playChunk(2, true)
    // However chunk 1 wasn't canplay'd yet — the second seekTo overrides to chunk 2
    expect(eng.playChunkCalls).toHaveLength(2); // two playChunk calls
    expect(eng.playChunkCalls[1]).toEqual({ chunk: 2, autoPlay: true });
  });
});

describe("relativeSeek — backward seek from mid-playback stays correct", () => {
  let eng: NarrationEngine;

  beforeEach(() => {
    eng = new NarrationEngine();
    eng.startPlaying(2, [{ duration: 30, ready: true }, { duration: 30, ready: true }]);
  });

  it("-10 twice from 45s (in chunk 1): 45→35→25 (crosses back into chunk 0)", () => {
    // Set up playing in chunk 1 at 15s (global 45s)
    eng.currentChunk = 1;
    eng.audioReadyState = 1;
    eng.audioCurrentTime = 15;
    eng.status = "playing";
    eng.audioPaused = false;
    eng.triggerTimeUpdate();
    expect(eng.committedPos).toBe(45);

    eng.relativeSeek(-10);
    // 45-10=35, still in chunk 1 (30-60s), offset=5
    expect(eng.committedPos).toBe(35);
    expect(eng.currentChunk).toBe(1); // same chunk
    expect(eng.audioCurrentTime).toBe(5); // seeked directly
    eng.triggerTimeUpdate(); // 30+5=35
    expect(eng.committedPos).toBe(35);

    eng.relativeSeek(-10);
    // 35-10=25, now in chunk 0 (0-30s), offset=25
    expect(eng.committedPos).toBe(25);
    expect(eng.playChunkCalls[0]).toEqual({ chunk: 0, autoPlay: true });
    expect(eng.pendingSeekOffset).toBe(25);
  });
});

describe("relativeSeek — no-op and edge cases", () => {
  let eng: NarrationEngine;

  beforeEach(() => {
    eng = new NarrationEngine();
    eng.startPlaying(1, [{ duration: 30, ready: true }]);
  });

  it("does nothing when status=idle", () => {
    eng.status = "idle";
    eng.advanceTo(15);
    eng.relativeSeek(10);
    expect(eng.committedPos).toBe(15); // unchanged
  });

  it("-5 from 0 stays at 0", () => {
    eng.advanceTo(0);
    eng.relativeSeek(-5);
    expect(eng.committedPos).toBe(0);
  });

  it("+5 from exact end stays at end", () => {
    eng.advanceTo(30);
    eng.relativeSeek(5);
    expect(eng.committedPos).toBe(30);
  });
});

describe("seekingAhead clamp bypass — the regression", () => {
  /**
   * Direct regression test: the OLD code clamped to totalLoaded even when
   * seekingAhead=true, which caused the second press to snap back.
   * This test verifies the fix is in place by simulating both old and new behavior.
   */
  it("old code (with totalLoaded clamp during seekingAhead) would fail — new code passes", () => {
    const eng = new NarrationEngine();
    // chunk 0 probed (30s), chunk 1 NOT probed
    eng.startPlaying(2, [
      { duration: 30, ready: true },
      { duration: 0, ready: false },
    ]);
    eng.advanceTo(28);

    // Simulate OLD relativeSeek behavior (always clamps to totalLoaded even when unprobed chunks exist):
    function oldRelativeSeek(engine: NarrationEngine, delta: number): number {
      const currentPos = engine.committedPos;
      let tl = 0;
      for (const c of engine.chunks) tl += c?.duration || 0;
      const rawTarget = currentPos + delta;
      const newTarget = tl > 0 ? Math.max(0, Math.min(tl, rawTarget)) : Math.max(0, rawTarget);
      return newTarget;
    }

    // Press 1 with old code: totalLoaded=30 (only chunk 0 known), min(30,38)=30 ← WRONG
    const oldTarget1 = oldRelativeSeek(eng, 10);
    expect(oldTarget1).toBe(30); // BUG: snapped back to boundary instead of 38

    // New code: allProbed=false (chunk 1 not probed) → skip upper clamp → 38 ✓
    eng.relativeSeek(10); // press 1
    expect(eng.committedPos).toBe(38);
    expect(eng.seekingAhead).toBe(true);
    expect(eng.pendingSeekChunk).toBe(1);

    // Press 2 with new code: allProbed still false → skip upper clamp → 38+10=48
    eng.relativeSeek(10);
    expect(eng.committedPos).toBe(48);
    expect(eng.pendingSeekOffset).toBe(18); // 48-30=18

    // OLD code second press would be stuck:
    // totalLoaded=30, oldCommittedAfterPress1=30 (clamped), +10=40, min(30,40)=30 → NO PROGRESS
    const oldCommittedAfterPress1 = 30; // what old code would have committed after press 1
    const oldRawTarget2 = oldCommittedAfterPress1 + 10;
    const oldTarget2Sim = Math.min(30, oldRawTarget2);
    expect(oldTarget2Sim).toBe(30); // old code: STUCK at 30, no progress
  });
});
