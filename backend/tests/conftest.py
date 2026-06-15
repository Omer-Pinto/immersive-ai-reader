"""Shared pytest fixtures for the backend test suite.

Unlike the sibling project, these tests do not depend on any machine-specific
PDF: they use the repo's checked-in fixture (tests/fixtures/three-pages.pdf),
uploaded into a fresh temp library per test.
"""

from __future__ import annotations

import sqlite3
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.database import init_db
from app.main import create_app

# Repo root = …/with_grill_and_docs (backend/tests/conftest.py -> parents[2]).
REPO_ROOT = Path(__file__).resolve().parents[2]
FIXTURE_PDF = REPO_ROOT / "tests" / "fixtures" / "three-pages.pdf"
FIXTURE_PAGE_COUNT = 3


@pytest.fixture()
def client(tmp_path: Path) -> TestClient:
    """TestClient wired to a fresh SQLite DB + temp audio/books/cover dirs."""
    conn = init_db(str(tmp_path / "library.db"))

    app = create_app(
        get_db=lambda: conn,
        audio_cache_dir=str(tmp_path / "audio"),
        books_dir=str(tmp_path / "books"),
        cover_cache_dir=str(tmp_path / "cover"),
        recordings_dir=str(tmp_path / "recordings"),
    )
    with TestClient(app) as c:
        yield c
    conn.close()


@pytest.fixture()
def book_id(client: TestClient) -> int:
    """Upload the fixture PDF and return its book id."""
    with open(FIXTURE_PDF, "rb") as f:
        res = client.post(
            "/books/upload",
            files={"file": ("three-pages.pdf", f, "application/pdf")},
        )
    assert res.status_code == 201, res.text
    return res.json()["id"]
