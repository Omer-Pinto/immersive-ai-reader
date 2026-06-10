"""LLM adapter (server-side) — OpenAI Responses API.

The OpenAI API key lives ONLY on the server (read from the OPENAI_API_KEY
environment variable). The browser never sees it: the frontend posts to
`/ai`, this module talks to OpenAI, and only the resulting text comes back.
This replaces the earlier browser-direct call that inlined the key into the
client bundle (ADR-0006 superseded by ADR-0011).

Pure helpers (build_input / build_request_body / parse_output_text) are kept
separate from the HTTP call so they are unit-testable without a network.
"""

from __future__ import annotations

from typing import Any, Literal

OPENAI_RESPONSES_API_URL = "https://api.openai.com/v1/responses"

AiMode = Literal["summarize", "ask"]
AiSource = Literal["book", "web", "both"]

# ---------------------------------------------------------------------------
# Prompt building (ported verbatim from the old frontend src/core/llm.ts)
# ---------------------------------------------------------------------------

CITE_WEB_INSTRUCTION = (
    "Also note the web source(s) you used (URLs or titles from search results) "
    "at the end of your response."
)

CITE_WEB_ONLY_INSTRUCTION = (
    "Begin your response by noting the web source(s) you used "
    "(URLs or titles from search results). Then give your answer."
)


def build_input(mode: AiMode, instruction: str, window_text: str, source: AiSource) -> str:
    """Build the Responses API `input` string from mode + source + window text."""
    include_book_text = source in ("book", "both")
    include_web_citation = source in ("web", "both")
    body_label = "PASSAGE" if mode == "summarize" else "CONTEXT FROM THE BOOK"

    if include_book_text:
        citation_block = f"{CITE_WEB_INSTRUCTION}\n\n" if include_web_citation else ""
        return f"{instruction}\n\n{citation_block}{body_label}:\n{window_text}"

    # Web-only: web_search supplies the context.
    return f"{instruction}\n\n{CITE_WEB_ONLY_INSTRUCTION}"


def build_request_body(model: str, input_text: str, source: AiSource) -> dict[str, Any]:
    """Build the Responses API request body; web/both add the web_search tool."""
    body: dict[str, Any] = {"model": model, "input": input_text}
    if source in ("web", "both"):
        body["tools"] = [{"type": "web_search"}]
    return body


def parse_output_text(data: dict[str, Any]) -> str | None:
    """Extract the text: prefer output_text, else walk output[]."""
    text = data.get("output_text")
    if isinstance(text, str) and text:
        return text
    for item in data.get("output", []) or []:
        if item.get("type") == "message":
            for part in item.get("content", []) or []:
                if part.get("type") == "output_text" and part.get("text"):
                    return part["text"]
    return None
