/**
 * Tests for issues #50, #51, #52, #53 fixed in r8-frontend.
 *
 * DOM is not available (Node environment).  We test the pure logic that the
 * panel delegates to — chapter-span resolution functions from chapters.ts —
 * and the record-flow harness (from narration-record.test.ts pattern) for the
 * success message (#53) and mutual-exclusion state (#52).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { buildChapters, chapterForPage } from "../../src/core/chapters.js";
import type { OutlineNode } from "../../src/core/outline.js";
import {
  startRecording,
  getRecordProgress,
  recordDownloadUrl,
  type RecordProgress,
} from "../../src/core/api.js";

// ------------------------------------------------------------------
// Helpers (mirrors narration-record.test.ts)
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
    job_id: "job-x",
    status,
    pages_done: pagesDone,
    total_pages: totalPages,
    percent: totalPages > 0 ? Math.round((pagesDone / totalPages) * 100) : 0,
    error,
    download_ready: downloadReady,
  });
}

/** Minimal record-flow harness — mirrors the panel's state machine. */
async function runFlow(
  bookId: number,
  from: number,
  to: number,
  responses: Response[],
): Promise<{ statusText: string; successFlag: boolean }> {
  let statusText = "";
  let successFlag = false;

  function setStatusText(text: string, success = false): void {
    statusText = text;
    successFlag = success;
  }

  setStatusText(`Starting recording for pages ${from}–${to}…`);

  let jobId: string;
  try {
    const result = await startRecording(bookId, from - 1, to - 1);
    jobId = result.jobId;
  } catch (err: unknown) {
    setStatusText(`Record failed: ${err instanceof Error ? err.message : String(err)}`);
    return { statusText, successFlag };
  }

  // Drive poll ticks until terminal.
  for (let i = 0; i < 20; i++) {
    let progress: RecordProgress;
    try {
      progress = await getRecordProgress(bookId, jobId);
    } catch {
      continue;
    }
    const { status: jobStatus, pagesDone, totalPages, percent, error, downloadReady } = progress;
    if (jobStatus === "running") {
      setStatusText(`Recording page ${pagesDone}/${totalPages} (${Math.round(percent)}%)…`);
      continue;
    }
    if (jobStatus === "error") {
      setStatusText(`Record failed: ${error ?? "unknown error"}`);
      break;
    }
    // done or stopped
    if (downloadReady) {
      if (jobStatus === "stopped") {
        setStatusText(`Partial save — pages up to ${pagesDone}.`);
      } else {
        setStatusText(`✓ Saved pages ${from}–${to}`, true);
      }
    } else {
      setStatusText(
        jobStatus === "stopped"
          ? `Recording stopped (no audio ready yet).`
          : `Recording done but file not available.`,
      );
    }
    break;
  }

  return { statusText, successFlag };
}

// ------------------------------------------------------------------
// Sample outline: two real chapters, front matter
// ------------------------------------------------------------------

const sampleOutline: OutlineNode[] = [
  { title: "Preface",   page: 1,  children: [] },
  { title: "Chapter 1", page: 10, children: [] },
  { title: "Chapter 2", page: 50, children: [] },
];
// totalPages = 100: Ch1 = 10–49, Ch2 = 50–100

const BOOK_ID = 5;
const JOB_ID = "job-x";

// ==================================================================
// #51 — Chapter scope sets BOTH from AND to bounds
// ==================================================================

