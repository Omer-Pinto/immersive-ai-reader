"""The AI Companion over a Claude Code session (ADR-0012).

Covers the pure helpers and the /ai + /ai/status endpoints with the Claude
Code call replaced by a stand-in (no process, no network). One slow test asks
the real Claude Code two questions in one conversation.
"""

from __future__ import annotations

from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app import ai
from app.database import init_db
from app.main import create_app


def test_prompt_carries_the_passage_under_a_label_per_mode() -> None:
    assert "PASSAGE:\nBODY" in ai.build_prompt("summarize", "Summarise this.", "BODY")
    assert "CONTEXT FROM THE BOOK:\nBODY" in ai.build_prompt("ask", "What is X?", "BODY")


def test_prompt_does_not_send_the_same_passage_again() -> None:
    out = ai.build_prompt("ask", "And why?", "BODY", same_window=True)
    assert "BODY" not in out and "And why?" in out and "same passage" in out


def test_command_resumes_only_when_there_is_a_session() -> None:
    first = ai.build_command("sonnet")
    assert "--resume" not in first and first[first.index("--model") + 1] == "sonnet"
    assert "--tools" not in first  # an ordinary session: the owner's tools, under his permission settings
    later = ai.build_command("opus", "abc-123")
    assert later[later.index("--resume") + 1] == "abc-123"


def test_env_drops_an_api_key_so_the_login_is_used(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-x")
    monkeypatch.setenv("CLAUDECODE", "1")
    monkeypatch.setenv("HOME_STAYS", "yes")
    env = ai.build_env()
    assert "ANTHROPIC_API_KEY" not in env and "CLAUDECODE" not in env and env["HOME_STAYS"] == "yes"


def test_resume_command_goes_to_the_sessions_folder_first() -> None:
    assert ai.resume_command(Path("/tmp/my data/companion"), "abc") == "cd '/tmp/my data/companion' && claude --resume abc"


# ---------------------------------------------------------------------------
# Endpoints, with a stand-in for Claude Code
# ---------------------------------------------------------------------------


@pytest.fixture()
def env(tmp_path: Path):
    conn = init_db(str(tmp_path / "library.db"))
    calls: list[dict] = []
    behaviour = {"raise": None}

    def fake_ask(prompt, model, workdir, session_id=None):
        calls.append({"prompt": prompt, "model": model, "workdir": workdir, "session_id": session_id})
        if behaviour["raise"]:
            raise behaviour["raise"]
        return ai.Answer(text=f"answer {len(calls)}", session_id=session_id or "11111111-2222-3333-4444-555555555555", model_used="claude-sonnet-5-5")

    app = create_app(
        get_db=lambda: conn,
        audio_cache_dir=str(tmp_path / "audio"),
        companion_ask=fake_ask,
        companion_ready=lambda: True,
    )
    with TestClient(app) as c:
        yield c, calls, behaviour, tmp_path
    conn.close()


def _ask(client: TestClient, **over):
    body = {"mode": "ask", "instruction": "What is X?", "window_text": "BODY", "model": "sonnet", **over}
    return client.post("/ai", json=body)


def test_status_lists_the_models(env) -> None:
    client, *_ = env
    status = client.get("/ai/status").json()
    assert status["ready"] is True and status["default_model"] == "sonnet"
    assert [m["id"] for m in status["models"]] == ["haiku", "sonnet", "opus", "fable"]


def test_first_question_starts_a_session_and_later_ones_continue_it(env) -> None:
    client, calls, _, tmp = env
    first = _ask(client).json()
    assert first["text"] == "answer 1" and first["model_used"] == "claude-sonnet-5-5"
    assert calls[0]["session_id"] is None and "BODY" in calls[0]["prompt"]
    assert first["resume_command"] == f"cd {tmp / 'companion'} && claude --resume {first['session_id']}"

    second = _ask(client, instruction="And why?", session_id=first["session_id"], same_window=True).json()
    assert second["session_id"] == first["session_id"]
    assert calls[1]["session_id"] == first["session_id"] and "BODY" not in calls[1]["prompt"]


def test_a_new_conversation_always_gets_its_passage(env) -> None:
    client, calls, *_ = env
    _ask(client, same_window=True)  # no session: "same passage" means nothing yet
    assert "BODY" in calls[0]["prompt"]


def test_a_conversation_that_is_gone_says_so(env) -> None:
    client, _, behaviour, _ = env
    behaviour["raise"] = ai.SessionGone("No conversation found")
    res = _ask(client, session_id="11111111-2222-3333-4444-555555555555")
    assert res.status_code == 410 and "Clear" in res.json()["detail"]


def test_a_claude_code_failure_is_relayed(env) -> None:
    client, _, behaviour, _ = env
    behaviour["raise"] = ai.CompanionError("Not logged in")
    res = _ask(client)
    assert res.status_code == 502 and res.json()["detail"] == "Not logged in"


def test_bad_requests_are_refused(env) -> None:
    client, calls, *_ = env
    assert _ask(client, model="gpt-4o").status_code == 422
    assert _ask(client, window_text="  ").status_code == 422  # nothing to read, no conversation
    assert _ask(client, session_id="x; rm -rf").status_code == 422
    assert calls == []


@pytest.mark.slow
def test_real_claude_code_remembers_the_conversation(tmp_path: Path) -> None:
    if not ai.logged_in():
        pytest.skip("Claude Code is not signed in on this Mac")
    first = ai.ask(ai.build_prompt("ask", "Remember this word; reply only OK.", "The word is: kumquat."), "haiku", tmp_path)
    second = ai.ask(ai.build_prompt("ask", "Which word did the passage give? Reply with the word only.", "", same_window=True), "haiku", tmp_path, first.session_id)
    assert second.session_id == first.session_id
    assert "kumquat" in second.text.lower()
    with pytest.raises(ai.SessionGone):
        ai.ask("hello", "haiku", tmp_path, "00000000-0000-4000-8000-000000000000")
