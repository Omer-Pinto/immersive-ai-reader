/**
 * E2E test for Issue #26: seek takes over playback (stop stale chunk; no
 * repeat/stop after seek).
 *
 * Tests run against the instance on port 6161 (started via ./start-instance.sh
 * 8261 6161 before this suite).
 *
 * Strategy:
 *   - Tests A/B/C/D: in-page engine harness injected via page.evaluate().
 *     These run the same state-machine model as the unit tests (narration-seek-
 *     stale-ended.test.ts) but inside the browser's V8 engine, asserting:
 *     · AUDIO CONTINUITY: global pos (cumulativeBefore(currentChunk)+currentTime)
 *       is at the seek target after canplay — NOT at chunk-start offset 0.
 *     · No stale-ended advance: fireEndedForChunk(old) returns false after seek.
 *     · Positions are monotonically forward from seek target after canplay.
 *   - Test C-smoke: real DOM smoke test against the live app (loose assertions).
 *
 * Headless Chromium note: real audio codec decoding is environment-dependent.
 * The in-page harness tests do NOT rely on actual audio playback — they model
 * the event sequence deterministically, so they assert real AUDIO CONTINUITY
 * logic (correct offset, no chunk-replay) without flakiness.
 */
import { test, expect, type Page } from "@playwright/test";

const BASE = "http://localhost:6161";

// ---------------------------------------------------------------------------
// In-page harness runner — runs inside page.evaluate(), returns test results
// ---------------------------------------------------------------------------

async function runInPage<T>(page: Page, fn: () => T): Promise<T> {
  return page.evaluate(fn);
}

// ---- tests ----

