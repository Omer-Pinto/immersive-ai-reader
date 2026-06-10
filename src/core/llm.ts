/**
 * LLM adapter — thin client for the backend AI proxy.
 *
 * The OpenAI key NEVER lives in the browser. The frontend posts to the local
 * backend (`/api/ai`), which holds OPENAI_API_KEY server-side and talks to
 * OpenAI (see backend/app/ai.py). This replaces the earlier browser-direct
 * call that inlined the key into the bundle (ADR-0006 → ADR-0011).
 *
 * Single entry-point: runAiAction({ mode, instruction, windowText, source,
 *   model, fetchImpl }) => Promise<string>.
 *   - Per ADR-0003: zero AI calls until the reader triggers an action.
 *   - DOM-free and unit-testable by injecting fetchImpl.
 */

// ------------------------------------------------------------------
// Constants
// ------------------------------------------------------------------

export const AI_ENDPOINT = "/api/ai";
export const AI_STATUS_ENDPOINT = "/api/ai/status";
export const DEFAULT_MODEL = "gpt-5.4-nano";

// ------------------------------------------------------------------
// Public types
// ------------------------------------------------------------------

/** Grounding source for the AI action. */
export type AiSource = "book" | "web" | "both";

/** Mode of the AI action. */
export type AiMode = "summarize" | "ask";

export interface AiActionParams {
  /** Summarize or Ask mode. */
  mode: AiMode;
  /** Summarise directive (summarize) or the user's question (ask). */
  instruction: string;
  /** Extracted position-local window text. Required for book/both; ignored for web. */
  windowText: string;
  /** Grounding source: book, web, or both. */
  source: AiSource;
  /** Model identifier (e.g. "gpt-5.4-nano"). */
  model: string;
  /** Override fetch (defaults to globalThis.fetch); injected by unit tests. */
  fetchImpl?: typeof fetch;
}

/** Thrown when the server has no OpenAI key configured (HTTP 503). */
export class MissingApiKeyError extends Error {
  constructor() {
    super(
      "No OpenAI API key configured on the server. Set OPENAI_API_KEY and restart the backend."
    );
    this.name = "MissingApiKeyError";
  }
}

/** Thrown when the backend/OpenAI returns a non-2xx status. */
export class LlmApiError extends Error {
  constructor(
    public readonly status: number,
    message: string
  ) {
    super(`AI request failed (${status}): ${message}`);
    this.name = "LlmApiError";
  }
}

interface AiResponseBody {
  text?: string;
}

// ------------------------------------------------------------------
// Public API
// ------------------------------------------------------------------

/**
 * Execute an AI action (summarize or ask) via the backend AI proxy.
 *
 * @throws MissingApiKeyError when the server has no key (503).
 * @throws LlmApiError on any other non-2xx response.
 */
export async function runAiAction(params: AiActionParams): Promise<string> {
  const { mode, instruction, windowText, source, model } = params;
  const fetchImpl = params.fetchImpl ?? globalThis.fetch;

  const response = await fetchImpl(AI_ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      mode,
      instruction,
      window_text: windowText,
      source,
      model,
    }),
  });

  if (!response.ok) {
    if (response.status === 503) throw new MissingApiKeyError();
    let message = response.statusText;
    try {
      const errBody = (await response.json()) as { detail?: string };
      if (errBody.detail) message = errBody.detail;
    } catch {
      // ignore JSON parse failure — use statusText
    }
    throw new LlmApiError(response.status, message);
  }

  const data = (await response.json()) as AiResponseBody;
  if (typeof data.text === "string" && data.text.length > 0) {
    return data.text;
  }
  throw new Error("AI proxy returned no text content.");
}

// ------------------------------------------------------------------
// Key status + model management
// ------------------------------------------------------------------

const LS_MODEL = "openai_model";

/**
 * Ask the backend whether an OpenAI key is configured (for the panel's status
 * line). The key value itself is never sent to the browser — only this boolean.
 */
export async function loadKeyStatus(fetchImpl: typeof fetch = globalThis.fetch): Promise<boolean> {
  try {
    const res = await fetchImpl(AI_STATUS_ENDPOINT);
    if (!res.ok) return false;
    const body = (await res.json()) as { has_key?: boolean };
    return body.has_key === true;
  } catch {
    return false;
  }
}

/** Persist the chosen model name to localStorage. */
export function saveModel(model: string): void {
  localStorage.setItem(LS_MODEL, model);
}

/** Retrieve the stored model name, or DEFAULT_MODEL if not set. */
export function loadModel(): string {
  return localStorage.getItem(LS_MODEL) ?? DEFAULT_MODEL;
}
