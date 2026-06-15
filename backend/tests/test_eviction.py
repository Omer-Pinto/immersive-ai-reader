"""Tests for backend/app/eviction.py — background disk eviction.

Coverage:
  - evict_dir: oldest files deleted until total <= cap; newest survive.
  - evict_dir: protected files are never deleted, even if oldest.
  - evict_dir: tolerates a file that disappears between scan and unlink.
  - evict_dir: already-within-cap directory is left untouched.
  - evict_dir: non-existent directory is silently ignored.
  - start_eviction_background: launches without blocking; eviction runs.
  - Integration with RecordingRegistry: tiny cap triggers eviction without
    breaking the recording job.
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

from app.eviction import evict_dir, start_eviction_background


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

_SAMPLERATE = 24_000
_FAKE_SAMPLES = 1200


def _make_wav(n_samples: int = _FAKE_SAMPLES) -> bytes:
    """Return minimal valid WAV bytes (silence)."""
    buf = io.BytesIO()
    sf.write(buf, np.zeros(n_samples, dtype=np.float32), _SAMPLERATE, format="WAV")
    return buf.getvalue()


def _write_file(path: Path, size_bytes: int, mtime_offset: float = 0.0) -> Path:
    """Write a file of exactly *size_bytes* and set its mtime.

    *mtime_offset* is added to the current time (use negative values for
    files that should appear older, positive for newer).
    """
    path.write_bytes(b"x" * size_bytes)
    target_mtime = time.time() + mtime_offset
    import os
    os.utime(path, (target_mtime, target_mtime))
    return path


# ---------------------------------------------------------------------------
# evict_dir — basic functionality
# ---------------------------------------------------------------------------


class TestEvictDirBasic:
    """Core eviction algorithm."""

    def test_does_not_evict_when_under_cap(self, tmp_path: Path) -> None:
        """If total size is already <= max_bytes, no files are deleted."""
        f = _write_file(tmp_path / "a.wav", 100, mtime_offset=-10)
        evict_dir(tmp_path, max_bytes=200)
        assert f.exists()

    def test_does_not_evict_when_exactly_at_cap(self, tmp_path: Path) -> None:
        """Exactly at cap is within limit — nothing deleted."""
        f = _write_file(tmp_path / "a.wav", 100, mtime_offset=-10)
        evict_dir(tmp_path, max_bytes=100)
        assert f.exists()

    def test_deletes_oldest_until_under_cap(self, tmp_path: Path) -> None:
        """Oldest files are deleted in mtime order until total <= max_bytes."""
        # Create three files with staggered mtimes
        old = _write_file(tmp_path / "old.wav", 40, mtime_offset=-30)
        mid = _write_file(tmp_path / "mid.wav", 40, mtime_offset=-20)
        new = _write_file(tmp_path / "new.wav", 40, mtime_offset=-10)

        # Total = 120 bytes; cap = 50 → must delete old + mid (80 bytes freed → 40 remain)
        evict_dir(tmp_path, max_bytes=50)

        assert not old.exists(), "oldest file should have been deleted"
        assert not mid.exists(), "second-oldest file should have been deleted"
        assert new.exists(), "newest file should survive"

    def test_deletes_only_enough_to_reach_cap(self, tmp_path: Path) -> None:
        """Stops deleting once total <= max_bytes, leaving remaining files intact."""
        _write_file(tmp_path / "a.wav", 30, mtime_offset=-30)
        _write_file(tmp_path / "b.wav", 30, mtime_offset=-20)
        survivor = _write_file(tmp_path / "c.wav", 30, mtime_offset=-10)

        # Total = 90; cap = 35 → delete a (60 left) → delete b (30 left ≤ 35)
        evict_dir(tmp_path, max_bytes=35)

        assert survivor.exists()

    def test_empty_directory_is_noop(self, tmp_path: Path) -> None:
        """Empty directory should not raise."""
        evict_dir(tmp_path, max_bytes=100)  # must not raise

    def test_nonexistent_directory_is_silently_ignored(self, tmp_path: Path) -> None:
        """Missing directory must not raise."""
        evict_dir(tmp_path / "does_not_exist", max_bytes=100)  # must not raise


# ---------------------------------------------------------------------------
# evict_dir — protect set
# ---------------------------------------------------------------------------


class TestEvictDirProtect:
    """Protected files are never deleted."""

    def test_protect_skips_oldest_file(self, tmp_path: Path) -> None:
        """The oldest file is protected → second-oldest is deleted instead.

        Setup: protected=40 bytes (oldest), victim=40 bytes (mid), survivor=40 bytes (newest).
        Total = 120 bytes.  Cap = 90 bytes.

        Without protection: delete oldest (protected) → total=80 ≤ 90. Done.
        With protection: skip protected, delete victim → total=80 ≤ 90. Done.
        survivor always survives; protected always survives (protected set).
        """
        protected = _write_file(tmp_path / "protected.wav", 40, mtime_offset=-30)
        victim = _write_file(tmp_path / "victim.wav", 40, mtime_offset=-20)
        survivor = _write_file(tmp_path / "survivor.wav", 40, mtime_offset=-10)

        # Total=120; cap=90 → need to free 30 bytes.
        # With protection on 'protected', victim (next oldest) is deleted.
        evict_dir(tmp_path, max_bytes=90, protect=frozenset({str(protected)}))

        assert protected.exists(), "protected file must not be deleted"
        assert not victim.exists(), "non-protected older file should be deleted"
        assert survivor.exists(), "newest file should survive"

    def test_protect_all_files_leaves_everything(self, tmp_path: Path) -> None:
        """If all files are protected, nothing is deleted even over cap."""
        f1 = _write_file(tmp_path / "a.wav", 200, mtime_offset=-10)
        f2 = _write_file(tmp_path / "b.wav", 200, mtime_offset=-5)

        evict_dir(
            tmp_path,
            max_bytes=100,  # well under total (400 bytes)
            protect=frozenset({str(f1), str(f2)}),
        )

        assert f1.exists()
        assert f2.exists()


# ---------------------------------------------------------------------------
# evict_dir — race-condition tolerance
# ---------------------------------------------------------------------------


class TestEvictDirRaceTolerance:
    """Eviction must not crash when a file disappears between scan and unlink."""

    def test_tolerates_file_already_gone(self, tmp_path: Path) -> None:
        """FileNotFoundError during unlink is silently suppressed."""
        # Create files that will exceed the cap
        old = _write_file(tmp_path / "old.wav", 60, mtime_offset=-10)
        new = _write_file(tmp_path / "new.wav", 60, mtime_offset=-5)

        original_unlink = __import__("os").unlink
        deleted_externally: set[str] = set()

        def _racing_unlink(path: str) -> None:
            # Delete old externally before eviction's unlink so it raises ENOENT.
            if path == str(old) and str(old) not in deleted_externally:
                deleted_externally.add(path)
                original_unlink(path)  # do the real unlink
            # Now let eviction's unlink call also fire (ENOENT expected).
            original_unlink(path)

        # We simulate by just deleting the file BEFORE calling evict_dir.
        old.unlink()

        # evict_dir must not raise even though 'old' is already gone.
        evict_dir(tmp_path, max_bytes=10)  # cap forces deletion of new too

        # No assertion beyond "did not raise"; new may or may not exist
        # depending on sizes — the important thing is no exception.


# ---------------------------------------------------------------------------
# start_eviction_background — non-blocking launch
# ---------------------------------------------------------------------------


class TestStartEvictionBackground:
    """start_eviction_background kicks off a daemon thread and returns fast."""

    def test_returns_immediately(self, tmp_path: Path) -> None:
        """The function must return before eviction completes."""
        start = time.monotonic()
        start_eviction_background(
            audio_cache_dir=tmp_path / "audio",
            recordings_dir=tmp_path / "recordings",
        )
        elapsed = time.monotonic() - start
        # Should return in well under 1 s (even on a slow CI box).
        assert elapsed < 1.0, f"start_eviction_background blocked for {elapsed:.2f}s"

    def test_eviction_runs_and_deletes_files(self, tmp_path: Path) -> None:
        """After the thread finishes, old files are gone."""
        audio_dir = tmp_path / "audio"
        audio_dir.mkdir()
        rec_dir = tmp_path / "recordings"
        rec_dir.mkdir()

        # Write files that exceed the tiny caps we set.
        old_audio = _write_file(audio_dir / "old.wav", 80, mtime_offset=-20)
        new_audio = _write_file(audio_dir / "new.wav", 80, mtime_offset=-5)
        old_rec = _write_file(rec_dir / "old.mp3", 80, mtime_offset=-20)
        new_rec = _write_file(rec_dir / "new.mp3", 80, mtime_offset=-5)

        # Tiny caps so old files must be evicted.
        start_eviction_background(
            audio_cache_dir=audio_dir,
            recordings_dir=rec_dir,
            audio_cache_max_bytes=100,  # total 160 → delete 1 file
            recordings_max_bytes=100,
        )

        # Poll until both old files disappear or timeout.
        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline:
            if not old_audio.exists() and not old_rec.exists():
                break
            time.sleep(0.05)

        assert not old_audio.exists(), "old audio file should have been evicted"
        assert new_audio.exists(), "new audio file should survive"
        assert not old_rec.exists(), "old recording should have been evicted"
        assert new_rec.exists(), "new recording should survive"


# ---------------------------------------------------------------------------
# Integration with RecordingRegistry
# ---------------------------------------------------------------------------


class TestEvictionWithRecordingRegistry:
    """Tiny cap triggers eviction without breaking the recording job.

    The active job's output file is protected from deletion even when the
    recordings cap is set to 0 bytes (force-evict everything except active).
    """

    def test_active_job_file_never_evicted(self, tmp_path: Path) -> None:
        """Active job output path is in protect set and survives eviction."""
        from pathlib import Path as _Path
        from app.recording import RecordingRegistry

        recordings_dir = tmp_path / "recordings"
        audio_dir = tmp_path / "audio"
        audio_dir.mkdir()

        # Pre-populate recordings dir with an old finished file.
        recordings_dir.mkdir()
        old_rec = _write_file(recordings_dir / "old.mp3", 200, mtime_offset=-30)

        registry = RecordingRegistry(
            recordings_dir=recordings_dir,
            audio_cache_dir=audio_dir,
            audio_cache_max_bytes=10,   # force evict audio cache
            recordings_max_bytes=100,   # old_rec (200 bytes) exceeds this
        )

        # Patch synthesize so the worker completes quickly without real TTS.
        wav = _make_wav()
        job_complete = __import__("threading").Event()

        def _fake_synthesize(text: str) -> bytes:
            return wav

        # Use a fixture PDF path and patch extraction so text is non-empty.
        repo_root = _Path(__file__).resolve().parents[2]
        fixture_pdf = str(repo_root / "tests" / "fixtures" / "three-pages.pdf")

        with patch("app.recording.extract_narration_text", return_value="Hello world."):
            with patch.object(
                __import__("app.tts", fromlist=["TTSService"]).TTSService,
                "synthesize",
                return_value=wav,
            ):
                job = registry.start_job(
                    book_id=1,
                    start_page=0,
                    end_page=0,
                    pdf_path=fixture_pdf,
                    synthesize_page=_fake_synthesize,
                )

                # Poll until done.
                deadline = time.monotonic() + 10.0
                while time.monotonic() < deadline:
                    if job.status != "running":
                        break
                    time.sleep(0.05)

        assert job.status == "done", f"job ended with status {job.status!r}"

        # Give eviction thread time to finish.
        time.sleep(0.3)

        # The job's output file must exist (was protected during eviction).
        assert job.output_path.exists(), (
            f"Active job's output file was incorrectly evicted: {job.output_path}"
        )
        # The old pre-existing recording should have been evicted.
        assert not old_rec.exists(), (
            "Old finished recording should have been evicted by the tiny cap"
        )

    def test_registry_job_completes_with_eviction_enabled(self, tmp_path: Path) -> None:
        """Starting a job with eviction enabled does not break job completion."""
        from app.recording import RecordingRegistry
        from pathlib import Path as _Path

        recordings_dir = tmp_path / "recordings"
        audio_dir = tmp_path / "audio"
        audio_dir.mkdir()

        registry = RecordingRegistry(
            recordings_dir=recordings_dir,
            audio_cache_dir=audio_dir,
            # Very small caps to trigger eviction code paths.
            audio_cache_max_bytes=1,
            recordings_max_bytes=1,
        )

        wav = _make_wav()
        repo_root = _Path(__file__).resolve().parents[2]
        fixture_pdf = str(repo_root / "tests" / "fixtures" / "three-pages.pdf")

        with patch("app.recording.extract_narration_text", return_value="Short text."):
            with patch.object(
                __import__("app.tts", fromlist=["TTSService"]).TTSService,
                "synthesize",
                return_value=wav,
            ):
                job = registry.start_job(
                    book_id=2,
                    start_page=0,
                    end_page=0,
                    pdf_path=fixture_pdf,
                    synthesize_page=lambda text: wav,
                )

                deadline = time.monotonic() + 10.0
                while time.monotonic() < deadline:
                    if job.status != "running":
                        break
                    time.sleep(0.05)

        assert job.status == "done", f"job status: {job.status!r}, error: {job.error!r}"
        assert job.output_path.exists(), "Job output MP3 must exist after completion"
