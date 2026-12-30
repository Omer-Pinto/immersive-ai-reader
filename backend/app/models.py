"""Pydantic v2 request/response models."""

from __future__ import annotations

from pydantic import BaseModel, Field


class ImportBookRequest(BaseModel):
    path: str


class BookResponse(BaseModel):
    id: int
    title: str
    author: str
    page_count: int


class ClientLogRequest(BaseModel):
    """Something that went wrong in the browser, for the server's log."""

    where: str = Field(..., max_length=80)
    detail: str = Field(..., max_length=2000)


class PositionResponse(BaseModel):
    page: int


class SetPositionRequest(BaseModel):
    page: int = Field(..., ge=0)


# ---------------------------------------------------------------------------
# Slice 02 — Listen
# ---------------------------------------------------------------------------


class SectionResponse(BaseModel):
    sec_id: str
    title: str
    level: int
    start_page: int
    end_page: int


class NarrationTextResponse(BaseModel):
    text: str


# ---------------------------------------------------------------------------
# Slice 03 — Page-based narration + search
# ---------------------------------------------------------------------------


class PageNarrationTextResponse(BaseModel):
    page: int
    text: str


class SearchHit(BaseModel):
    page: int
    snippet: str


# ---------------------------------------------------------------------------
# Slice 08 — Streaming narration (per-chunk playback)
# ---------------------------------------------------------------------------


class NarrationVoice(BaseModel):
    """A voice that can read aloud: its id (sent as ?voice=) and its name in the app."""

    id: str
    name: str


class NarrationPlanResponse(BaseModel):
    """How many audio chunks a page splits into, for streaming clients."""

    page: int
    chunk_count: int
    # Seconds of each chunk whose sound is already made (null = not made yet),
    # so the player shows a made page's full length from its first second.
    durations: list[float | None] = []


# ---------------------------------------------------------------------------
# AI companion (summarise / ask) — a Claude Code session (ADR-0012)
# ---------------------------------------------------------------------------


class AiActionRequest(BaseModel):
    mode: str = Field(..., pattern="^(summarize|ask)$")
    instruction: str
    window_text: str = ""
    model: str
    # The conversation to continue; empty starts a new one.
    session_id: str = Field("", pattern="^[0-9a-fA-F-]{0,64}$")
    # The passage is the one the previous question carried: it is not sent again.
    same_window: bool = False


class AiActionResponse(BaseModel):
    text: str
    session_id: str
    model_used: str
    # What to type in a terminal to continue this conversation there.
    resume_command: str


class AiModel(BaseModel):
    id: str
    name: str


class AiStatusResponse(BaseModel):
    """Whether Claude Code is on this Mac and signed in, and the models to choose from."""

    ready: bool
    models: list[AiModel]
    default_model: str


# ---------------------------------------------------------------------------
# Recording (background job) — issues #40/#41/#43
# ---------------------------------------------------------------------------


class RecordStartResponse(BaseModel):
    """Returned immediately by POST …/record to give the client a job handle."""

    job_id: str
    total_pages: int


class RecordProgressResponse(BaseModel):
    """Progress snapshot for a recording job."""

    job_id: str
    status: str  # "running" | "done" | "stopped" | "error"
    pages_done: int
    total_pages: int
    percent: float  # 0.0 – 100.0, rounded to 1 dp
    error: str | None
    download_ready: bool
