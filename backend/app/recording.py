"""Background recording job registry and worker.

Each recording job:
  - synthesises a page range to an MP3 file on disk, page by page
  - writes samples incrementally (never buffers the whole range in RAM)
  - can be stopped mid-way; the partial file is finalised and remains valid

Public API (used by main.py):
  - RecordingRegistry: thread-safe job store + factory
  - RecordJob: dataclass holding job state

The worker deliberately does NOT parallelise across pages — TTS synthesis
is already CPU-saturating via a single _SYNTH_LOCK; parallel workers would
thrash the machine.  One thread per job, serial pages.
"""

from __future__ import annotations

import io
import logging
import threading
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable

import numpy as np
import soundfile as sf

from .extraction import extract_narration_text

logger = logging.getLogger(__name__)

# 0.5 s of silence at 24 kHz inserted between pages (same as old endpoint).
_PAGE_SILENCE_SAMPLES = 12_000
_SAMPLE_RATE = 24_000

# Soundfile format / subtype for the output file (verified on libsndfile 1.2.2).
_SF_FORMAT = "MP3"
_SF_SUBTYPE = "MPEG_LAYER_III"


# ---------------------------------------------------------------------------
# Job dataclass
# ---------------------------------------------------------------------------


@dataclass
class RecordJob:
    """All mutable state for one recording job.

    Fields are written by the worker thread and read by the HTTP handlers.
    The registry lock must be held when mutating ``status``, ``pages_done``,
    or ``error`` so that a progress snapshot is always internally consistent.
    """

    job_id: str
    book_id: int
    start_page: int
    end_page: int
    total_pages: int
    output_path: Path

    # Mutable state — guarded by RecordingRegistry._lock
    status: str = "running"   # "running" | "done" | "stopped" | "error"
    pages_done: int = 0
    error: str | None = None

    # Signal the worker to stop after the current page.
    stop_event: threading.Event = field(default_factory=threading.Event)

    @property
    def download_ready(self) -> bool:
        """True when the output file is finalised and safe to serve."""
        return self.status in ("done", "stopped")

    @property
    def percent(self) -> float:
        """Completion percentage, rounded to one decimal place."""
        if self.total_pages == 0:
            return 100.0
        return round(self.pages_done / self.total_pages * 100.0, 1)


# ---------------------------------------------------------------------------
# Registry
# ---------------------------------------------------------------------------


class RecordingRegistry:
    """Thread-safe in-process store for recording jobs.

    Parameters
    ----------
    recordings_dir:
        Directory where output MP3 files are written (created on first use).
    """

    def __init__(self, recordings_dir: Path) -> None:
        self._recordings_dir = recordings_dir
        self._jobs: dict[str, RecordJob] = {}
        self._lock = threading.Lock()

    # ------------------------------------------------------------------
    # Public API
    # ------------------------------------------------------------------

    def start_job(
        self,
        book_id: int,
        start_page: int,
        end_page: int,
        pdf_path: str,
        synthesize_page: Callable[[str, int, int], bytes],
    ) -> RecordJob:
        """Create a job and launch its worker thread.

        Parameters
        ----------
        book_id:
            Book identifier (used in the output filename).
        start_page, end_page:
            0-based inclusive page range (already validated by the caller).
        pdf_path:
            Absolute path to the PDF on disk.
        synthesize_page:
            Callable ``(pdf_path, page, page) -> WAV bytes``.  Injected so
            tests can monkeypatch without touching the real TTS engine.
            In production this wraps ``_tts.synthesize(extract_narration_text(…))``.
        """
        self._recordings_dir.mkdir(parents=True, exist_ok=True)

        job_id = uuid.uuid4().hex
        total_pages = end_page - start_page + 1
        filename = (
            f"narration-book{book_id}-p{start_page + 1}-{end_page + 1}.mp3"
        )
        output_path = self._recordings_dir / filename

        job = RecordJob(
            job_id=job_id,
            book_id=book_id,
            start_page=start_page,
            end_page=end_page,
            total_pages=total_pages,
            output_path=output_path,
        )
        with self._lock:
            self._jobs[job_id] = job

        t = threading.Thread(
            target=self._worker,
            args=(job, pdf_path, synthesize_page),
            daemon=True,
            name=f"rec-{job_id[:8]}",
        )
        t.start()

        return job

    def get_job(self, job_id: str) -> RecordJob | None:
        """Return the job or None if unknown."""
        with self._lock:
            return self._jobs.get(job_id)

    def stop_job(self, job_id: str) -> RecordJob | None:
        """Signal the job to stop; return the job or None if unknown.

        Idempotent: signalling an already-done job is harmless.
        """
        with self._lock:
            job = self._jobs.get(job_id)
        if job is None:
            return None
        job.stop_event.set()
        return job

    # ------------------------------------------------------------------
    # Worker
    # ------------------------------------------------------------------

    def _worker(
        self,
        job: RecordJob,
        pdf_path: str,
        synthesize_page: Callable[[str, int, int], bytes],
    ) -> None:
        """Synthesise the page range and write samples incrementally to an MP3.

        Opens a SoundFile in write mode at the start; writes samples per page
        as they arrive; closes (finalises) the file when the loop finishes or
        when the stop event fires — so the partial file is always valid.
        """
        page_silence = np.zeros(_PAGE_SILENCE_SAMPLES, dtype=np.float32)
        sf_out: sf.SoundFile | None = None
        try:
            sf_out = sf.SoundFile(
                str(job.output_path),
                mode="w",
                samplerate=_SAMPLE_RATE,
                channels=1,
                format=_SF_FORMAT,
                subtype=_SF_SUBTYPE,
            )

            for pg_idx in range(job.start_page, job.end_page + 1):
                # Check stop signal before synthesising each page.
                if job.stop_event.is_set():
                    break

                text = extract_narration_text(pdf_path, pg_idx, pg_idx)
                if not text.strip():
                    # Blank page: count it but emit no audio.
                    with self._lock:
                        job.pages_done += 1
                    continue

                try:
                    wav_bytes = synthesize_page(text)
                except Exception as exc:
                    logger.exception(
                        "Recording job %s: synthesis failed on page %d: %s",
                        job.job_id,
                        pg_idx,
                        exc,
                    )
                    with self._lock:
                        job.status = "error"
                        job.error = f"Synthesis failed on page {pg_idx}: {exc}"
                    return  # finally block closes the file

                samples, _sr = sf.read(io.BytesIO(wav_bytes), dtype="float32")
                sf_out.write(samples)

                # Append inter-page silence if there is a next page.
                if pg_idx < job.end_page:
                    sf_out.write(page_silence)

                with self._lock:
                    job.pages_done += 1

            # Loop ended naturally or via stop_event — determine final status.
            if job.stop_event.is_set() and job.status == "running":
                with self._lock:
                    job.status = "stopped"
            elif job.status == "running":
                with self._lock:
                    job.status = "done"

        except Exception as exc:
            logger.exception("Recording job %s: unexpected error: %s", job.job_id, exc)
            with self._lock:
                if job.status == "running":
                    job.status = "error"
                    job.error = str(exc)
        finally:
            if sf_out is not None:
                try:
                    sf_out.close()
                except Exception:
                    pass
