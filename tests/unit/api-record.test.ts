/**
 * Unit tests for the recording API functions in src/core/api.ts.
 *
 * All tests mock global fetch — no real network calls.
 * Tests cover: startRecording, getRecordProgress, stopRecording, recordDownloadUrl.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  startRecording,
  getRecordProgress,
  stopRecording,
  recordDownloadUrl,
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

function errJson(detail: string, status = 422): Response {
  return new Response(JSON.stringify({ detail }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const BOOK_ID = 42;
const JOB_ID = "abc-123";

// ------------------------------------------------------------------
// startRecording
// ------------------------------------------------------------------

describe("startRecording", () => {
  let mockFetch: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    mockFetch = vi.fn();
    vi.stubGlobal("fetch", mockFetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("POSTs to the correct URL with 0-based page params", async () => {
    mockFetch.mockResolvedValue(
      okJson({ job_id: JOB_ID, total_pages: 5 })
    );
    await startRecording(BOOK_ID, 0, 4);
    const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`/api/books/${BOOK_ID}/narration/record?start_page=0&end_page=4`);
    expect(init.method).toBe("POST");
  });

  it("maps snake_case response to camelCase result", async () => {
    mockFetch.mockResolvedValue(
      okJson({ job_id: JOB_ID, total_pages: 10 })
    );
    const result = await startRecording(BOOK_ID, 2, 11);
    expect(result.jobId).toBe(JOB_ID);
    expect(result.totalPages).toBe(10);
  });

  it("throws with detail on 422", async () => {
    mockFetch.mockResolvedValue(errJson("start_page must be <= end_page", 422));
    await expect(startRecording(BOOK_ID, 5, 2)).rejects.toThrow(
      "422: start_page must be <= end_page"
    );
  });

  it("throws on non-2xx with statusText fallback when no detail", async () => {
    mockFetch.mockResolvedValue(
      new Response("", { status: 500, statusText: "Internal Server Error" })
    );
    await expect(startRecording(BOOK_ID, 0, 0)).rejects.toThrow("500:");
  });
});

// ------------------------------------------------------------------
// getRecordProgress
// ------------------------------------------------------------------

describe("getRecordProgress", () => {
  let mockFetch: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    mockFetch = vi.fn();
    vi.stubGlobal("fetch", mockFetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("GETs the correct job status URL", async () => {
    mockFetch.mockResolvedValue(
      okJson({
        job_id: JOB_ID,
        status: "running",
        pages_done: 2,
        total_pages: 5,
        percent: 40,
        error: null,
        download_ready: false,
      })
    );
    await getRecordProgress(BOOK_ID, JOB_ID);
    const [url] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`/api/books/${BOOK_ID}/narration/record/${JOB_ID}`);
  });

  it("maps snake_case fields to camelCase", async () => {
    mockFetch.mockResolvedValue(
      okJson({
        job_id: JOB_ID,
        status: "running",
        pages_done: 3,
        total_pages: 8,
        percent: 37.5,
        error: null,
        download_ready: false,
      })
    );
    const result = await getRecordProgress(BOOK_ID, JOB_ID);
    expect(result.status).toBe("running");
    expect(result.pagesDone).toBe(3);
    expect(result.totalPages).toBe(8);
    expect(result.percent).toBe(37.5);
    expect(result.error).toBeNull();
    expect(result.downloadReady).toBe(false);
  });

  it("returns done status with downloadReady=true", async () => {
    mockFetch.mockResolvedValue(
      okJson({
        job_id: JOB_ID,
        status: "done",
        pages_done: 5,
        total_pages: 5,
        percent: 100,
        error: null,
        download_ready: true,
      })
    );
    const result = await getRecordProgress(BOOK_ID, JOB_ID);
    expect(result.status).toBe("done");
    expect(result.downloadReady).toBe(true);
  });

  it("returns stopped status with partial download", async () => {
    mockFetch.mockResolvedValue(
      okJson({
        job_id: JOB_ID,
        status: "stopped",
        pages_done: 2,
        total_pages: 5,
        percent: 40,
        error: null,
        download_ready: true,
      })
    );
    const result = await getRecordProgress(BOOK_ID, JOB_ID);
    expect(result.status).toBe("stopped");
    expect(result.pagesDone).toBe(2);
    expect(result.downloadReady).toBe(true);
  });

  it("returns error status with message", async () => {
    mockFetch.mockResolvedValue(
      okJson({
        job_id: JOB_ID,
        status: "error",
        pages_done: 1,
        total_pages: 5,
        percent: 20,
        error: "synthesis failed",
        download_ready: false,
      })
    );
    const result = await getRecordProgress(BOOK_ID, JOB_ID);
    expect(result.status).toBe("error");
    expect(result.error).toBe("synthesis failed");
  });

  it("throws on non-2xx response", async () => {
    mockFetch.mockResolvedValue(errJson("job not found", 404));
    await expect(getRecordProgress(BOOK_ID, JOB_ID)).rejects.toThrow("404: job not found");
  });
});

// ------------------------------------------------------------------
// stopRecording
// ------------------------------------------------------------------

describe("stopRecording", () => {
  let mockFetch: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    mockFetch = vi.fn();
    vi.stubGlobal("fetch", mockFetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("POSTs to the stop endpoint", async () => {
    mockFetch.mockResolvedValue(
      okJson({
        job_id: JOB_ID,
        status: "stopped",
        pages_done: 2,
        total_pages: 5,
        percent: 40,
        error: null,
        download_ready: true,
      })
    );
    await stopRecording(BOOK_ID, JOB_ID);
    const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`/api/books/${BOOK_ID}/narration/record/${JOB_ID}/stop`);
    expect(init.method).toBe("POST");
  });

  it("resolves void on 2xx", async () => {
    mockFetch.mockResolvedValue(
      okJson({ job_id: JOB_ID, status: "stopped", pages_done: 1, total_pages: 5, percent: 20, error: null, download_ready: false })
    );
    await expect(stopRecording(BOOK_ID, JOB_ID)).resolves.toBeUndefined();
  });

  it("throws on non-2xx with detail", async () => {
    mockFetch.mockResolvedValue(errJson("job already stopped", 409));
    await expect(stopRecording(BOOK_ID, JOB_ID)).rejects.toThrow("409: job already stopped");
  });
});

// ------------------------------------------------------------------
// recordDownloadUrl
// ------------------------------------------------------------------

describe("recordDownloadUrl", () => {
  it("returns the correct absolute download URL", () => {
    const url = recordDownloadUrl(BOOK_ID, JOB_ID);
    expect(url).toBe(`/api/books/${BOOK_ID}/narration/record/${JOB_ID}/download`);
  });

  it("encodes different book ids correctly", () => {
    expect(recordDownloadUrl(1, "job-x")).toBe("/api/books/1/narration/record/job-x/download");
    expect(recordDownloadUrl(999, "job-y")).toBe("/api/books/999/narration/record/job-y/download");
  });
});