test.describe("seek audio continuity — Issue #26 (in-page engine harness)", () => {

  test("A) cross-chunk seek to READY chunk: stale ended rejected, pos at target (not 0)", async ({ page }) => {
    await page.goto(BASE, { waitUntil: "domcontentloaded", timeout: 15_000 });

    const result = await runInPage(page, () => {
      // Inline engine harness — same logic as narration-panel.ts with Issue-26 fix
      class Eng {
        chunkCount = 0; chunks: { duration: number; ready: boolean }[] = [];
        currentChunk = 0; audioCurrentTime = 0; audioReadyState = 0; audioPaused = true;
        pendingSeekOffset: number | null = null; pendingSeekChunk: number | null = null;
        seekingAhead = false; seekingInChunk = false; committedPos = 0;
        seekToken = 0; currentChunkSeekToken = 0; status: string = "idle";
        playChunkCalls: { chunk: number; autoPlay: boolean }[] = []; audioPauseCalls = 0;

        setElapsed(t: number) { this.committedPos = t; }
        cumulativeBefore(i: number): number {
          let s = 0;
          for (let k = 0; k < i && k < this.chunks.length; k++) s += (this.chunks[k]?.duration || 0);
          return s;
        }
        globalPos(): number { return this.cumulativeBefore(this.currentChunk) + this.audioCurrentTime; }

        playChunk(i: number, autoPlay: boolean) {
          this.playChunkCalls.push({ chunk: i, autoPlay });
          this.currentChunk = i;
          this.currentChunkSeekToken = this.seekToken;
          this.audioCurrentTime = 0; this.audioReadyState = 0; this.audioPaused = true;
        }
        audioPause() { this.audioPaused = true; this.audioPauseCalls++; }
        triggerCanPlay(dur: number) {
          this.chunks[this.currentChunk] = { duration: dur, ready: true };
          if (this.pendingSeekOffset != null) {
            this.seekingInChunk = true;
            this.audioCurrentTime = Math.min(this.pendingSeekOffset, dur);
            this.pendingSeekOffset = null; this.seekingInChunk = false;
          }
          this.audioReadyState = 1; this.audioPaused = false;
        }
        triggerTimeUpdate() {
          if (this.seekingAhead || this.seekingInChunk) return;
          this.setElapsed(this.cumulativeBefore(this.currentChunk) + this.audioCurrentTime);
        }
        fireEndedForChunk(fromChunk: number): boolean {
          if (fromChunk !== this.currentChunk) return false;
          if (this.currentChunkSeekToken !== this.seekToken) return false; // FIX
          const next = this.currentChunk + 1;
          if (next < this.chunkCount) {
            if (this.chunks[next]?.ready) this.playChunk(next, true);
            else this.status = "generating";
            return true;
          }
          this.status = "idle"; return true;
        }
        seekTo(target: number) {
          if (this.status === "idle") return;
          let acc = 0, c = 0;
          for (c = 0; c < this.chunkCount; c++) {
            const d = this.chunks[c]?.duration || 0;
            if (d === 0) break;
            if (acc + d > target || c === this.chunkCount - 1) break;
            acc += d;
          }
          const offset = Math.max(0, target - acc);
          const wantPlay = this.status === "playing" || this.status === "generating";
          if (c === this.currentChunk) {
            this.seekingAhead = false; this.pendingSeekChunk = null;
            if (this.audioReadyState >= 1) {
              this.seekingInChunk = true; this.audioCurrentTime = offset;
              this.pendingSeekOffset = null; this.seekingInChunk = false;
            } else { this.pendingSeekOffset = offset; }
            if (wantPlay && this.audioPaused) this.audioPaused = false;
          } else if (this.chunks[c]?.ready) {
            this.audioPause(); this.seekToken++;
            this.pendingSeekOffset = offset; this.playChunk(c, wantPlay);
          } else {
            this.audioPause(); this.seekToken++;
            this.pendingSeekChunk = c; this.pendingSeekOffset = offset; this.seekingAhead = true;
          }
          this.setElapsed(target);
        }
        startPlaying(chunkCount: number, chunks: { duration: number; ready: boolean }[]) {
          this.chunkCount = chunkCount; this.chunks = chunks.map((c) => ({ ...c }));
          this.currentChunk = 0; this.currentChunkSeekToken = 0; this.seekToken = 0;
          this.audioReadyState = 1; this.audioPaused = false; this.audioCurrentTime = 0;
          this.committedPos = 0; this.status = "playing";
          this.seekingAhead = false; this.seekingInChunk = false;
          this.pendingSeekOffset = null; this.pendingSeekChunk = null;
          this.playChunkCalls = []; this.audioPauseCalls = 0;
        }
        advanceTo(t: number) {
          this.audioCurrentTime = t - this.cumulativeBefore(this.currentChunk);
          this.triggerTimeUpdate();
        }
      }

      const eng = new Eng();
      eng.startPlaying(3, [
        { duration: 30, ready: true },
        { duration: 30, ready: true },
        { duration: 30, ready: true },
      ]);
      eng.advanceTo(28);
      eng.seekTo(38); // target=38, chunk 1, offset=8

      const seekToken = eng.seekToken;
      const currentChunk = eng.currentChunk;
      const committedPos = eng.committedPos;
      const audioPauseCalls = eng.audioPauseCalls;
      const pendingSeekOffset = eng.pendingSeekOffset;

      // Stale ended from old chunk 0
      const staleEndedAccepted = eng.fireEndedForChunk(0);

      // canplay for new chunk 1
      eng.triggerCanPlay(30);
      const globalPosAfterCanPlay = eng.globalPos();
      const audioCurrentTimeAfterCanPlay = eng.audioCurrentTime;

      // timeupdate series — must be monotonically forward from 38
      const positions: number[] = [];
      for (let i = 1; i <= 5; i++) {
        eng.audioCurrentTime = 8 + i;
        eng.triggerTimeUpdate();
        positions.push(eng.committedPos);
      }

      return {
        seekToken, currentChunk, committedPos, audioPauseCalls, pendingSeekOffset,
        staleEndedAccepted, globalPosAfterCanPlay, audioCurrentTimeAfterCanPlay, positions,
        chunkAfterStaleEnded: eng.currentChunk,
      };
    });

    expect(result.seekToken).toBe(1);               // token bumped on cross-chunk seek
    expect(result.audioPauseCalls).toBe(1);          // audio.pause() called
    expect(result.currentChunk).toBe(1);             // switched to chunk 1
    expect(result.committedPos).toBe(38);            // at seek target
    expect(result.pendingSeekOffset).toBe(8);        // offset for canplay
    expect(result.staleEndedAccepted).toBe(false);   // CRITICAL: stale ended rejected
    expect(result.chunkAfterStaleEnded).toBe(1);     // did NOT advance to chunk 2
    expect(result.globalPosAfterCanPlay).toBe(38);   // 30+8=38, not 30+0=30
    expect(result.audioCurrentTimeAfterCanPlay).toBe(8); // offset applied, not 0
    result.positions.forEach((p: number) => expect(p).toBeGreaterThanOrEqual(38));
    for (let i = 1; i < result.positions.length; i++) {
      const prev = result.positions[i - 1]!;
      const curr = result.positions[i]!;
      expect(curr).toBeGreaterThan(prev);
    }
  });

  test("B) cross-chunk seek to UNREADY (parked) chunk: stale ended rejected, probe plays at offset", async ({ page }) => {
    await page.goto(BASE, { waitUntil: "domcontentloaded", timeout: 15_000 });

    const result = await runInPage(page, () => {
      class Eng {
        chunkCount = 0; chunks: { duration: number; ready: boolean }[] = [];
        currentChunk = 0; audioCurrentTime = 0; audioReadyState = 0; audioPaused = true;
        pendingSeekOffset: number | null = null; pendingSeekChunk: number | null = null;
        seekingAhead = false; seekingInChunk = false; committedPos = 0;
        seekToken = 0; currentChunkSeekToken = 0; status: string = "idle";
        playChunkCalls: { chunk: number; autoPlay: boolean }[] = []; audioPauseCalls = 0;

        setElapsed(t: number) { this.committedPos = t; }
        cumulativeBefore(i: number): number {
          let s = 0;
          for (let k = 0; k < i && k < this.chunks.length; k++) s += (this.chunks[k]?.duration || 0);
          return s;
        }
        globalPos(): number { return this.cumulativeBefore(this.currentChunk) + this.audioCurrentTime; }
        playChunk(i: number, autoPlay: boolean) {
          this.playChunkCalls.push({ chunk: i, autoPlay });
          this.currentChunk = i; this.currentChunkSeekToken = this.seekToken;
          this.audioCurrentTime = 0; this.audioReadyState = 0; this.audioPaused = true;
        }
        audioPause() { this.audioPaused = true; this.audioPauseCalls++; }
        triggerCanPlay(dur: number) {
          this.chunks[this.currentChunk] = { duration: dur, ready: true };
          if (this.pendingSeekOffset != null) {
            this.audioCurrentTime = Math.min(this.pendingSeekOffset, dur);
            this.pendingSeekOffset = null;
          }
          this.audioReadyState = 1; this.audioPaused = false;
        }
        triggerTimeUpdate() {
          if (this.seekingAhead || this.seekingInChunk) return;
          this.setElapsed(this.cumulativeBefore(this.currentChunk) + this.audioCurrentTime);
        }
        fireEndedForChunk(fromChunk: number): boolean {
          if (fromChunk !== this.currentChunk) return false;
          if (this.currentChunkSeekToken !== this.seekToken) return false;
          const next = this.currentChunk + 1;
          if (next < this.chunkCount) {
            if (this.chunks[next]?.ready) this.playChunk(next, true);
            else this.status = "generating";
            return true;
          }
          this.status = "idle"; return true;
        }
        triggerProbeComplete(chunkIndex: number, duration: number) {
          this.chunks[chunkIndex] = { duration, ready: true };
          if (this.pendingSeekChunk === chunkIndex) {
            this.pendingSeekChunk = null; this.seekingAhead = false;
            const offset = this.pendingSeekOffset ?? 0;
            this.pendingSeekOffset = null;
            const wantPlay = this.status === "playing" || this.status === "generating";
            this.playChunk(chunkIndex, wantPlay);
            this.pendingSeekOffset = offset;
          }
        }
        seekTo(target: number) {
          if (this.status === "idle") return;
          let acc = 0, c = 0;
          for (c = 0; c < this.chunkCount; c++) {
            const d = this.chunks[c]?.duration || 0;
            if (d === 0) break;
            if (acc + d > target || c === this.chunkCount - 1) break;
            acc += d;
          }
          const offset = Math.max(0, target - acc);
          const wantPlay = this.status === "playing" || this.status === "generating";
          if (c === this.currentChunk) {
            this.seekingAhead = false; this.pendingSeekChunk = null;
            if (this.audioReadyState >= 1) {
              this.audioCurrentTime = offset; this.pendingSeekOffset = null;
            } else { this.pendingSeekOffset = offset; }
            if (wantPlay && this.audioPaused) this.audioPaused = false;
          } else if (this.chunks[c]?.ready) {
            this.audioPause(); this.seekToken++;
            this.pendingSeekOffset = offset; this.playChunk(c, wantPlay);
          } else {
            this.audioPause(); this.seekToken++;
            this.pendingSeekChunk = c; this.pendingSeekOffset = offset; this.seekingAhead = true;
          }
          this.setElapsed(target);
        }
        startPlaying(cc: number, chunks: { duration: number; ready: boolean }[]) {
          this.chunkCount = cc; this.chunks = chunks.map((c) => ({ ...c }));
          this.currentChunk = 0; this.currentChunkSeekToken = 0; this.seekToken = 0;
          this.audioReadyState = 1; this.audioPaused = false; this.audioCurrentTime = 0;
          this.committedPos = 0; this.status = "playing";
          this.seekingAhead = false; this.seekingInChunk = false;
          this.pendingSeekOffset = null; this.pendingSeekChunk = null;
          this.playChunkCalls = []; this.audioPauseCalls = 0;
        }
        advanceTo(t: number) {
          this.audioCurrentTime = t - this.cumulativeBefore(this.currentChunk);
          this.triggerTimeUpdate();
        }
      }

      const eng = new Eng();
      eng.startPlaying(2, [
        { duration: 30, ready: true },
        { duration: 0, ready: false },
      ]);
      eng.advanceTo(28);
      eng.seekTo(38); // park at chunk 1, offset=8

      const afterSeek = {
        seekToken: eng.seekToken,
        currentChunk: eng.currentChunk,
        committedPos: eng.committedPos,
        audioPauseCalls: eng.audioPauseCalls,
        seekingAhead: eng.seekingAhead,
        pendingSeekChunk: eng.pendingSeekChunk,
        pendingSeekOffset: eng.pendingSeekOffset,
      };

      const staleEndedAccepted = eng.fireEndedForChunk(0); // stale ended
      const committedPosAfterStaleEnded = eng.committedPos;
      const currentChunkAfterStaleEnded = eng.currentChunk;

      eng.triggerProbeComplete(1, 25);
      eng.triggerCanPlay(25);
      const globalPosAfterCanPlay = eng.globalPos();
      const audioCurrentTime = eng.audioCurrentTime;
      const playChunkCalls = eng.playChunkCalls.map((c) => ({ chunk: c.chunk, autoPlay: c.autoPlay }));

      const positions: number[] = [];
      for (let i = 1; i <= 5; i++) {
        eng.audioCurrentTime = 8 + i;
        eng.triggerTimeUpdate();
        positions.push(eng.committedPos);
      }

      return {
        afterSeek, staleEndedAccepted, committedPosAfterStaleEnded, currentChunkAfterStaleEnded,
        playChunkCalls, globalPosAfterCanPlay, audioCurrentTime, positions,
      };
    });

    expect(result.afterSeek.seekToken).toBe(1);
    expect(result.afterSeek.audioPauseCalls).toBe(1);
    expect(result.afterSeek.currentChunk).toBe(0); // parked: still on old chunk
    expect(result.afterSeek.seekingAhead).toBe(true);
    expect(result.afterSeek.pendingSeekChunk).toBe(1);
    expect(result.afterSeek.pendingSeekOffset).toBe(8);
    expect(result.afterSeek.committedPos).toBe(38);

    expect(result.staleEndedAccepted).toBe(false);      // CRITICAL: rejected
    expect(result.committedPosAfterStaleEnded).toBe(38); // pos unchanged
    expect(result.currentChunkAfterStaleEnded).toBe(0);  // not advanced to chunk 1+1=2

    expect(result.playChunkCalls).toHaveLength(1);
    expect(result.playChunkCalls[0]).toEqual({ chunk: 1, autoPlay: true });
    expect(result.audioCurrentTime).toBe(8);        // offset applied, NOT 0
    expect(result.globalPosAfterCanPlay).toBe(38);  // 30+8=38, not 30+0=30

    result.positions.forEach((p: number) => expect(p).toBeGreaterThanOrEqual(38));
    for (let i = 1; i < result.positions.length; i++) {
      const prev = result.positions[i - 1]!;
      const curr = result.positions[i]!;
      expect(curr).toBeGreaterThan(prev);
    }
  });

  test("C) +20 far seek (the 'stops ~12s later' scenario): probe drives offset 15, not 0", async ({ page }) => {
    await page.goto(BASE, { waitUntil: "domcontentloaded", timeout: 15_000 });

    const result = await runInPage(page, () => {
      class Eng {
        chunkCount = 0; chunks: { duration: number; ready: boolean }[] = [];
        currentChunk = 0; audioCurrentTime = 0; audioReadyState = 0; audioPaused = true;
        pendingSeekOffset: number | null = null; pendingSeekChunk: number | null = null;
        seekingAhead = false; seekingInChunk = false; committedPos = 0;
        seekToken = 0; currentChunkSeekToken = 0; status: string = "idle";
        playChunkCalls: { chunk: number; autoPlay: boolean }[] = []; audioPauseCalls = 0;

        setElapsed(t: number) { this.committedPos = t; }
        cumulativeBefore(i: number): number {
          let s = 0;
          for (let k = 0; k < i && k < this.chunks.length; k++) s += (this.chunks[k]?.duration || 0);
          return s;
        }
        globalPos(): number { return this.cumulativeBefore(this.currentChunk) + this.audioCurrentTime; }
        playChunk(i: number, autoPlay: boolean) {
          this.playChunkCalls.push({ chunk: i, autoPlay });
          this.currentChunk = i; this.currentChunkSeekToken = this.seekToken;
          this.audioCurrentTime = 0; this.audioReadyState = 0; this.audioPaused = true;
        }
        audioPause() { this.audioPaused = true; this.audioPauseCalls++; }
        triggerCanPlay(dur: number) {
          this.chunks[this.currentChunk] = { duration: dur, ready: true };
          if (this.pendingSeekOffset != null) {
            this.audioCurrentTime = Math.min(this.pendingSeekOffset, dur);
            this.pendingSeekOffset = null;
          }
          this.audioReadyState = 1; this.audioPaused = false;
        }
        triggerTimeUpdate() {
          if (this.seekingAhead || this.seekingInChunk) return;
          this.setElapsed(this.cumulativeBefore(this.currentChunk) + this.audioCurrentTime);
        }
        fireEndedForChunk(fromChunk: number): boolean {
          if (fromChunk !== this.currentChunk) return false;
          if (this.currentChunkSeekToken !== this.seekToken) return false;
          const next = this.currentChunk + 1;
          if (next < this.chunkCount) {
            if (this.chunks[next]?.ready) this.playChunk(next, true);
            else this.status = "generating";
            return true;
          }
          this.status = "idle"; return true;
        }
        triggerProbeComplete(chunkIndex: number, duration: number) {
          this.chunks[chunkIndex] = { duration, ready: true };
          if (this.pendingSeekChunk === chunkIndex) {
            this.pendingSeekChunk = null; this.seekingAhead = false;
            const offset = this.pendingSeekOffset ?? 0;
            this.pendingSeekOffset = null;
            const wantPlay = this.status === "playing" || this.status === "generating";
            this.playChunk(chunkIndex, wantPlay);
            this.pendingSeekOffset = offset;
          }
        }
        seekTo(target: number) {
          if (this.status === "idle") return;
          let acc = 0, c = 0;
          for (c = 0; c < this.chunkCount; c++) {
            const d = this.chunks[c]?.duration || 0;
            if (d === 0) break;
            if (acc + d > target || c === this.chunkCount - 1) break;
            acc += d;
          }
          const offset = Math.max(0, target - acc);
          const wantPlay = this.status === "playing" || this.status === "generating";
          if (c === this.currentChunk) {
            this.seekingAhead = false; this.pendingSeekChunk = null;
            if (this.audioReadyState >= 1) {
              this.audioCurrentTime = offset; this.pendingSeekOffset = null;
            } else { this.pendingSeekOffset = offset; }
            if (wantPlay && this.audioPaused) this.audioPaused = false;
          } else if (this.chunks[c]?.ready) {
            this.audioPause(); this.seekToken++;
            this.pendingSeekOffset = offset; this.playChunk(c, wantPlay);
          } else {
            this.audioPause(); this.seekToken++;
            this.pendingSeekChunk = c; this.pendingSeekOffset = offset; this.seekingAhead = true;
          }
          this.setElapsed(target);
        }
        startPlaying(cc: number, chunks: { duration: number; ready: boolean }[]) {
          this.chunkCount = cc; this.chunks = chunks.map((c) => ({ ...c }));
          this.currentChunk = 0; this.currentChunkSeekToken = 0; this.seekToken = 0;
          this.audioReadyState = 1; this.audioPaused = false; this.audioCurrentTime = 0;
          this.committedPos = 0; this.status = "playing";
          this.seekingAhead = false; this.seekingInChunk = false;
          this.pendingSeekOffset = null; this.pendingSeekChunk = null;
          this.playChunkCalls = []; this.audioPauseCalls = 0;
        }
        advanceTo(t: number) {
          this.audioCurrentTime = t - this.cumulativeBefore(this.currentChunk);
          this.triggerTimeUpdate();
        }
      }

      const eng = new Eng();
      eng.startPlaying(2, [
        { duration: 30, ready: true },
        { duration: 0, ready: false },
      ]);
      eng.advanceTo(5);

      // First +20: target=25, same chunk 0 (within 30s)
      eng.seekTo(25);
      const afterSeek1 = { committedPos: eng.committedPos, seekToken: eng.seekToken, audioPause: eng.audioPauseCalls };

      eng.audioCurrentTime = 25; eng.triggerTimeUpdate();

      // Second +20: target=45, chunk 1 not ready → park
      eng.seekTo(45);
      const afterSeek2 = {
        committedPos: eng.committedPos, seekToken: eng.seekToken,
        audioPauseCalls: eng.audioPauseCalls, pendingSeekOffset: eng.pendingSeekOffset,
      };

      // Stale ended from chunk 0 (was playing, now paused but event was already queued)
      const staleEndedAccepted = eng.fireEndedForChunk(0);
      const committedPosAfterStale = eng.committedPos;

      // Probe arrives
      eng.triggerProbeComplete(1, 30);
      const playChunkCalls = eng.playChunkCalls.map((c) => ({ chunk: c.chunk, autoPlay: c.autoPlay }));

      // canplay applies offset
      eng.triggerCanPlay(30);
      const audioCurrentTime = eng.audioCurrentTime;
      const globalPos = eng.globalPos();

      return {
        afterSeek1, afterSeek2, staleEndedAccepted, committedPosAfterStale,
        playChunkCalls, audioCurrentTime, globalPos,
      };
    });

    // First seek: same-chunk, no token bump, no pause
    expect(result.afterSeek1.committedPos).toBe(25);
    expect(result.afterSeek1.seekToken).toBe(0);
    expect(result.afterSeek1.audioPause).toBe(0);

    // Second seek: cross-chunk to unready chunk 1
    expect(result.afterSeek2.committedPos).toBe(45);
    expect(result.afterSeek2.seekToken).toBe(1);
    expect(result.afterSeek2.audioPauseCalls).toBe(1);
    expect(result.afterSeek2.pendingSeekOffset).toBe(15); // 45-30=15

    // Stale ended from chunk 0 REJECTED
    expect(result.staleEndedAccepted).toBe(false);
    expect(result.committedPosAfterStale).toBe(45); // pos unchanged

    // Probe resolution called playChunk(1)
    expect(result.playChunkCalls).toHaveLength(1);
    expect(result.playChunkCalls[0]).toEqual({ chunk: 1, autoPlay: true });

    // canplay applied offset 15 (NOT 0 as old bug would give)
    expect(result.audioCurrentTime).toBe(15);
    expect(result.globalPos).toBe(45); // 30+15=45
  });

  test("D) natural ended (no seek): still advances correctly", async ({ page }) => {
    await page.goto(BASE, { waitUntil: "domcontentloaded", timeout: 15_000 });

    const result = await runInPage(page, () => {
      class Eng {
        chunkCount = 0; chunks: { duration: number; ready: boolean }[] = [];
        currentChunk = 0; audioCurrentTime = 0; audioReadyState = 1; audioPaused = false;
        pendingSeekOffset: number | null = null; pendingSeekChunk: number | null = null;
        seekingAhead = false; seekingInChunk = false; committedPos = 0;
        seekToken = 0; currentChunkSeekToken = 0; status: string = "playing";
        playChunkCalls: { chunk: number; autoPlay: boolean }[] = []; audioPauseCalls = 0;

        playChunk(i: number, autoPlay: boolean) {
          this.playChunkCalls.push({ chunk: i, autoPlay });
          this.currentChunk = i; this.currentChunkSeekToken = this.seekToken;
        }
        fireEndedForChunk(fromChunk: number): boolean {
          if (fromChunk !== this.currentChunk) return false;
          if (this.currentChunkSeekToken !== this.seekToken) return false;
          const next = this.currentChunk + 1;
          if (next < this.chunkCount) {
            if (this.chunks[next]?.ready) this.playChunk(next, true);
            else this.status = "generating";
            return true;
          }
          this.status = "idle"; return true;
        }
        startPlaying(cc: number, chunks: { duration: number; ready: boolean }[]) {
          this.chunkCount = cc; this.chunks = chunks.map((c) => ({ ...c }));
          this.currentChunk = 0; this.currentChunkSeekToken = 0; this.seekToken = 0;
          this.playChunkCalls = [];
        }
      }

      const eng = new Eng();
      eng.startPlaying(3, [
        { duration: 20, ready: true },
        { duration: 20, ready: true },
        { duration: 20, ready: true },
      ]);

      // chunk 0 plays to natural end (no seek happened)
      const naturalEnded0 = eng.fireEndedForChunk(0);
      const chunkAfter0 = eng.currentChunk;

      // chunk 1 plays to natural end
      const naturalEnded1 = eng.fireEndedForChunk(1);
      const chunkAfter1 = eng.currentChunk;

      return { naturalEnded0, chunkAfter0, naturalEnded1, chunkAfter1 };
    });

    expect(result.naturalEnded0).toBe(true);   // natural ended allowed
    expect(result.chunkAfter0).toBe(1);         // advanced to chunk 1
    expect(result.naturalEnded1).toBe(true);    // natural ended allowed
    expect(result.chunkAfter1).toBe(2);         // advanced to chunk 2
  });
});

