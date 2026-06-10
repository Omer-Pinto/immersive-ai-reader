"""Tests for the server-side AI proxy (key stays server-side, ADR-0011).

Covers the pure prompt-building helpers and the /ai + /ai/status endpoints
with a mocked OpenAI call (no network, no key needed).
"""

from __future__ import annotations

import sqlite3
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from app.ai import build_input, build_request_body, parse_output_text
from app.database import init_db
from app.main import create_app


# ---------------------------------------------------------------------------
# Pure helpers
# ---------------------------------------------------------------------------


def test_build_input_book_includes_passage_no_web_citation() -> None:
    out = build_input("summarize", "Summarise this.", "BODY TEXT", "book")
    assert "Summarise this." in out
    assert "PASSAGE:" in out
    assert "BODY TEXT" in out
    assert "web source" not in out


def test_build_input_ask_uses_context_label() -> None:
    out = build_input("ask", "What is X?", "BODY TEXT", "book")
    assert "CONTEXT FROM THE BOOK:" in out


def test_build_input_web_only_omits_passage_and_cites_web() -> None:
    out = build_input("ask", "What is X?", "SHOULD NOT APPEAR", "web")
    assert "SHOULD NOT APPEAR" not in out
    assert "web source" in out


def test_build_input_both_includes_passage_and_web_citation() -> None:
    out = build_input("ask", "Q", "BODY", "both")
    assert "BODY" in out
    assert "web source" in out


def test_build_request_body_tools_by_source() -> None:
    assert "tools" not in build_request_body("m", "i", "book")
    assert build_request_body("m", "i", "web")["tools"] == [{"type": "web_search"}]
    assert build_request_body("m", "i", "both")["tools"] == [{"type": "web_search"}]


def test_parse_output_text_prefers_output_text() -> None:
    assert parse_output_text({"output_text": "hi"}) == "hi"


def test_parse_output_text_falls_back_to_output_array() -> None:
    data = {"output": [{"type": "message", "content": [{"type": "output_text", "text": "fb"}]}]}
    assert parse_output_text(data) == "fb"


def test_parse_output_text_none_when_empty() -> None:
    assert parse_output_text({}) is None


# ---------------------------------------------------------------------------
# Endpoints
# ---------------------------------------------------------------------------


def _make_client(tmp_path: Path, key: str, captured: list[Any]) -> TestClient:
    conn = init_db(str(tmp_path / "lib.db"))

    def fake_post(body: dict[str, Any], api_key: str) -> tuple[int, dict[str, Any]]:
        captured.append({"body": body, "api_key": api_key})
        return 200, {"output_text": "MOCKED ANSWER"}

    app = create_app(
        get_db=lambda: conn,
        audio_cache_dir=str(tmp_path / "a"),
        books_dir=str(tmp_path / "b"),
        cover_cache_dir=str(tmp_path / "c"),
        openai_api_key=key,
        ai_post=fake_post,
    )
    return TestClient(app)


def test_status_reports_key_presence(tmp_path: Path) -> None:
    assert _make_client(tmp_path, "sk-x", []).get("/ai/status").json() == {"has_key": True}
    assert _make_client(tmp_path, "", []).get("/ai/status").json() == {"has_key": False}


def test_ai_book_action_sends_key_serverside_and_returns_text(tmp_path: Path) -> None:
    captured: list[Any] = []
    client = _make_client(tmp_path, "sk-secret", captured)
    res = client.post("/ai", json={
        "mode": "summarize", "instruction": "Summarise.", "window_text": "BODY",
        "source": "book", "model": "gpt-5.4-nano",
    })
    assert res.status_code == 200
    assert res.json() == {"text": "MOCKED ANSWER"}
    # The key was used server-side and the model + passage forwarded to OpenAI.
    assert captured[0]["api_key"] == "sk-secret"
    assert captured[0]["body"]["model"] == "gpt-5.4-nano"
    assert "BODY" in captured[0]["body"]["input"]
    assert "tools" not in captured[0]["body"]  # book → no web_search


def test_ai_503_when_no_key(tmp_path: Path) -> None:
    res = _make_client(tmp_path, "", []).post("/ai", json={
        "mode": "summarize", "instruction": "x", "window_text": "y",
        "source": "book", "model": "gpt-5.4-nano",
    })
    assert res.status_code == 503


def test_ai_propagates_upstream_error(tmp_path: Path) -> None:
    conn = init_db(str(tmp_path / "lib.db"))

    def fake_post(body, api_key):  # type: ignore[no-untyped-def]
        return 401, {"error": {"message": "Invalid API key"}}

    app = create_app(get_db=lambda: conn, audio_cache_dir=str(tmp_path / "a"),
                     books_dir=str(tmp_path / "b"), cover_cache_dir=str(tmp_path / "c"),
                     openai_api_key="sk-bad", ai_post=fake_post)
    res = TestClient(app).post("/ai", json={
        "mode": "ask", "instruction": "q", "window_text": "", "source": "book", "model": "m",
    })
    assert res.status_code == 401
    assert "Invalid API key" in res.json()["detail"]
