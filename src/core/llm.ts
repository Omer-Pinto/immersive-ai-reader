/**
 * LLM adapter — thin wrapper around the OpenAI Responses API.
 *
 * Single entry-point: runAiAction({ mode, instruction, windowText, source,
 *   model, apiKey, fetchImpl }) => Promise<string>.
 *
 * Design decisions:
 *   - Per ADR-0006: BYO OpenAI key, cloud model, direct browser call allowed.
 *   - Per ADR-0003: zero LLM calls until reader triggers an action.
 *   - Endpoint: POST https://api.openai.com/v1/responses (Responses API).
 *   - Web/Both sources include { type: "web_search" } in tools[].
 *   - Book/Both sources include the position-local window text in input.
 *   - Response parsing: prefer output_text; else walk output[].
 *   - DOM-free and unit-testable by injecting fetchImpl.
 */

// ------------------------------------------------------------------
// Constants
// ------------------------------------------------------------------

export const OPENAI_RESPONSES_API_URL = "https://api.openai.com/v1/responses";
export const DEFAULT_MODEL = "gpt-5.5";

// ------------------------------------------------------------------
// Public types
// ------------------------------------------------------------------

/** Grounding source for the AI action. */
export type AiSource = "book" | "web" | "both";

/** Mode of the AI action. */
export type AiMode = "summarize" | "ask";

/**
 * Parameters for runAiAction — the single public entry-point.
 *
 * All fields are explicit (no hidden globals) so the function is
 * deterministic and unit-testable in Node via fetchImpl injection.
 */
export interface AiActionParams {
  /** Summarize or Ask mode. */
  mode: AiMode;
  /**
   * Human-readable instruction / question that goes into the prompt.
   * For Summarize, this is the summarize directive.
   * For Ask, this is the user's free-text question.
   */
  instruction: string;
  /**
   * Extracted position-local window text from the Document.
   * Required for source='book' | 'both'. Ignored for source='web'.
   */
  windowText: string;
  /** Grounding source: book, web, or both. */
  source: AiSource;
  /** Model identifier (e.g. "gpt-5.5"). */
  model: string;
  /** The reader's OpenAI API key. */
  apiKey: string;
  /**
   * Override the fetch implementation. Defaults to globalThis.fetch.
   * Injected by unit tests to mock network calls.
   */
  fetchImpl?: typeof fetch;
}

/** Thrown when no API key is available. */
export class MissingApiKeyError extends Error {
  constructor() {
    super(
      "No OpenAI API key set. Add VITE_OPENAI_API_KEY to your .env file and restart the dev server."
    );
    this.name = "MissingApiKeyError";
  }
}

/** Thrown when the OpenAI API returns a non-2xx status. */
export class LlmApiError extends Error {
  constructor(
    public readonly status: number,
    message: string
  ) {
    super(`OpenAI API error ${status}: ${message}`);
    this.name = "LlmApiError";
  }
}

// ------------------------------------------------------------------
// Responses API request / response shapes (minimal)
// ------------------------------------------------------------------

interface WebSearchTool {
  type: "web_search";
}

interface ResponsesApiRequest {
  model: string;
  input: string;
  tools?: WebSearchTool[];
}

/**
 * OpenAI Responses API response shape.
 * The convenience field output_text is present on most text completions.
 * When absent, walk output[] to find the message content.
 */
interface ResponsesApiResponse {
  /** Convenience field — present when the response has a single text output. */
  output_text?: string;
  /** Structured output array — fallback when output_text is absent. */
  output?: Array<{
    type: string;
    content?: Array<{
      type: string;
      text?: string;
    }>;
  }>;
}

// ------------------------------------------------------------------
// Public API
// ------------------------------------------------------------------

/**
 * Execute an AI action (summarize or ask) using the OpenAI Responses API.
 *
 * - source='book': sends windowText + instruction, no tools.
 * - source='web':  sends instruction only (no book text), includes web_search tool.
 * - source='both': sends windowText + instruction, includes web_search tool.
 *
 * @throws MissingApiKeyError if apiKey is empty/blank.
 * @throws LlmApiError on a non-2xx API response.
 */
