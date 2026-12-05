"""Tests for the background recording job API (issues #40/#41/#43).

All tests monkeypatch TTS synthesis so no kokoro model is needed (fast).
The worker runs in a real background thread; tests poll progress until
done (with a timeout) rather than sleeping blindly.

Coverage:
  - POST start: returns job_id + total_pages
  - GET progress: transitions running → done
  - GET download: serves non-empty MP3 with attachment headers + Content-Length
  - POST stop: produces status "stopped", file is non-empty (keep-partial)
  - Bad page range → 422
  - Unknown job_id → 404 on progress, stop, and download
  - Download before ready → 409
"""

from __future__ import annotations

import io
import sqlite3
import time
from pathlib import Path
from typing import Iterator
from unittest.mock import patch

import numpy as np
import pytest
import soundfile as sf
from fastapi.testclient import TestClient

from app.database import init_db
from app.main import create_app

# ---------------------------------------------------------------------------
# Shared fixture paths (same as conftest.py)
# ---------------------------------------------------------------------------

REPO_ROOT = Path(__file__).resolve().parents[2]
FIXTURE_PDF = REPO_ROOT / "tests" / "fixtures" / "three-pages.pdf"

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

_SAMPLERATE = 24_000
_FAKE_SAMPLES = 1200  # 0.05 s of audio per page — tiny but valid


def _make_wav(n_samples: int = _FAKE_SAMPLES) -> bytes:
    """Return minimal valid WAV bytes (silence)."""
    buf = io.BytesIO()
    sf.write(buf, np.zeros(n_samples, dtype=np.float32), _SAMPLERATE, format="WAV")
    return buf.getvalue()


def _poll_done(client: TestClient, book_id: int, job_id: str, timeout: float = 10.0) -> dict:
    """Poll progress until status is not 'running', return final JSON.

    Raises AssertionError if the job does not finish within *timeout* seconds.
    """
    deadline = time.monotonic() + timeout
    while True:
        res = client.get(f"/books/{book_id}/narration/record/{job_id}")
        assert res.status_code == 200, res.text
        body = res.json()
        if body["status"] != "running":
            return body
        assert time.monotonic() < deadline, (
            f"Recording job {job_id!r} did not finish within {timeout}s; "
            f"last status: {body}"
        )
        time.sleep(0.05)


# ---------------------------------------------------------------------------
# Fixtures
# ---------------------------------------------------------------------------


@pytest.fixture()
def rec_client(tmp_path: Path) -> Iterator[TestClient]:
    """TestClient wired to a fresh DB + temp dirs; TTS is monkeypatched."""
    conn: sqlite3.Connection = init_db(str(tmp_path / "library.db"))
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
def rec_book_id(rec_client: TestClient) -> int:
    """Upload the fixture PDF and return its book id."""
    with open(FIXTURE_PDF, "rb") as f:
        res = rec_client.post(
            "/books/upload",
            files={"file": ("three-pages.pdf", f, "application/pdf")},
        )
    assert res.status_code == 201, res.text
    return res.json()["id"]


# ---------------------------------------------------------------------------
# Helper: patch _tts.synthesize on the app's TTSService instance
# ---------------------------------------------------------------------------


def _patch_synthesize(client: TestClient, wav_bytes: bytes | None = None):
    """Context manager that replaces _tts.synthesize with a fast stub.

    The stub returns *wav_bytes* (or a default tiny WAV if None).
    """
    wav = wav_bytes if wav_bytes is not None else _make_wav()
    # The app's _tts is captured inside the create_app closure; we patch it
    # via the module-level TTSService class method since we can't access the
    # closure directly.  Instead we patch 'app.recording.extract_narration_text'
    # so text is always non-empty, and patch the synthesize_page callable that
    # the recording worker actually calls (injected by main.py).
    return wav


# ---------------------------------------------------------------------------
# Core tests — monkeypatching via recording module
# ---------------------------------------------------------------------------


class TestRecordStart:
    """POST /books/{id}/narration/record returns job_id + total_pages."""

    def test_start_returns_job_id_and_total(
        self, rec_client: TestClient, rec_book_id: int
    ) -> None:
        with (
            patch("app.recording.extract_narration_text", return_value="Hello world."),
            patch.object(
                __import__("app.tts", fromlist=["TTSService"]).TTSService,
                "synthesize",
                return_value=_make_wav(),
            ),
        ):
            res = rec_client.post(
                f"/books/{rec_book_id}/narration/record",
                params={"start_page": 0, "end_page": 1},
            )
        assert res.status_code == 202, res.text
        body = res.json()
        assert "job_id" in body
        assert body["job_id"] != ""
        assert body["total_pages"] == 2  # pages 0 and 1

    def test_start_single_page(
        self, rec_client: TestClient, rec_book_id: int
    ) -> None:
        with (
            patch("app.recording.extract_narration_text", return_value="Page text."),
            patch.object(
                __import__("app.tts", fromlist=["TTSService"]).TTSService,
                "synthesize",
                return_value=_make_wav(),
            ),
        ):
            res = rec_client.post(
                f"/books/{rec_book_id}/narration/record",
                params={"start_page": 0, "end_page": 0},
            )
        assert res.status_code == 202, res.text
        assert res.json()["total_pages"] == 1


