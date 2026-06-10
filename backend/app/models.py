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


class NarrationPlanResponse(BaseModel):
    """How many audio chunks a page splits into, for streaming clients."""

    page: int
    chunk_count: int
