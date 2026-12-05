"""The AI Companion's model: a Claude Code session on this Mac (ADR-0012).

Each question is one headless `claude -p` call. The first call of a
conversation starts a session; later calls `--resume` it, so the model
remembers what was asked and read before. The same session can be opened in a
terminal with the command `resume_command` gives.

Claude Code's own login on this Mac is used: no API key, nothing per call to
configure. The session gets no tools (it only reads the passage it is sent).

Prompt building and command building are pure functions, tested without
running Claude Code.
"""

from __future__ import annotations

import json
import os
import shlex
import shutil
import signal
import subprocess
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

AiMode = Literal["summarize", "ask"]

# The models Claude Code offers, by its own aliases: each means "the newest of
# that family this login can use". (Claude Code has no command that lists them.)
MODELS: list[tuple[str, str]] = [
    ("haiku", "Haiku · fastest"),
    ("sonnet", "Sonnet · balanced"),
    ("opus", "Opus · deeper"),
    ("fable", "Fable · most capable"),
]
DEFAULT_MODEL = "sonnet"
MODEL_IDS = {m for m, _ in MODELS}

CALL_LIMIT = 300  # seconds for one answer

SYSTEM_PROMPT = (
    "You are the AI Companion inside a PDF reading app. The reader sends you passages of the "
    "book they are reading, each with a request, over one continuing conversation. Answer from "
    "the passages and from this conversation; when they do not contain the answer, say so and "
    "then answer from what you know, marked as such. You have no tools here. Write plain text "
    "only, no Markdown (the app shows your answer as it is). Be concise."
)

# Only these: the rest of the owner's environment is his settings and stays.
# Without an API key the call uses his Claude Code login; the rest marks a
# process as the child of another Claude Code session (when the app was started from one).
_NOT_PASSED_DOWN = {
    "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDECODE", "CLAUDE_PID", "CLAUDE_EFFORT",
    "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SSE_PORT", "CLAUDE_CODE_EXECPATH", "CLAUDE_CODE_SESSION_ID",
    "CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_CHILD_NOTES_DIR", "CLAUDE_CODE_SESSION_ATTENDED",
    "CLAUDE_CODE_BRIDGE_SESSION_ID", "CLAUDE_CODE_MESSAGING_SOCKET", "CLAUDE_CODE_MESSAGING_TOKEN",
}


class SessionGone(Exception):
    """The conversation to continue is no longer on this Mac."""


class CompanionError(Exception):
    """Claude Code could not answer."""


@dataclass
class Answer:
    text: str
    session_id: str
    model_used: str  # the full name of the model that answered


def build_prompt(mode: AiMode, instruction: str, window_text: str, same_window: bool = False) -> str:
    """The text of one question. A passage the conversation already holds is not sent again."""
    if same_window:
        return f"{instruction}\n\n(About the same passage as my previous message.)"
    if not window_text.strip():
        return instruction
    label = "PASSAGE" if mode == "summarize" else "CONTEXT FROM THE BOOK"
    return f"{instruction}\n\n{label}:\n{window_text}"


def build_command(model: str, session_id: str | None = None, claude: str = "claude") -> list[str]:
    """The prompt goes in on stdin: a passage of many pages is too long for an argument."""
    cmd = [
        claude, "-p", "--output-format", "json", "--model", model,
        "--tools", "",  # no tools: it answers from the passage
        "--strict-mcp-config", "--disable-slash-commands",  # none of the owner's MCP servers or skills: a faster start
        "--append-system-prompt", SYSTEM_PROMPT,
    ]
    if session_id:
        cmd += ["--resume", session_id]
    return cmd


def build_env() -> dict[str, str]:
    return {k: v for k, v in os.environ.items() if k not in _NOT_PASSED_DOWN}


def resume_command(workdir: Path, session_id: str) -> str:
    """What the reader types in a terminal to continue this conversation there.
    Claude Code finds a session only from the folder it was started in."""
    return f"cd {shlex.quote(str(workdir))} && claude --resume {session_id}"


def claude_path() -> str | None:
    return shutil.which("claude")


def logged_in() -> bool:
    """Is Claude Code on this Mac and signed in."""
    claude = claude_path()
    if not claude:
        return False
    try:
        out = subprocess.run([claude, "auth", "status"], capture_output=True, text=True, timeout=15, env=build_env(), stdin=subprocess.DEVNULL)
        return bool(json.loads(out.stdout).get("loggedIn"))
    except (OSError, subprocess.TimeoutExpired, ValueError):
        return False


def ask(prompt: str, model: str, workdir: Path, session_id: str | None = None, limit: float = CALL_LIMIT) -> Answer:
    """One question, one answer. Starts a session, or continues `session_id`."""
    claude = claude_path()
    if not claude:
        raise CompanionError("Claude Code is not installed on this Mac.")
    workdir.mkdir(parents=True, exist_ok=True)
    p = subprocess.Popen(
        build_command(model, session_id, claude), cwd=workdir, env=build_env(),
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, start_new_session=True,
    )
    try:
        out, err = p.communicate(prompt, timeout=limit)
    except subprocess.TimeoutExpired:
        raise CompanionError(f"No answer in {int(limit)} seconds.") from None
    finally:  # never leave a call running
        if p.poll() is None:
            os.killpg(p.pid, signal.SIGKILL)
            p.wait()
    try:
        data = json.loads(out)
    except ValueError:
        data = {}
    text = data.get("result") or ""
    if p.returncode != 0 or data.get("is_error") or not text:
        problem = (text or err or out or "no output").strip()[-500:]
        if session_id and "No conversation found" in (err + out):
            raise SessionGone(problem)
        raise CompanionError(problem)
    return Answer(text=text, session_id=data.get("session_id") or session_id or "", model_used=next(iter(data.get("modelUsage") or {}), model))
