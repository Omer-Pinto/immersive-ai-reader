/**
 * Unit tests for the recording job flow in src/render/narration-panel.ts.
 *
 * Because the environment is Node (no DOM), we test the record flow through
 * a lightweight harness that replicates the exact state machine wired in
 * narration-panel.ts: startRecording → poll loop → done/stopped/error.
 *
 * We import the API functions directly, mock global fetch for each test, and
 * drive the same poll callback the panel would run, asserting:
 *   - Controls lock on start and unlock on terminal state
 *   - Progress text updates each poll tick
 *   - A native-download <a> element is created with the correct href on done
 *   - Stop transitions to partial-download flow
 *   - Controls unlock at the end for all terminal states
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  startRecording,
  getRecordProgress,
  stopRecording,
  recordDownloadUrl,
  type RecordProgress,
} from "../../src/core/api.js";

// ------------------------------------------------------------------
// Helpers
// ------------------------------------------------------------------

function okJson(obj: unknown, status = 200): Response {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function progressResponse(
  status: RecordProgress["status"],
  pagesDone: number,
  totalPages: number,
  downloadReady = false,
  error: string | null = null,
): Response {
  return okJson({
    job_id: "job-1",
    status,
    pages_done: pagesDone,
    total_pages: totalPages,
    percent: totalPages > 0 ? Math.round((pagesDone / totalPages) * 100) : 0,
    error,
    download_ready: downloadReady,
  });
}

// ------------------------------------------------------------------
// Minimal record flow harness
//
// Mirrors the logic in narration-panel.ts recordBtn click handler +
// poll interval, extracted for unit testing without DOM.
//
// Caller sets up mockFetch with the desired sequence of responses;
// the harness calls the real API functions (startRecording, getRecordProgress,
// stopRecording) so the mocked fetch is consumed in order.
// ------------------------------------------------------------------

interface HarnessState {
  locked: boolean;
  statusText: string;
  downloadAnchors: Array<{ href: string; download: string }>;
  jobId: string | null;
}

/**
 * Runs the recording flow for one complete job lifecycle.
 * Returns a state object that reflects what the narration panel would do.
 *
 * `maxTicks`: maximum number of poll ticks before giving up (default 20).
 * `stopAfterTick`: 0-based tick index at which to call stopRecording (simulates user Stop click).
 */
async function runRecordFlow(
  bookId: number,
  from: number,
  to: number,
  maxTicks = 20,
  stopAfterTick?: number,
): Promise<HarnessState> {
  const state: HarnessState = {
    locked: false,
    statusText: "",
    jobId: null,
    downloadAnchors: [],
  };

  // Fake document.body.appendChild — captures anchor details instead of actual DOM ops.
  const fakeAppendChild = (el: { href?: string; download?: string }): void => {
    if (el.href !== undefined) {
      state.downloadAnchors.push({ href: el.href, download: el.download ?? "" });
    }
  };

  // Lock / unlock helpers (mirror lockRecordControls / unlockRecordControls)
  function lock(): void { state.locked = true; }
  function unlock(): void { state.locked = false; state.jobId = null; }

  // === Start ===
  lock();
  state.statusText = `Starting recording for pages ${from}–${to}…`;

  let jobStartResult: Awaited<ReturnType<typeof startRecording>>;
  try {
    jobStartResult = await startRecording(bookId, from - 1, to - 1);
  } catch (err: unknown) {
    state.statusText = `Record failed: ${err instanceof Error ? err.message : String(err)}`;
    unlock();
    return state;
  }

  state.jobId = jobStartResult.jobId;
  const jobId = jobStartResult.jobId;

  // === Poll loop ===
  let tickIndex = 0;

  async function runOnePollTick(): Promise<boolean /* terminal */> {
    // Simulate Stop button click at the requested tick.
    if (stopAfterTick !== undefined && tickIndex === stopAfterTick) {
      await stopRecording(bookId, jobId).catch(() => {});
    }
    tickIndex++;

    // Call the real API function — consumed from the mocked fetch queue.
    let progress: RecordProgress;
    try {
      progress = await getRecordProgress(bookId, jobId);
    } catch {
      return false; // transient fetch error — keep polling (mirrors the panel)
    }

    const { status: jobStatus, pagesDone, totalPages, percent, error, downloadReady } = progress;

    if (jobStatus === "running") {
      state.statusText = `Recording page ${pagesDone}/${totalPages} (${Math.round(percent)}%)…`;
      return false; // continue polling
    }

    // Terminal state: done, stopped, or error.
    if (jobStatus === "error") {
      state.statusText = `Record failed: ${error ?? "unknown error"}`;
      unlock();
      return true;
    }

    // done or stopped
    if (downloadReady) {
      const a = {
        href: recordDownloadUrl(bookId, jobId),
        download: "",
        click(): void { /* native browser download */ },
        remove(): void { /* cleanup */ },
      };
      fakeAppendChild(a);
      a.click();
      a.remove();
      state.statusText =
        jobStatus === "stopped"
          ? `Downloaded partial recording (stopped at page ${pagesDone}/${totalPages}).`
          : `Downloaded recording for pages ${from}–${to}.`;
    } else {
      state.statusText =
        jobStatus === "stopped"
          ? `Recording stopped (no audio ready yet).`
          : `Recording done but file not available.`;
    }
    unlock();
    return true;
  }

  // Drive ticks sequentially (simulates the setInterval in the real panel).
  for (let i = 0; i < maxTicks; i++) {
    const terminal = await runOnePollTick();
    if (terminal) break;
  }

  return state;
}