export async function runAiAction(params: AiActionParams): Promise<string> {
  const { mode, instruction, windowText, source, model, apiKey } = params;
  const fetchImpl = params.fetchImpl ?? globalThis.fetch;

  if (!apiKey || apiKey.trim() === "") {
    throw new MissingApiKeyError();
  }

  // Build the input string based on mode and source.
  const input = buildInput({ mode, instruction, windowText, source });

  // Include web_search tool for web / both sources.
  const tools: WebSearchTool[] | undefined =
    source === "web" || source === "both"
      ? [{ type: "web_search" }]
      : undefined;

  const requestBody: ResponsesApiRequest = {
    model,
    input,
    ...(tools !== undefined ? { tools } : {}),
  };

  const response = await fetchImpl(OPENAI_RESPONSES_API_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(requestBody),
  });

  if (!response.ok) {
    let errorMessage = response.statusText;
    try {
      const errBody = (await response.json()) as { error?: { message?: string } };
      if (errBody.error?.message) errorMessage = errBody.error.message;
    } catch {
      // ignore JSON parse failure — use statusText
    }
    throw new LlmApiError(response.status, errorMessage);
  }

  const data = (await response.json()) as ResponsesApiResponse;

  // Prefer the convenience output_text field.
  if (data.output_text) {
    return data.output_text;
  }

  // Fallback: walk output[] for the first message's text content.
  if (data.output) {
    for (const item of data.output) {
      if (item.type === "message" && item.content) {
        for (const part of item.content) {
          if (part.type === "output_text" && part.text) {
            return part.text;
          }
        }
      }
    }
  }

  throw new Error("OpenAI Responses API returned no parseable text content.");
}

// ------------------------------------------------------------------
// Key / model management
// ------------------------------------------------------------------

const LS_MODEL = "openai_model";

/**
 * Read the OpenAI API key from the Vite-inlined environment variable.
 * The key must be set in `.env` as VITE_OPENAI_API_KEY before starting
 * the dev server (or at build time for production bundles).
 */
export function loadApiKey(): string {
  return (import.meta.env["VITE_OPENAI_API_KEY"] ?? "").trim();
}

/** Persist the chosen model name to localStorage. */
export function saveModel(model: string): void {
  localStorage.setItem(LS_MODEL, model);
}

/** Retrieve the stored model name, or DEFAULT_MODEL if not set. */
export function loadModel(): string {
  return localStorage.getItem(LS_MODEL) ?? DEFAULT_MODEL;
}

// ------------------------------------------------------------------
// Internal helpers
// ------------------------------------------------------------------

/**
 * Citation instruction snippets injected into prompts.
 *
 * We deliberately do NOT ask the model to quote the first/last words of the
 * book passage. That "begin … end text" span was unreliable (e.g. it returned
 * a running chapter title as the "ending text") and cluttered the answer. The
 * reader now sees which pages/selection were used via the on-page colour marks
 * (orange page band / teal selection), so the citation lives in the UI, not the
 * prose.
 *
 * WEB (or BOTH) sources: the model still notes the web source(s) it consulted,
 * since those can't be shown as on-page marks.
 */
const CITE_WEB_INSTRUCTION =
  `Also note the web source(s) you used (URLs or titles from search results) ` +
  `at the end of your response.`;

const CITE_WEB_ONLY_INSTRUCTION =
  `Begin your response by noting the web source(s) you used ` +
  `(URLs or titles from search results). Then give your answer.`;

function buildInput(opts: {
  mode: AiMode;
  instruction: string;
  windowText: string;
  source: AiSource;
}): string {
  const { mode, instruction, windowText, source } = opts;

  const includeBookText = source === "book" || source === "both";
  const includeWebCitation = source === "web" || source === "both";

  const bodyLabel = mode === "summarize" ? "PASSAGE" : "CONTEXT FROM THE BOOK";

  if (includeBookText) {
    // Book or Both: include the passage. Add a web-source citation line only
    // when web search is also in play.
    const citationBlock = includeWebCitation ? `${CITE_WEB_INSTRUCTION}\n\n` : "";
    return `${instruction}\n\n${citationBlock}${bodyLabel}:\n${windowText}`;
  }

  // Web-only: instruct web-source citation, let web_search supply context.
  return `${instruction}\n\n${CITE_WEB_ONLY_INSTRUCTION}`;
}
