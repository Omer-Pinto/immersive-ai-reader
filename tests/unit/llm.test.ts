/**
 * Unit tests for src/core/llm.ts — the AI proxy client.
 *
 * The key now lives on the SERVER (ADR-0011): runAiAction posts to /api/ai and
 * must NOT send any Authorization header from the browser. All tests inject a
 * fake fetchImpl — no real network.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  runAiAction,
  loadKeyStatus,
  saveModel,
  loadModel,
  MissingApiKeyError,
  LlmApiError,
  AI_ENDPOINT,
  AI_STATUS_ENDPOINT,
  DEFAULT_MODEL,
} from "../../src/core/llm.js";
import type { AiActionParams } from "../../src/core/llm.js";

function okJson(obj: unknown, status = 200): Response {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function baseParams(overrides: Partial<AiActionParams> = {}): AiActionParams {
  return {
    mode: "summarize",
    instruction: "Summarize this passage.",
    windowText: "Some book passage text.",
    source: "book",
    model: DEFAULT_MODEL,
    fetchImpl: vi.fn().mockResolvedValue(okJson({ text: "result" })),
    ...overrides,
  };
}

// ------------------------------------------------------------------
// Default model
// ------------------------------------------------------------------

describe("DEFAULT_MODEL", () => {
  it("is the cheapest model (nano), not an expensive default", () => {
    expect(DEFAULT_MODEL).toBe("gpt-5.4-nano");
  });
});

// ------------------------------------------------------------------
// runAiAction — request shape
// ------------------------------------------------------------------

describe("runAiAction — request", () => {
  it("POSTs to the backend /api/ai proxy, not OpenAI directly", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(okJson({ text: "ok" }));
    await runAiAction(baseParams({ fetchImpl }));
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(AI_ENDPOINT);
    expect(url).not.toContain("openai.com");
    expect(init.method).toBe("POST");
  });

  it("NEVER sends an Authorization header from the browser", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(okJson({ text: "ok" }));
    await runAiAction(baseParams({ fetchImpl }));
    const [, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    const headers = (init.headers ?? {}) as Record<string, string>;
    expect(headers["authorization"]).toBeUndefined();
    expect(headers["Authorization"]).toBeUndefined();
  });

  it("forwards mode, instruction, window_text, source and model in the body", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(okJson({ text: "ok" }));
    await runAiAction(
      baseParams({
        mode: "ask",
        instruction: "What is X?",
        windowText: "passage",
        source: "book",
        model: "gpt-5.4-mini",
        fetchImpl,
      })
    );
    const [, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string);
    expect(body).toMatchObject({
      mode: "ask",
      instruction: "What is X?",
      window_text: "passage",
      source: "book",
      model: "gpt-5.4-mini",
    });
  });
});

// ------------------------------------------------------------------
// runAiAction — response + errors
// ------------------------------------------------------------------

describe("runAiAction — response", () => {
  it("returns the text field from the proxy", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(okJson({ text: "a summary" }));
    expect(await runAiAction(baseParams({ fetchImpl }))).toBe("a summary");
  });

  it("throws MissingApiKeyError on 503 (server has no key)", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(okJson({ detail: "No OpenAI API key configured" }, 503));
    await expect(runAiAction(baseParams({ fetchImpl }))).rejects.toThrow(MissingApiKeyError);
  });

  it("throws LlmApiError carrying the status on other non-2xx", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(okJson({ detail: "Invalid API key" }, 401));
    let caught: LlmApiError | null = null;
    try {
      await runAiAction(baseParams({ fetchImpl }));
    } catch (e) {
      if (e instanceof LlmApiError) caught = e;
    }
    expect(caught).not.toBeNull();
    expect(caught!.status).toBe(401);
    expect(caught!.message).toContain("Invalid API key");
  });

  it("throws LlmApiError on a 429 rate-limit", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(okJson({ detail: "Rate limit" }, 429));
    await expect(runAiAction(baseParams({ fetchImpl }))).rejects.toThrow(LlmApiError);
  });
});

// ------------------------------------------------------------------
// loadKeyStatus
// ------------------------------------------------------------------

describe("loadKeyStatus", () => {
  it("hits /api/ai/status and returns has_key", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(okJson({ has_key: true }));
    expect(await loadKeyStatus(fetchImpl)).toBe(true);
    expect((fetchImpl.mock.calls[0] as [string])[0]).toBe(AI_STATUS_ENDPOINT);
  });

  it("returns false when the server has no key", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(okJson({ has_key: false }));
    expect(await loadKeyStatus(fetchImpl)).toBe(false);
  });

  it("returns false (never throws) when the request fails", async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new Error("network down"));
    expect(await loadKeyStatus(fetchImpl)).toBe(false);
  });
});

// ------------------------------------------------------------------
// saveModel / loadModel
// ------------------------------------------------------------------

describe("saveModel / loadModel", () => {
  let store: Map<string, string>;

  beforeEach(() => {
    store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("loadModel returns DEFAULT_MODEL (nano) when nothing is stored", () => {
    expect(loadModel()).toBe(DEFAULT_MODEL);
  });

  it("round-trips a model name through localStorage", () => {
    saveModel("gpt-5.5-pro");
    expect(loadModel()).toBe("gpt-5.5-pro");
  });
});
