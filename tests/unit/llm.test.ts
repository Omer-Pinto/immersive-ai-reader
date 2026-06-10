/**
 * Unit tests for src/core/llm.ts — runAiAction (OpenAI Responses API)
 *
 * All tests inject a fake `fetchImpl` — no real network calls are made.
 *
 * Asserts:
 *   - Correct URL (OpenAI Responses API /v1/responses)
 *   - Authorization: Bearer header
 *   - Model field from body
 *   - tools includes web_search ONLY for Web/Both sources
 *   - Book window text is present for Book/Both and absent for Web
 *   - Result is parsed from output_text convenience field
 *   - Fallback parsing: walk output[] for message content when output_text absent
 *   - MissingApiKeyError when key is empty
 *   - LlmApiError on non-2xx
 *   - loadApiKey reads/trims VITE_OPENAI_API_KEY
 *   - saveModel / loadModel localStorage round-trip
 */
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import {
  runAiAction,
  loadApiKey,
  saveModel,
  loadModel,
  MissingApiKeyError,
  LlmApiError,
  OPENAI_RESPONSES_API_URL,
  DEFAULT_MODEL,
} from "../../src/core/llm.js";
import type { AiActionParams } from "../../src/core/llm.js";

// ------------------------------------------------------------------
// Helpers
// ------------------------------------------------------------------