class TestRecordBadRange:
    """Invalid page ranges yield 422."""

    def test_end_before_start(
        self, rec_client: TestClient, rec_book_id: int
    ) -> None:
        res = rec_client.post(
            f"/books/{rec_book_id}/narration/record",
            params={"start_page": 2, "end_page": 0},
        )
        assert res.status_code == 422

    def test_out_of_range_page(
        self, rec_client: TestClient, rec_book_id: int
    ) -> None:
        # _validate_page raises 404 (consistent with other narration endpoints)
        # when a page index is out of range.
        res = rec_client.post(
            f"/books/{rec_book_id}/narration/record",
            params={"start_page": 0, "end_page": 99},
        )
        assert res.status_code in (404, 422)


class TestRecordProgress:
    """GET /books/{id}/narration/record/{job_id} transitions running → done."""

    def test_progress_transitions_to_done(
        self, rec_client: TestClient, rec_book_id: int
    ) -> None:
        with (
            patch("app.recording.extract_narration_text", return_value="Content here."),
            patch.object(
                __import__("app.tts", fromlist=["TTSService"]).TTSService,
                "synthesize",
                return_value=_make_wav(),
            ),
        ):
            start_res = rec_client.post(
                f"/books/{rec_book_id}/narration/record",
                params={"start_page": 0, "end_page": 2},
            )
            assert start_res.status_code == 202, start_res.text
            job_id = start_res.json()["job_id"]

            final = _poll_done(rec_client, rec_book_id, job_id)

        assert final["status"] == "done"
        assert final["pages_done"] == 3
        assert final["total_pages"] == 3
        assert final["percent"] == 100.0
        assert final["error"] is None
        assert final["download_ready"] is True

    def test_progress_unknown_job_404(
        self, rec_client: TestClient, rec_book_id: int
    ) -> None:
        res = rec_client.get(
            f"/books/{rec_book_id}/narration/record/nonexistentjob123"
        )
        assert res.status_code == 404

    def test_progress_has_all_keys(
        self, rec_client: TestClient, rec_book_id: int
    ) -> None:
        with (
            patch("app.recording.extract_narration_text", return_value="Text."),
            patch.object(
                __import__("app.tts", fromlist=["TTSService"]).TTSService,
                "synthesize",
                return_value=_make_wav(),
            ),
        ):
            start_res = rec_client.post(
                f"/books/{rec_book_id}/narration/record",
                params={"start_page": 0, "end_page": 0},
            )
            job_id = start_res.json()["job_id"]
            final = _poll_done(rec_client, rec_book_id, job_id)

        required_keys = {
            "job_id", "status", "pages_done", "total_pages",
            "percent", "error", "download_ready",
        }
        assert required_keys.issubset(final.keys()), (
            f"Missing keys: {required_keys - set(final.keys())}"
        )


class TestRecordDownload:
    """GET …/download serves a non-empty MP3 with correct headers."""

    def test_download_serves_mp3_attachment(
        self, rec_client: TestClient, rec_book_id: int
    ) -> None:
        with (
            patch("app.recording.extract_narration_text", return_value="Download test."),
            patch.object(
                __import__("app.tts", fromlist=["TTSService"]).TTSService,
                "synthesize",
                return_value=_make_wav(),
            ),
        ):
            start_res = rec_client.post(
                f"/books/{rec_book_id}/narration/record",
                params={"start_page": 0, "end_page": 0},
            )
            job_id = start_res.json()["job_id"]
            _poll_done(rec_client, rec_book_id, job_id)
            dl = rec_client.get(
                f"/books/{rec_book_id}/narration/record/{job_id}/download"
            )

        assert dl.status_code == 200, dl.text
        # Must be non-empty (real audio was written)
        assert len(dl.content) > 0

        # Content-Disposition attachment with mp3 filename
        disposition = dl.headers.get("content-disposition", "")
        assert "attachment" in disposition
        assert ".mp3" in disposition

        # Content-Length header present and matches body
        cl = dl.headers.get("content-length")
        assert cl is not None, "Content-Length header missing"
        assert int(cl) == len(dl.content)

    def test_download_before_ready_409(
        self, rec_client: TestClient, rec_book_id: int
    ) -> None:
        """If we ask for download before the job is done, we get 409."""
        # Make synthesis slow enough that we can catch the running state.
        slow_event = __import__("threading").Event()

        def _slow_synth(text: str, cache_dir=None) -> bytes:
            slow_event.wait(timeout=5.0)
            return _make_wav()

        with (
            patch("app.recording.extract_narration_text", return_value="Slow page."),
            patch.object(
                __import__("app.tts", fromlist=["TTSService"]).TTSService,
                "synthesize",
                side_effect=_slow_synth,
            ),
        ):
            start_res = rec_client.post(
                f"/books/{rec_book_id}/narration/record",
                params={"start_page": 0, "end_page": 0},
            )
            job_id = start_res.json()["job_id"]

            # Immediately try to download — job must still be running.
            dl = rec_client.get(
                f"/books/{rec_book_id}/narration/record/{job_id}/download"
            )
            # Unblock the worker so the fixture cleans up.
            slow_event.set()

        assert dl.status_code == 409, dl.text

    def test_download_unknown_job_404(
        self, rec_client: TestClient, rec_book_id: int
    ) -> None:
        res = rec_client.get(
            f"/books/{rec_book_id}/narration/record/doesnotexist/download"
        )
        assert res.status_code == 404