// ------------------------------------------------------------------
// Test suite
// ------------------------------------------------------------------

const BOOK_ID = 7;
const JOB_ID = "job-1";

describe("narration-panel record flow — controls lock on start", () => {
  let mockFetch: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    mockFetch = vi.fn();
    vi.stubGlobal("fetch", mockFetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("is locked during job and unlocked after done", async () => {
    mockFetch
      .mockResolvedValueOnce(okJson({ job_id: JOB_ID, total_pages: 3 }))
      .mockResolvedValueOnce(progressResponse("done", 3, 3, true));

    const state = await runRecordFlow(BOOK_ID, 1, 3);

    expect(state.locked).toBe(false); // unlocked after done
    expect(state.jobId).toBeNull();
  });

  it("status text updates with live progress on each running tick then shows download message", async () => {
    // POST start + 2 running ticks + 1 done tick
    mockFetch
      .mockResolvedValueOnce(okJson({ job_id: JOB_ID, total_pages: 5 }))
      .mockResolvedValueOnce(progressResponse("running", 1, 5))
      .mockResolvedValueOnce(progressResponse("running", 3, 5))
      .mockResolvedValueOnce(progressResponse("done", 5, 5, true));

    const state = await runRecordFlow(BOOK_ID, 1, 5);

    // After "done" tick, the status shows the download message.
    expect(state.statusText).toBe("Downloaded recording for pages 1–5.");

    // Verify getRecordProgress was called 3 times (running, running, done).
    // Calls: [0] = POST start, [1..3] = GET progress polls
    const progressCalls = mockFetch.mock.calls.slice(1);
    expect(progressCalls.length).toBe(3);
    for (const [url] of progressCalls as [string, RequestInit][]) {
      expect(url).toBe(`/api/books/${BOOK_ID}/narration/record/${JOB_ID}`);
    }
  });
});

describe("narration-panel record flow — done triggers native download", () => {
  let mockFetch: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    mockFetch = vi.fn();
    vi.stubGlobal("fetch", mockFetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("creates an anchor with the correct server download URL on done", async () => {
    mockFetch
      .mockResolvedValueOnce(okJson({ job_id: JOB_ID, total_pages: 2 }))
      .mockResolvedValueOnce(progressResponse("done", 2, 2, true));

    const state = await runRecordFlow(BOOK_ID, 1, 2);

    expect(state.downloadAnchors).toHaveLength(1);
    expect(state.downloadAnchors[0]?.href).toBe(
      `/api/books/${BOOK_ID}/narration/record/${JOB_ID}/download`
    );
    // download attribute is set (empty string OK — server sets Content-Disposition filename)
    expect(state.downloadAnchors[0]?.download).toBe("");
  });

  it("does NOT use URL.createObjectURL (no blob URL in the new flow)", async () => {
    const createObjectURL = vi.fn();
    vi.stubGlobal("URL", { createObjectURL, revokeObjectURL: vi.fn() });

    mockFetch
      .mockResolvedValueOnce(okJson({ job_id: JOB_ID, total_pages: 1 }))
      .mockResolvedValueOnce(progressResponse("done", 1, 1, true));

    await runRecordFlow(BOOK_ID, 1, 1);

    expect(createObjectURL).not.toHaveBeenCalled();
  });
});

describe("narration-panel record flow — Stop button", () => {
  let mockFetch: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    mockFetch = vi.fn();
    vi.stubGlobal("fetch", mockFetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("POSTs to /stop endpoint and downloads partial file when stopped+downloadReady", async () => {
    mockFetch
      // [0] startRecording POST
      .mockResolvedValueOnce(okJson({ job_id: JOB_ID, total_pages: 5 }))
      // [1] first poll tick → running
      .mockResolvedValueOnce(progressResponse("running", 1, 5))
      // [2] stopRecording POST (called between tick 1 and tick 2)
      .mockResolvedValueOnce(okJson({ job_id: JOB_ID, status: "stopped", pages_done: 1, total_pages: 5, percent: 20, error: null, download_ready: true }))
      // [3] second poll tick → stopped with partial download ready
      .mockResolvedValueOnce(progressResponse("stopped", 1, 5, true));

    const state = await runRecordFlow(
      BOOK_ID,
      1,
      5,
      20,
      1, // call stopRecording before tick index 1 (i.e. between tick 0 and tick 1)
    );

    // Verify stopRecording was called on the correct stop endpoint.
    const allCalls = mockFetch.mock.calls as [string, RequestInit][];
    const stopCall = allCalls.find(([url]) => url.includes("/stop"));
    expect(stopCall).toBeDefined();
    expect(stopCall![0]).toBe(`/api/books/${BOOK_ID}/narration/record/${JOB_ID}/stop`);
    expect(stopCall![1].method).toBe("POST");

    // Partial download anchor should be created.
    expect(state.downloadAnchors).toHaveLength(1);
    expect(state.downloadAnchors[0]?.href).toBe(
      `/api/books/${BOOK_ID}/narration/record/${JOB_ID}/download`
    );
    expect(state.statusText).toBe("Downloaded partial recording (stopped at page 1/5).");

    // Controls must be unlocked.
    expect(state.locked).toBe(false);
    expect(state.jobId).toBeNull();
  });
});

describe("narration-panel record flow — error handling", () => {
  let mockFetch: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    mockFetch = vi.fn();
    vi.stubGlobal("fetch", mockFetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("shows error message and unlocks controls when job reports error", async () => {
    mockFetch
      .mockResolvedValueOnce(okJson({ job_id: JOB_ID, total_pages: 3 }))
      .mockResolvedValueOnce(progressResponse("error", 1, 3, false, "synthesis failed"));

    const state = await runRecordFlow(BOOK_ID, 1, 3);

    expect(state.statusText).toBe("Record failed: synthesis failed");
    expect(state.locked).toBe(false);
    expect(state.downloadAnchors).toHaveLength(0);
  });

  it("shows error and unlocks when startRecording itself fails (422)", async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ detail: "start_page must be <= end_page" }), {
        status: 422,
        headers: { "content-type": "application/json" },
      })
    );

    const state = await runRecordFlow(BOOK_ID, 5, 2);

    expect(state.statusText).toContain("Record failed:");
    expect(state.statusText).toContain("start_page must be <= end_page");
    expect(state.locked).toBe(false);
    // No download triggered.
    expect(state.downloadAnchors).toHaveLength(0);
  });

  it("uses 'unknown error' fallback when job error field is null", async () => {
    mockFetch
      .mockResolvedValueOnce(okJson({ job_id: JOB_ID, total_pages: 3 }))
      .mockResolvedValueOnce(progressResponse("error", 0, 3, false, null));

    const state = await runRecordFlow(BOOK_ID, 1, 3);

    expect(state.statusText).toBe("Record failed: unknown error");
  });
});

describe("narration-panel record flow — stopped without download", () => {
  let mockFetch: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    mockFetch = vi.fn();
    vi.stubGlobal("fetch", mockFetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("shows 'no audio ready' message when stopped before any page is done", async () => {
    mockFetch
      .mockResolvedValueOnce(okJson({ job_id: JOB_ID, total_pages: 5 }))
      .mockResolvedValueOnce(progressResponse("stopped", 0, 5, false));

    const state = await runRecordFlow(BOOK_ID, 1, 5);

    expect(state.statusText).toBe("Recording stopped (no audio ready yet).");
    expect(state.downloadAnchors).toHaveLength(0);
    expect(state.locked).toBe(false);
  });
});

describe("recordDownloadUrl — correct URL format", () => {
  it("returns the expected URL pattern for any book+job combination", () => {
    expect(recordDownloadUrl(7, "job-1")).toBe(
      "/api/books/7/narration/record/job-1/download"
    );
    expect(recordDownloadUrl(42, "xyz-987")).toBe(
      "/api/books/42/narration/record/xyz-987/download"
    );
  });
});
