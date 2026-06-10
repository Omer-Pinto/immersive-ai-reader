"""Backend smoke + behaviour tests against the checked-in fixture PDF.

Fast tests cover the library + extraction + cover endpoints (no audio model).
The real-synthesis test is marked `slow` (loads the 350MB kokoro model) and is
deselected with `-m "not slow"`.
"""

from __future__ import annotations

from fastapi.testclient import TestClient

from .conftest import FIXTURE_PAGE_COUNT

import pytest


# ---------------------------------------------------------------------------
# Library: upload / list / dedupe / position / delete
# ---------------------------------------------------------------------------


def test_upload_lists_and_seeds_position(client: TestClient, book_id: int) -> None:
    books = client.get("/books").json()
    assert len(books) == 1
    assert books[0]["id"] == book_id
    assert books[0]["page_count"] == FIXTURE_PAGE_COUNT
    # A fresh book resumes at page 0.
    assert client.get(f"/books/{book_id}/position").json() == {"page": 0}


def test_upload_dedupes_by_content_hash(client: TestClient, book_id: int) -> None:
    from .conftest import FIXTURE_PDF

    with open(FIXTURE_PDF, "rb") as f:
        res = client.post(
            "/books/upload",
            files={"file": ("three-pages.pdf", f, "application/pdf")},
        )
    # Same bytes → same book, not a duplicate.
    assert res.status_code == 201
    assert res.json()["id"] == book_id
    assert len(client.get("/books").json()) == 1


def test_position_round_trips(client: TestClient, book_id: int) -> None:
    assert client.put(f"/books/{book_id}/position", json={"page": 2}).status_code == 200
    assert client.get(f"/books/{book_id}/position").json() == {"page": 2}


def test_delete_removes_book(client: TestClient, book_id: int) -> None:
    assert client.delete(f"/books/{book_id}").status_code == 204
    assert client.get("/books").json() == []
    assert client.get(f"/books/{book_id}/position").status_code == 404


# ---------------------------------------------------------------------------
# File + cover + extraction
# ---------------------------------------------------------------------------


def test_get_book_file_returns_pdf(client: TestClient, book_id: int) -> None:
    res = client.get(f"/books/{book_id}/file")
    assert res.status_code == 200
    assert res.headers["content-type"] == "application/pdf"
    assert res.content.startswith(b"%PDF")


def test_cover_is_png(client: TestClient, book_id: int) -> None:
    res = client.get(f"/books/{book_id}/cover")
    assert res.status_code == 200
    assert res.headers["content-type"] == "image/png"
    assert res.content[:8] == b"\x89PNG\r\n\x1a\n"


def test_narration_text_extracted_per_page(client: TestClient, book_id: int) -> None:
    res = client.get(f"/books/{book_id}/narration/text?page=0")
    assert res.status_code == 200
    body = res.json()
    assert body["page"] == 0
    assert "page 1" in body["text"].lower()


def test_narration_text_out_of_range_404(client: TestClient, book_id: int) -> None:
    assert client.get(f"/books/{book_id}/narration/text?page=99").status_code == 404


def test_search_finds_term(client: TestClient, book_id: int) -> None:
    hits = client.get(f"/books/{book_id}/search?q=content").json()
    assert len(hits) >= 1
    assert all("page" in h and "snippet" in h for h in hits)


# ---------------------------------------------------------------------------
# Streaming narration (real synthesis — slow, needs the kokoro model)
# ---------------------------------------------------------------------------


def test_narration_plan_chunk_count(client: TestClient, book_id: int) -> None:
    res = client.get(f"/books/{book_id}/narration/plan?page=0")
    assert res.status_code == 200
    assert res.json()["chunk_count"] >= 1


@pytest.mark.slow
def test_narration_chunk_synthesizes_wav(client: TestClient, book_id: int) -> None:
    res = client.get(f"/books/{book_id}/narration/chunk?page=0&i=0")
    assert res.status_code == 200
    assert res.headers["content-type"] == "audio/wav"
    assert res.content[:4] == b"RIFF"  # WAV header


@pytest.mark.slow
def test_narration_chunk_out_of_range_404(client: TestClient, book_id: int) -> None:
    assert client.get(f"/books/{book_id}/narration/chunk?page=0&i=999").status_code == 404
