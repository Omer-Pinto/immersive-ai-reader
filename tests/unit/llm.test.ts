/**
 * Unit tests for the AI Companion's client (src/core/llm.ts): the request it
 * sends for a first question and for a follow-up, the errors it tells apart,
 * and what the browser remembers of a conversation.
 */
import { beforeEach, describe, expect, it } from "vitest";
import {
  runAiAction,
  loadAiStatus,
  loadConversation,
  saveConversation,
  clearConversation,
  loadModel,
  saveModel,
  LlmApiError,
  SessionGoneError,
  MAX_SHOWN_TURNS,
  type Conversation,
} from "../../src/core/llm.js";

interface Call { url: string; body: Record<string, unknown> }

function fakeFetch(status: number, json: unknown, calls: Call[] = []): typeof fetch {
  return (async (url: unknown, init?: RequestInit) => {
    calls.push({ url: String(url), body: init?.body ? JSON.parse(String(init.body)) : {} });
    return new Response(JSON.stringify(json), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}

const ANSWER = { text: "An answer.", session_id: "abc-123", model_used: "claude-sonnet-5-5", resume_command: "cd /x && claude --resume abc-123" };

// A small in-memory localStorage: the unit tests run in Node.
beforeEach(() => {
  const store = new Map<string, string>();
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  };
});

describe("runAiAction", () => {
  it("starts a conversation: sends the passage and no session", async () => {
    const calls: Call[] = [];
    const answer = await runAiAction({ mode: "ask", instruction: "What is X?", windowText: "BODY", model: "sonnet", fetchImpl: fakeFetch(200, ANSWER, calls) });
    expect(calls[0]!.url).toBe("/api/ai");
    expect(calls[0]!.body).toEqual({ mode: "ask", instruction: "What is X?", window_text: "BODY", model: "sonnet", session_id: "", same_window: false });
    expect(answer).toEqual({ text: "An answer.", sessionId: "abc-123", modelUsed: "claude-sonnet-5-5", resumeCommand: "cd /x && claude --resume abc-123" });
  });

  it("continues a conversation on the same passage without sending the passage again", async () => {
    const calls: Call[] = [];
    await runAiAction({ mode: "ask", instruction: "And why?", windowText: "BODY", model: "opus", sessionId: "abc-123", sameWindow: true, fetchImpl: fakeFetch(200, ANSWER, calls) });
    expect(calls[0]!.body).toMatchObject({ session_id: "abc-123", same_window: true, window_text: "", model: "opus" });
  });

  it("continues a conversation on a new passage with that passage", async () => {
    const calls: Call[] = [];
    await runAiAction({ mode: "summarize", instruction: "Summarise.", windowText: "OTHER", model: "sonnet", sessionId: "abc-123", sameWindow: false, fetchImpl: fakeFetch(200, ANSWER, calls) });
    expect(calls[0]!.body).toMatchObject({ session_id: "abc-123", same_window: false, window_text: "OTHER" });
  });

  it("a new conversation always carries its passage, whatever sameWindow says", async () => {
    const calls: Call[] = [];
    await runAiAction({ mode: "ask", instruction: "Q", windowText: "BODY", model: "sonnet", sameWindow: true, fetchImpl: fakeFetch(200, ANSWER, calls) });
    expect(calls[0]!.body).toMatchObject({ window_text: "BODY", same_window: false });
  });

  it("tells a conversation that is gone (410) from other failures", async () => {
    const gone = runAiAction({ mode: "ask", instruction: "Q", windowText: "B", model: "sonnet", sessionId: "abc", fetchImpl: fakeFetch(410, { detail: "Clear it to start a new one." }) });
    await expect(gone).rejects.toBeInstanceOf(SessionGoneError);
    const failed = runAiAction({ mode: "ask", instruction: "Q", windowText: "B", model: "sonnet", fetchImpl: fakeFetch(502, { detail: "Not logged in" }) });
    await expect(failed).rejects.toMatchObject({ name: "LlmApiError", status: 502 });
    await expect(failed).rejects.toBeInstanceOf(LlmApiError);
  });

  it("refuses an answer with no text", async () => {
    await expect(runAiAction({ mode: "ask", instruction: "Q", windowText: "B", model: "sonnet", fetchImpl: fakeFetch(200, { text: "", session_id: "abc" }) })).rejects.toThrow(/no answer/);
  });
});

describe("loadAiStatus", () => {
  it("gives readiness, the models and the default", async () => {
    const status = await loadAiStatus(fakeFetch(200, { ready: true, models: [{ id: "sonnet", name: "Sonnet" }], default_model: "sonnet" }));
    expect(status).toEqual({ ready: true, models: [{ id: "sonnet", name: "Sonnet" }], defaultModel: "sonnet" });
  });

  it("counts a backend that fails as not ready", async () => {
    expect((await loadAiStatus(fakeFetch(500, {}))).ready).toBe(false);
    const broken = (async () => { throw new Error("offline"); }) as unknown as typeof fetch;
    expect(await loadAiStatus(broken)).toEqual({ ready: false, models: [], defaultModel: "" });
  });
});

describe("what the browser remembers", () => {
  const conversation: Conversation = { sessionId: "abc", resumeCommand: "cd /x && claude --resume abc", turns: [{ ask: "Q", answer: "A" }], lastWindow: "BODY" };

  it("keeps one conversation per book, until cleared", () => {
    saveConversation("1", conversation);
    expect(loadConversation("1")).toEqual(conversation);
    expect(loadConversation("2")).toBeNull();
    clearConversation("1");
    expect(loadConversation("1")).toBeNull();
  });

  it("shows only the latest turns of a long conversation", () => {
    const turns = Array.from({ length: MAX_SHOWN_TURNS + 5 }, (_, i) => ({ ask: `Q${i}`, answer: `A${i}` }));
    saveConversation("1", { ...conversation, turns });
    const kept = loadConversation("1")!.turns;
    expect(kept).toHaveLength(MAX_SHOWN_TURNS);
    expect(kept.at(-1)).toEqual({ ask: `Q${MAX_SHOWN_TURNS + 4}`, answer: `A${MAX_SHOWN_TURNS + 4}` });
  });

  it("ignores what it cannot read", () => {
    localStorage.setItem("companion_conversation_1", "{not json");
    expect(loadConversation("1")).toBeNull();
    localStorage.setItem("companion_conversation_1", JSON.stringify({ turns: [] }));
    expect(loadConversation("1")).toBeNull();
  });

  it("remembers the chosen model", () => {
    expect(loadModel()).toBeNull();
    saveModel("opus");
    expect(loadModel()).toBe("opus");
  });
});