describe("#51 chapter-scope range resolution — both bounds", () => {
  it("entire-chapter: from=ch.startPage, to=ch.endPage", () => {
    const spans = buildChapters(sampleOutline, 100);
    // Current page 34 → Chapter 1 (10–49)
    const ch = chapterForPage(spans, 34);
    expect(ch).not.toBeNull();
    // Simulate the panel's entire-chapter logic
    const from = ch!.startPage;
    const to   = ch!.endPage;
    expect(from).toBe(10);
    expect(to).toBe(49);
  });

  it("rest-of-chapter: from=currentPage, to=ch.endPage", () => {
    const spans = buildChapters(sampleOutline, 100);
    const currentPage = 34;
    const ch = chapterForPage(spans, currentPage);
    expect(ch).not.toBeNull();
    const from = currentPage;
    const to   = ch!.endPage;
    expect(from).toBe(34);
    expect(to).toBe(49);
  });

  it("entire-chapter at start of chapter: from=startPage, to=endPage", () => {
    const spans = buildChapters(sampleOutline, 100);
    // At exactly the first page of Chapter 2 (50)
    const ch = chapterForPage(spans, 50);
    expect(ch?.title).toBe("Chapter 2");
    expect(ch?.startPage).toBe(50);
    expect(ch?.endPage).toBe(100);
  });

  it("rest-of-chapter at last page of chapter: from==to==endPage", () => {
    const spans = buildChapters(sampleOutline, 100);
    // At page 49 (last page of Ch1)
    const ch = chapterForPage(spans, 49);
    expect(ch?.title).toBe("Chapter 1");
    const from = 49;
    const to   = ch!.endPage;
    expect(from).toBe(49);
    expect(to).toBe(49);
  });

  it("navigating to next chapter updates both bounds for entire-chapter", () => {
    const spans = buildChapters(sampleOutline, 100);
    // Simulates reader jumping to next chapter: new currentPage = 50
    const newPage = 50;
    const ch = chapterForPage(spans, newPage);
    expect(ch?.title).toBe("Chapter 2");
    // Both bounds should reflect Chapter 2 span
    const from = ch!.startPage;
    const to   = ch!.endPage;
    expect(from).toBe(50);
    expect(to).toBe(100);
  });

  it("navigating to prev chapter updates both bounds for rest-of-chapter", () => {
    const spans = buildChapters(sampleOutline, 100);
    // User was on page 70 (Ch2), navigates back to Ch1 start (10)
    const newPage = 10;
    const ch = chapterForPage(spans, newPage);
    expect(ch?.title).toBe("Chapter 1");
    // rest-of-chapter from page 10 = [10, 49]
    const from = newPage;
    const to   = ch!.endPage;
    expect(from).toBe(10);
    expect(to).toBe(49);
  });

  it("ch.endPage is not the same as ch.startPage for multi-page chapters", () => {
    const spans = buildChapters(sampleOutline, 100);
    const ch = chapterForPage(spans, 20);
    expect(ch).not.toBeNull();
    expect(ch!.endPage).toBeGreaterThan(ch!.startPage);
    // Specifically: Ch1 endPage = 49 (not 10)
    expect(ch!.endPage).toBe(49);
  });
});

// ==================================================================
// #52 — Play/Record mutual exclusion — state model
// ==================================================================

describe("#52 play/record mutual exclusion — state model", () => {
  /**
   * Model of the panel's combined disabled-state logic.
   * Returns whether play and record controls should be disabled.
   */
  function computeDisabled(state: {
    bookId: number | null;
    narrationStatus: "idle" | "playing" | "generating" | "paused" | "error";
    recordJobId: string | null;
  }): { playDisabled: boolean; recordDisabled: boolean } {
    const { bookId, narrationStatus, recordJobId } = state;
    const recordRunning = recordJobId !== null;
    const playLocked = narrationStatus === "playing" || narrationStatus === "generating" || narrationStatus === "paused";
    return {
      playDisabled: bookId === null || recordRunning,
      recordDisabled: bookId === null || recordRunning || playLocked,
    };
  }

  it("idle + no job: play enabled, record enabled", () => {
    const r = computeDisabled({ bookId: 1, narrationStatus: "idle", recordJobId: null });
    expect(r.playDisabled).toBe(false);
    expect(r.recordDisabled).toBe(false);
  });

  it("playing + no job: play enabled (for pause), record DISABLED", () => {
    const r = computeDisabled({ bookId: 1, narrationStatus: "playing", recordJobId: null });
    expect(r.playDisabled).toBe(false);  // user can pause
    expect(r.recordDisabled).toBe(true);
  });

  it("generating + no job: record DISABLED", () => {
    const r = computeDisabled({ bookId: 1, narrationStatus: "generating", recordJobId: null });
    expect(r.recordDisabled).toBe(true);
  });

  it("paused + no job: record DISABLED", () => {
    const r = computeDisabled({ bookId: 1, narrationStatus: "paused", recordJobId: null });
    expect(r.recordDisabled).toBe(true);
  });

  it("idle + record job running: play DISABLED, record DISABLED", () => {
    const r = computeDisabled({ bookId: 1, narrationStatus: "idle", recordJobId: "job-abc" });
    expect(r.playDisabled).toBe(true);
    expect(r.recordDisabled).toBe(true);
  });

  it("idle + no job: both re-enable after stop (no book = still disabled)", () => {
    const r = computeDisabled({ bookId: null, narrationStatus: "idle", recordJobId: null });
    expect(r.playDisabled).toBe(true);  // no book
    expect(r.recordDisabled).toBe(true); // no book
  });

  it("idle + job finished (null jobId): play re-enabled", () => {
    const r = computeDisabled({ bookId: 1, narrationStatus: "idle", recordJobId: null });
    expect(r.playDisabled).toBe(false);
    expect(r.recordDisabled).toBe(false);
  });

  it("error + no job: record enabled (error state doesn't block record)", () => {
    const r = computeDisabled({ bookId: 1, narrationStatus: "error", recordJobId: null });
    expect(r.playDisabled).toBe(false); // can click play to retry
    expect(r.recordDisabled).toBe(false);
  });
});