class TestRecordStop:
    """POST …/stop finalises a partial recording (keep-partial)."""

    def test_stop_unknown_job_404(
        self, rec_client: TestClient, rec_book_id: int
    ) -> None:
        res = rec_client.post(
            f"/books/{rec_book_id}/narration/record/nosuchjob/stop"
        )
        assert res.status_code == 404

    def test_stop_produces_stopped_status_with_nonempty_file(
        self, rec_client: TestClient, rec_book_id: int
    ) -> None:
        """Stop mid-job → status 'stopped', file exists and is non-empty."""
        # Gate: we block after synthesising the first page so we can stop.
        first_page_done = __import__("threading").Event()
        may_proceed = __import__("threading").Event()
        call_count: list[int] = [0]

        def _gated_synth(text: str, cache_dir=None) -> bytes:
            call_count[0] += 1
            wav = _make_wav()
            if call_count[0] == 1:
                # Signal that page 0 is synthesised, then wait for test to stop.
                first_page_done.set()
                may_proceed.wait(timeout=5.0)
            return wav

        with (
            patch("app.recording.extract_narration_text", return_value="Stop test."),
            patch.object(
                __import__("app.tts", fromlist=["TTSService"]).TTSService,
                "synthesize",
                side_effect=_gated_synth,
            ),
        ):
            start_res = rec_client.post(
                f"/books/{rec_book_id}/narration/record",
                params={"start_page": 0, "end_page": 2},
            )
            assert start_res.status_code == 202, start_res.text
            job_id = start_res.json()["job_id"]

            # Wait until at least one page is synthesised, then stop.
            assert first_page_done.wait(timeout=5.0), "Worker did not start"
            stop_res = rec_client.post(
                f"/books/{rec_book_id}/narration/record/{job_id}/stop"
            )
            # Unblock the worker (if still waiting)
            may_proceed.set()
            assert stop_res.status_code == 200, stop_res.text

            # Wait for the worker to finish finalising.
            final = _poll_done(rec_client, rec_book_id, job_id)

        assert final["status"] == "stopped", (
            f"Expected 'stopped', got {final['status']!r}"
        )
        assert final["download_ready"] is True

        # The partial file must be non-empty (at least one page written).
        dl = rec_client.get(
            f"/books/{rec_book_id}/narration/record/{job_id}/download"
        )
        assert dl.status_code == 200, dl.text
        assert len(dl.content) > 0, "Partial recording file is empty"

    def test_stop_idempotent_on_done_job(
        self, rec_client: TestClient, rec_book_id: int
    ) -> None:
        """Stopping an already-done job is harmless (returns 200 with done/stopped)."""
        with (
            patch("app.recording.extract_narration_text", return_value="Idempotent."),
            patch.object(
                __import__("app.tts", fromlist=["TTSService"]).TTSService,
                "synthesize",
                return_value=_make_wav(),
            ),
        ):
            start_res = rec_client.post(
                f"/books/{rec_book_id}/narration/record",
                params={"start_page": 0, "end_page": 0},
            )
            job_id = start_res.json()["job_id"]
            _poll_done(rec_client, rec_book_id, job_id)

            # Stop an already-finished job
            stop_res = rec_client.post(
                f"/books/{rec_book_id}/narration/record/{job_id}/stop"
            )

        assert stop_res.status_code == 200
        assert stop_res.json()["status"] in ("done", "stopped")
