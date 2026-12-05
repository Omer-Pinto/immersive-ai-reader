/**
 * LLM adapter — thin client for the backend's AI Companion (ADR-0012).
 *
 * The Companion's model is a Claude Code session on the Mac that runs the
 * backend (see backend/app/ai.py). The first question starts a session; each
 * later one carries its `sessionId` and continues it, so the model remembers
 * the conversation. No key lives anywhere in the app: Claude Code's own login
 * is used.
 *
 *   - Per ADR-0003: zero AI calls until the reader triggers an action.
 *   - DOM-free and unit-testable by injecting fetchImpl.
 */

export const AI_ENDPOINT = "/api/ai";
export const AI_STATUS_ENDPOINT = "/api/ai/status";

/** Mode of the AI action. */
export type AiMode = "summarize" | "ask";

export interface AiModel {
  /** What is sent to the backend (a Claude Code model alias). */
  id: string;
  /** What the reader sees. */
  name: string;
}

export interface AiStatus {
  /** Claude Code is installed and signed in on the backend's Mac. */
  ready: boolean;
  models: AiModel[];
  defaultModel: string;
}

export interface AiActionParams {
  mode: AiMode;
  /** Summarise directive (summarize) or the reader's question (ask). */
  instruction: string;
  /** The passage. Ignored by the backend when `sameWindow` continues a session. */
  windowText: string;
  model: string;
  /** The conversation to continue; omit to start a new one. */
  sessionId?: string | undefined;
  /** The passage is the one the previous question carried: it is not sent again. */
  sameWindow?: boolean;
  /** Override fetch (defaults to globalThis.fetch); injected by unit tests. */
  fetchImpl?: typeof fetch;
}

export interface AiAnswer {
  text: string;
  sessionId: string;
  /** Full name of the model that answered. */
  modelUsed: string;
  /** What to type in a terminal to continue this conversation there. */
  resumeCommand: string;
}

/** Thrown when the conversation to continue no longer exists (HTTP 410). */
export class SessionGoneError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SessionGoneError";
  }
}

/** Thrown when the backend / Claude Code returns a non-2xx status. */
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
  session_id?: string;
  model_used?: string;
  resume_command?: string;
}

/**
 * Ask the Companion one question (or for a summary).
 *
 * @throws SessionGoneError when `sessionId` is no longer on the Mac (410).
 * @throws LlmApiError on any other non-2xx response.
 */
export async function runAiAction(params: AiActionParams): Promise<AiAnswer> {
  const { mode, instruction, windowText, model, sessionId, sameWindow } = params;
  const fetchImpl = params.fetchImpl ?? globalThis.fetch;
  const continuing = Boolean(sessionId);

  const response = await fetchImpl(AI_ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      mode,
      instruction,
      // A passage the conversation already holds is not uploaded again.
      window_text: continuing && sameWindow ? "" : windowText,
      model,
      session_id: sessionId ?? "",
      same_window: continuing && Boolean(sameWindow),
    }),
  });

  if (!response.ok) {
    let message = response.statusText;
    try {
      const errBody = (await response.json()) as { detail?: unknown };
      if (typeof errBody.detail === "string") message = errBody.detail;
    } catch {
      // ignore JSON parse failure — use statusText
    }
    if (response.status === 410) throw new SessionGoneError(message);
    throw new LlmApiError(response.status, message);
  }

  const data = (await response.json()) as AiResponseBody;
  if (typeof data.text === "string" && data.text.length > 0 && data.session_id) {
    return {
      text: data.text,
      sessionId: data.session_id,
      modelUsed: data.model_used ?? model,
      resumeCommand: data.resume_command ?? "",
    };
  }
  throw new Error("The AI Companion returned no answer.");
}

/**
 * Ask the backend whether Claude Code is ready, and which models to offer.
 * A backend that cannot be reached counts as not ready, with no models.
 */
export async function loadAiStatus(fetchImpl: typeof fetch = globalThis.fetch): Promise<AiStatus> {
  try {
    const res = await fetchImpl(AI_STATUS_ENDPOINT);
    if (!res.ok) return { ready: false, models: [], defaultModel: "" };
    const body = (await res.json()) as { ready?: boolean; models?: AiModel[]; default_model?: string };
    return {
      ready: body.ready === true,
      models: Array.isArray(body.models) ? body.models : [],
      defaultModel: body.default_model ?? "",
    };
  } catch {
    return { ready: false, models: [], defaultModel: "" };
  }
}

// ------------------------------------------------------------------
// What the browser remembers: the chosen model, and one conversation per book
// ------------------------------------------------------------------

const LS_MODEL = "companion_model";
const LS_CONVERSATION = "companion_conversation_";
/** The thread shown in the panel keeps this many turns; the session itself remembers all. */
export const MAX_SHOWN_TURNS = 40;

export function saveModel(model: string): void {
  try { localStorage.setItem(LS_MODEL, model); } catch { /* storage blocked */ }
}

/** The stored model id, or null when none was chosen yet. */
export function loadModel(): string | null {
  try { return localStorage.getItem(LS_MODEL); } catch { return null; }
}

export interface Turn {
  /** What the reader asked, as shown ("Summarise pages 3–5", or the question). */
  ask: string;
  answer: string;
}

/** One conversation with the Companion: a Claude Code session and what was said in it. */
export interface Conversation {
  sessionId: string;
  resumeCommand: string;
  turns: Turn[];
  /** The passage the last question carried, to tell a follow-up on the same passage. */
  lastWindow: string;
}

/** `bookKey`: the Library book's id, or "local" for a file opened outside the Library. */
export function loadConversation(bookKey: string): Conversation | null {
  try {
    const raw = localStorage.getItem(LS_CONVERSATION + bookKey);
    if (!raw) return null;
    const c = JSON.parse(raw) as Partial<Conversation>;
    if (typeof c.sessionId !== "string" || !c.sessionId || !Array.isArray(c.turns)) return null;
    return { sessionId: c.sessionId, resumeCommand: c.resumeCommand ?? "", turns: c.turns, lastWindow: c.lastWindow ?? "" };
  } catch {
    return null;
  }
}

export function saveConversation(bookKey: string, c: Conversation): void {
  const kept: Conversation = { ...c, turns: c.turns.slice(-MAX_SHOWN_TURNS) };
  try {
    localStorage.setItem(LS_CONVERSATION + bookKey, JSON.stringify(kept));
  } catch {
    // Storage full (a long passage is kept to spot follow-ups): keep all but the passage.
    try { localStorage.setItem(LS_CONVERSATION + bookKey, JSON.stringify({ ...kept, lastWindow: "" })); } catch { /* storage blocked */ }
  }
}

export function clearConversation(bookKey: string): void {
  try { localStorage.removeItem(LS_CONVERSATION + bookKey); } catch { /* storage blocked */ }
}