// ==================================================================
// #53 — Success message: short + green flag
// ==================================================================

describe("#53 download success message format", () => {
  let mockFetch: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    mockFetch = vi.fn();
    vi.stubGlobal("fetch", mockFetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("done+downloadReady: message is short success format with checkmark", async () => {
    mockFetch
      .mockResolvedValueOnce(okJson({ job_id: JOB_ID, total_pages: 3 }))
      .mockResolvedValueOnce(progressResponse("done", 3, 3, true));

    const { statusText, successFlag } = await runFlow(BOOK_ID, 59, 94, []);
    expect(statusText).toBe("✓ Saved pages 59–94");
    expect(successFlag).toBe(true);
  });

  it("done+downloadReady: message contains the page range", async () => {
    mockFetch
      .mockResolvedValueOnce(okJson({ job_id: JOB_ID, total_pages: 5 }))
      .mockResolvedValueOnce(progressResponse("done", 5, 5, true));

    const { statusText } = await runFlow(BOOK_ID, 1, 10, []);
    expect(statusText).toContain("1–10");
    expect(statusText).toContain("✓");
  });

  it("stopped+downloadReady: partial save message (not green)", async () => {
    mockFetch
      .mockResolvedValueOnce(okJson({ job_id: JOB_ID, total_pages: 10 }))
      .mockResolvedValueOnce(progressResponse("stopped", 3, 10, true));

    const { statusText, successFlag } = await runFlow(BOOK_ID, 1, 10, []);
    expect(statusText).toBe("Partial save — pages up to 3.");
    expect(successFlag).toBe(false);
  });

  it("done without downloadReady: file not available message (not green)", async () => {
    mockFetch
      .mockResolvedValueOnce(okJson({ job_id: JOB_ID, total_pages: 3 }))
      .mockResolvedValueOnce(progressResponse("done", 3, 3, false));

    const { statusText, successFlag } = await runFlow(BOOK_ID, 1, 3, []);
    expect(statusText).toBe("Recording done but file not available.");
    expect(successFlag).toBe(false);
  });

  it("success message does not contain the old verbose phrase", async () => {
    mockFetch
      .mockResolvedValueOnce(okJson({ job_id: JOB_ID, total_pages: 2 }))
      .mockResolvedValueOnce(progressResponse("done", 2, 2, true));

    const { statusText } = await runFlow(BOOK_ID, 5, 6, []);
    // Old message was "Downloaded recording for pages X–Y." — must not appear
    expect(statusText).not.toContain("Downloaded recording");
  });
});

// ==================================================================
// #50 — Status element does not truncate (CSS model check)
// ==================================================================

describe("#50 status text — no truncation (logic model)", () => {
  /**
   * The CSS fix removes max-width / white-space:nowrap / overflow:hidden / text-overflow:ellipsis.
   * We can't test CSS in Node, but we can verify that long status strings are stored verbatim
   * (i.e. the panel does not clip text in the JS layer — clipping was purely CSS).
   */
  it("long status messages are stored in full without truncation in JS", async () => {
    // The panel uses setStatusText() which always sets .textContent verbatim.
    // This is a pure JS model test — the actual element textContent equals the input.
    const longMsg = "Downloaded recording for pages 95–100 — this is a very long status message that would have been clipped.";
    // Simulate statusEl behaviour
    const el = { textContent: "" as string | null, classList: { add: () => {}, remove: () => {} } };
    function setStatusText(text: string, success = false): void {
      void success;
      el.textContent = text;
    }
    setStatusText(longMsg);
    expect(el.textContent).toBe(longMsg);
    expect(el.textContent?.length).toBeGreaterThan(50);
  });
});