/** Build a minimal valid Responses API response using output_text. */
function makeOkResponseOutputText(text: string): Response {
  const body = JSON.stringify({ output_text: text });
  return new Response(body, {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

/**
 * Build a response WITHOUT output_text — forces the output[] fallback path.
 * Mirrors the shape of the Responses API's structured output array.
 */
function makeOkResponseOutputArray(text: string): Response {
  const body = JSON.stringify({
    output: [
      {
        type: "message",
        content: [{ type: "output_text", text }],
      },
    ],
  });
  return new Response(body, {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

/** Build a fake error response. */
function makeErrorResponse(status: number, message: string): Response {
  const body = JSON.stringify({ error: { message } });
  return new Response(body, {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Default valid params for runAiAction — overridden per test. */
function baseParams(overrides: Partial<AiActionParams> = {}): AiActionParams {
  return {
    mode: "summarize",
    instruction: "Summarize this passage.",
    windowText: "Some book passage text.",
    source: "book",
    model: DEFAULT_MODEL,
    apiKey: "sk-test-key",
    fetchImpl: vi.fn().mockResolvedValue(makeOkResponseOutputText("result")),
    ...overrides,
  };
}

// ------------------------------------------------------------------
// loadApiKey
// ------------------------------------------------------------------

describe("loadApiKey", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("returns the trimmed value of VITE_OPENAI_API_KEY", () => {
    vi.stubEnv("VITE_OPENAI_API_KEY", "  sk-test-abc  ");
    expect(loadApiKey()).toBe("sk-test-abc");
  });

  it("returns the key as-is when no whitespace surrounds it", () => {
    vi.stubEnv("VITE_OPENAI_API_KEY", "sk-exact-key");
    expect(loadApiKey()).toBe("sk-exact-key");
  });

  it("returns empty string when VITE_OPENAI_API_KEY is not set", () => {
    vi.stubEnv("VITE_OPENAI_API_KEY", "");
    expect(loadApiKey()).toBe("");
  });

  it("returns empty string when VITE_OPENAI_API_KEY is only whitespace", () => {
    vi.stubEnv("VITE_OPENAI_API_KEY", "   ");
    expect(loadApiKey()).toBe("");
  });
});

// ------------------------------------------------------------------
// saveModel / loadModel
// ------------------------------------------------------------------

describe("saveModel / loadModel", () => {
  // Vitest runs in Node which has no real localStorage.
  // Provide a minimal Map-backed stub for the duration of these tests.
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

  it("loadModel returns DEFAULT_MODEL when nothing is stored", () => {
    expect(loadModel()).toBe(DEFAULT_MODEL);
  });

  it("round-trips a model name through localStorage", () => {
    saveModel("gpt-5.4-mini");
    expect(loadModel()).toBe("gpt-5.4-mini");
  });

  it("overwrites a previously stored model", () => {
    saveModel("gpt-5.4-mini");
    saveModel("gpt-5.5-pro");
    expect(loadModel()).toBe("gpt-5.5-pro");
  });
});

// ------------------------------------------------------------------
// runAiAction — request shape: URL and method
// ------------------------------------------------------------------

describe("runAiAction — URL and method", () => {
  it("calls the Responses API URL", async () => {
    const mockFetch = vi.fn().mockResolvedValue(makeOkResponseOutputText("ok"));
    await runAiAction(baseParams({ fetchImpl: mockFetch }));
    const [url] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(OPENAI_RESPONSES_API_URL);
  });

  it("uses POST method", async () => {
    const mockFetch = vi.fn().mockResolvedValue(makeOkResponseOutputText("ok"));
    await runAiAction(baseParams({ fetchImpl: mockFetch }));
    const [, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(init.method).toBe("POST");
  });
});

// ------------------------------------------------------------------
// runAiAction — request shape: headers
// ------------------------------------------------------------------

describe("runAiAction — headers", () => {
  it("sends Authorization: Bearer <key>", async () => {
    const mockFetch = vi.fn().mockResolvedValue(makeOkResponseOutputText("ok"));
    await runAiAction(baseParams({ apiKey: "sk-my-key", fetchImpl: mockFetch }));
    const [, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    expect(headers["authorization"]).toBe("Bearer sk-my-key");
  });

  it("sends Content-Type: application/json", async () => {
    const mockFetch = vi.fn().mockResolvedValue(makeOkResponseOutputText("ok"));
    await runAiAction(baseParams({ fetchImpl: mockFetch }));
    const [, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    expect(headers["content-type"]).toBe("application/json");
  });

  it("does NOT send x-api-key header", async () => {
    const mockFetch = vi.fn().mockResolvedValue(makeOkResponseOutputText("ok"));
    await runAiAction(baseParams({ fetchImpl: mockFetch }));
    const [, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    expect(headers["x-api-key"]).toBeUndefined();
  });
});

// ------------------------------------------------------------------
// runAiAction — request body: model
// ------------------------------------------------------------------

describe("runAiAction — body: model", () => {
  it("puts the chosen model in the request body", async () => {
    const mockFetch = vi.fn().mockResolvedValue(makeOkResponseOutputText("ok"));
    await runAiAction(baseParams({ model: "gpt-5.4-mini", fetchImpl: mockFetch }));
    const [, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string) as { model: string };
    expect(body.model).toBe("gpt-5.4-mini");
  });

  it("uses DEFAULT_MODEL when model is not overridden", async () => {
    const mockFetch = vi.fn().mockResolvedValue(makeOkResponseOutputText("ok"));
    await runAiAction(baseParams({ model: DEFAULT_MODEL, fetchImpl: mockFetch }));
    const [, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string) as { model: string };
    expect(body.model).toBe(DEFAULT_MODEL);
  });
});

// ------------------------------------------------------------------
// runAiAction — request body: tools (web_search)
// ------------------------------------------------------------------

type BodyWithTools = { tools?: Array<{ type: string }> };

describe("runAiAction — body: web_search tool", () => {
  it("includes web_search tool when source is 'web'", async () => {
    const mockFetch = vi.fn().mockResolvedValue(makeOkResponseOutputText("ok"));
    await runAiAction(baseParams({ source: "web", windowText: "", fetchImpl: mockFetch }));
    const [, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string) as BodyWithTools;
    expect(body.tools).toBeDefined();
    expect(body.tools!.some((t) => t.type === "web_search")).toBe(true);
  });

  it("includes web_search tool when source is 'both'", async () => {
    const mockFetch = vi.fn().mockResolvedValue(makeOkResponseOutputText("ok"));
    await runAiAction(
      baseParams({ source: "both", windowText: "some book text", fetchImpl: mockFetch })
    );
    const [, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string) as BodyWithTools;
    expect(body.tools).toBeDefined();
    expect(body.tools!.some((t) => t.type === "web_search")).toBe(true);
  });

  it("does NOT include web_search tool when source is 'book'", async () => {
    const mockFetch = vi.fn().mockResolvedValue(makeOkResponseOutputText("ok"));
    await runAiAction(baseParams({ source: "book", fetchImpl: mockFetch }));
    const [, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string) as BodyWithTools;
    // Either tools is absent OR it doesn't contain web_search
    const hasWebSearch = body.tools?.some((t) => t.type === "web_search") ?? false;
    expect(hasWebSearch).toBe(false);
  });
});

// ------------------------------------------------------------------
// runAiAction — request body: windowText (book context)
// ------------------------------------------------------------------

type BodyWithInput = { input: string };

describe("runAiAction — body: window text (book context)", () => {
  it("includes windowText in input for source='book'", async () => {
    const windowText = "The extracted book passage here.";
    const mockFetch = vi.fn().mockResolvedValue(makeOkResponseOutputText("ok"));
    await runAiAction(baseParams({ source: "book", windowText, fetchImpl: mockFetch }));
    const [, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string) as BodyWithInput;
    expect(body.input).toContain(windowText);
  });

  it("includes windowText in input for source='both'", async () => {
    const windowText = "Important book passage.";
    const mockFetch = vi.fn().mockResolvedValue(makeOkResponseOutputText("ok"));
    await runAiAction(baseParams({ source: "both", windowText, fetchImpl: mockFetch }));
    const [, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string) as BodyWithInput;
    expect(body.input).toContain(windowText);
  });

  it("does NOT include windowText in input for source='web'", async () => {
    const windowText = "Some book passage that should NOT appear.";
    const mockFetch = vi.fn().mockResolvedValue(makeOkResponseOutputText("ok"));
    await runAiAction(
      baseParams({ source: "web", windowText, fetchImpl: mockFetch })
    );
    const [, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string) as BodyWithInput;
    expect(body.input).not.toContain(windowText);
  });

  it("includes the instruction in input", async () => {
    const mockFetch = vi.fn().mockResolvedValue(makeOkResponseOutputText("ok"));
    await runAiAction(
      baseParams({ instruction: "Summarize this carefully.", fetchImpl: mockFetch })
    );
    const [, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string) as BodyWithInput;
    expect(body.input).toContain("Summarize this carefully.");
  });
});

// ------------------------------------------------------------------
// runAiAction — response parsing
// ------------------------------------------------------------------

describe("runAiAction — response parsing", () => {
  it("returns output_text when present", async () => {
    const expected = "A concise summary of the passage.";
    const mockFetch = vi
      .fn()
      .mockResolvedValue(makeOkResponseOutputText(expected));
    const result = await runAiAction(baseParams({ fetchImpl: mockFetch }));
    expect(result).toBe(expected);
  });

  it("falls back to output[].content[].text when output_text is absent", async () => {
    const expected = "Fallback parsed text from output array.";
    const mockFetch = vi
      .fn()
      .mockResolvedValue(makeOkResponseOutputArray(expected));
    const result = await runAiAction(baseParams({ fetchImpl: mockFetch }));
    expect(result).toBe(expected);
  });
});

// ------------------------------------------------------------------
// buildInput — source-span citation instructions
// ------------------------------------------------------------------

describe("buildInput — citation instruction (book source)", () => {
  it("does NOT ask the model to quote a begin/end book span for source='book'", async () => {
    // The unreliable "Based on this part of the book: <first> … <last>" span was
    // removed; which pages were used is shown via on-page colour marks instead.
    const mockFetch = vi.fn().mockResolvedValue(makeOkResponseOutputText("ok"));
    await runAiAction(
      baseParams({ source: "book", windowText: "Some passage.", fetchImpl: mockFetch })
    );
    const [, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string) as BodyWithInput;
    expect(body.input).not.toContain("Based on this part of the book");
    expect(body.input).not.toContain("web source");
  });

  it("input instructs model to cite web source(s) when source='web'", async () => {
    const mockFetch = vi.fn().mockResolvedValue(makeOkResponseOutputText("ok"));
    await runAiAction(
      baseParams({ source: "web", windowText: "", fetchImpl: mockFetch })
    );
    const [, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string) as BodyWithInput;
    // For web-only, the prompt must instruct web-source citation.
    expect(body.input).toContain("web source");
  });

  it("cites web sources (but not a book span) when source='both'", async () => {
    const mockFetch = vi.fn().mockResolvedValue(makeOkResponseOutputText("ok"));
    await runAiAction(
      baseParams({ source: "both", windowText: "Book passage.", fetchImpl: mockFetch })
    );
    const [, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string) as BodyWithInput;
    expect(body.input).not.toContain("Based on this part of the book");
    expect(body.input).toContain("web source");
    expect(body.input).toContain("Book passage.");
  });

  it("book-source input still contains the windowText passage", async () => {
    const windowText = "The specific extracted passage.";
    const mockFetch = vi.fn().mockResolvedValue(makeOkResponseOutputText("ok"));
    await runAiAction(
      baseParams({ source: "book", windowText, fetchImpl: mockFetch })
    );
    const [, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string) as BodyWithInput;
    expect(body.input).toContain(windowText);
  });
});

// ------------------------------------------------------------------
// runAiAction — error handling
// ------------------------------------------------------------------

describe("runAiAction — error handling", () => {
  it("throws MissingApiKeyError when apiKey is empty string", async () => {
    await expect(
      runAiAction(baseParams({ apiKey: "", fetchImpl: vi.fn() }))
    ).rejects.toThrow(MissingApiKeyError);
  });

  it("throws MissingApiKeyError when apiKey is only whitespace", async () => {
    await expect(
      runAiAction(baseParams({ apiKey: "   ", fetchImpl: vi.fn() }))
    ).rejects.toThrow(MissingApiKeyError);
  });

  it("does NOT call fetch when apiKey is missing", async () => {
    const mockFetch = vi.fn();
    await expect(
      runAiAction(baseParams({ apiKey: "", fetchImpl: mockFetch }))
    ).rejects.toThrow(MissingApiKeyError);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("throws LlmApiError on a 401 response", async () => {
    const mockFetch = vi
      .fn()
      .mockResolvedValue(makeErrorResponse(401, "Invalid API key"));
    await expect(
      runAiAction(baseParams({ fetchImpl: mockFetch }))
    ).rejects.toThrow(LlmApiError);
  });

  it("LlmApiError carries the correct status code on 401", async () => {
    const mockFetch = vi
      .fn()
      .mockResolvedValue(makeErrorResponse(401, "Invalid API key"));

    let caught: LlmApiError | null = null;
    try {
      await runAiAction(baseParams({ fetchImpl: mockFetch }));
    } catch (e) {
      if (e instanceof LlmApiError) caught = e;
    }

    expect(caught).not.toBeNull();
    expect(caught!.status).toBe(401);
  });

  it("throws LlmApiError on a 429 rate-limit response", async () => {
    const mockFetch = vi
      .fn()
      .mockResolvedValue(makeErrorResponse(429, "Rate limit exceeded"));
    await expect(
      runAiAction(baseParams({ fetchImpl: mockFetch }))
    ).rejects.toThrow(LlmApiError);
  });
});