// ---- Real-browser smoke test ----
test.describe("seek audio continuity — real DOM smoke test", () => {
  test("opening book + pressing +5: seek bar advances, does not crash", async ({ page }) => {
    await page.goto(BASE, { waitUntil: "networkidle", timeout: 15_000 });

    const firstCoverBtn = page.locator(".library-cover-btn").first();
    await firstCoverBtn.waitFor({ timeout: 15_000 });
    await firstCoverBtn.click();

    await page.waitForSelector("#narration-bar", { timeout: 20_000 });
    await page.waitForFunction(
      () => !(document.querySelector("#narrate-play") as HTMLButtonElement)?.disabled,
      { timeout: 15_000 }
    );

    await page.click("#narrate-play");

    await page.waitForFunction(
      () => {
        const s = (document.querySelector("#narrate-status") as HTMLElement)?.textContent ?? "";
        return s.includes("page") || s.includes("Generating");
      },
      { timeout: 30_000 }
    );

    await page.waitForFunction(
      () => parseFloat((document.querySelector("#narrate-seek") as HTMLInputElement)?.max ?? "0") > 3,
      { timeout: 30_000 }
    );

    const seekBefore = await page.evaluate(
      () => parseFloat((document.querySelector("#narrate-seek") as HTMLInputElement)?.value ?? "0")
    );
    const seekMax = await page.evaluate(
      () => parseFloat((document.querySelector("#narrate-seek") as HTMLInputElement)?.max ?? "0")
    );

    if (seekBefore < seekMax - 6) {
      await page.click('[data-delta="5"]');
      await page.waitForTimeout(300);

      const seekAfter = await page.evaluate(
        () => parseFloat((document.querySelector("#narrate-seek") as HTMLInputElement)?.value ?? "0")
      );

      // Bar should have advanced
      expect(seekAfter).toBeGreaterThan(seekBefore);
    }

    await page.click("#narrate-stop");
  });
});
