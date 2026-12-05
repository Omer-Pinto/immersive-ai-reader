"""Background disk eviction for the audio cache and recordings directories.

Two directories accumulate indefinitely without cleanup:
  - audio_cache: per-chunk WAV files keyed by SHA-256 of text+voice+lang.
    These can grow to multiple GB after weeks of use.
  - recordings: finished MP3 recording jobs.
    These accumulate as users generate chapter recordings over time.

``evict_dir`` is the core primitive: it lists all regular files in a
directory, sorts them by mtime ascending (oldest first), and deletes
them in order until the total directory size is within *max_bytes*.
Files in the *protect* set (given as absolute path strings) are skipped
and never deleted, which ensures an in-flight recording's output file is
never removed while it is being written.

``start_eviction_background`` kicks off both evictions in a single
daemon thread so callers return immediately and the worker thread never
blocks an HTTP request.

Caps are module-level constants that can be overridden via env vars
(``AUDIO_CACHE_MAX_BYTES``, ``RECORDINGS_MAX_BYTES``) or passed directly
as keyword arguments to ``start_eviction_background``.  This makes it
easy to set tiny test caps without writing gigabytes of data.

Usage (from recording.py)::

    from .eviction import start_eviction_background

    start_eviction_background(
        audio_cache_dir=Path("~/.immersive_reader/audio_cache"),
        recordings_dir=Path("~/.immersive_reader/recordings"),
        protect={str(active_job.output_path), ...},
    )
"""

from __future__ import annotations

import logging
import os
import stat
import threading
from pathlib import Path

logger = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# Configurable capacity caps
# ---------------------------------------------------------------------------

# Default cap for the TTS audio chunk cache (WAV files keyed by SHA-256).
# 1 GB expressed in bytes.  Override via AUDIO_CACHE_MAX_BYTES env var.
AUDIO_CACHE_MAX_BYTES: int = int(
    os.environ.get("AUDIO_CACHE_MAX_BYTES", str(1 * 1024 ** 3))  # 1 GB
)

# Default cap for finished MP3 recording files.
# 100 MB expressed in bytes.  Override via RECORDINGS_MAX_BYTES env var.
RECORDINGS_MAX_BYTES: int = int(
    os.environ.get("RECORDINGS_MAX_BYTES", str(100 * 1024 ** 2))  # 100 MB
)


# ---------------------------------------------------------------------------
# Core eviction primitive
# ---------------------------------------------------------------------------


def evict_dir(
    directory: Path,
    max_bytes: int,
    *,
    protect: frozenset[str] = frozenset(),
) -> None:
    """Delete oldest files in *directory* until total size is <= *max_bytes*.

    Parameters
    ----------
    directory:
        The directory to scan.  Non-existent directories are silently ignored.
    max_bytes:
        Target maximum size in bytes.  Regular files are counted/deleted, also
        those in subdirectories (one per book); the folders themselves stay.
    protect:
        Set of absolute path strings that must never be deleted, regardless of
        their mtime.  Use this to protect in-flight recording output files.

    Algorithm
    ---------
    1. Walk the tree with one stat call per file.
    2. Filter to regular files only (skip dirs, symlinks to dirs, etc.).
    3. Sum total size.  If already <= max_bytes, return immediately.
    4. Sort by mtime ascending (oldest first).
    5. Delete until running total <= max_bytes.

    Safety
    ------
    - Files already gone when we try to delete them are silently skipped
      (``missing_ok`` equivalent via ``FileNotFoundError`` suppression).
    - Any other deletion error is logged at WARNING level and skipped;
      eviction never crashes the caller.
    - Protected files are skipped entirely (never unlinked).
    """
    if not directory.exists():
        return

    try:
        entries: list[tuple[float, int, str]] = []  # (mtime, size, path)
        total = 0

        # Audio is kept in one folder per book, so walk the whole tree.
        for root, _dirs, names in os.walk(directory):
            for name in names:
                path = os.path.join(root, name)
                try:
                    st = os.stat(path, follow_symlinks=False)
                except OSError:
                    continue
                if not stat.S_ISREG(st.st_mode):
                    continue
                entries.append((st.st_mtime, st.st_size, path))
                total += st.st_size

        if total <= max_bytes:
            return  # already within cap — nothing to do

        # Sort oldest-first so we delete least-recently-used files first.
        entries.sort(key=lambda t: t[0])

        for mtime, size, path in entries:
            if total <= max_bytes:
                break
            if path in protect:
                continue
            try:
                os.unlink(path)
                total -= size
                logger.debug("eviction: deleted %s (freed %d bytes)", path, size)
            except FileNotFoundError:
                # Already gone — update accounting, keep going.
                total -= size
            except OSError as exc:
                logger.warning("eviction: could not delete %s: %s", path, exc)

    except Exception as exc:
        # Last-resort catch: eviction must never crash its caller.
        logger.warning("eviction: unexpected error scanning %s: %s", directory, exc)


# ---------------------------------------------------------------------------
# Background launcher
# ---------------------------------------------------------------------------


def start_eviction_background(
    audio_cache_dir: Path,
    recordings_dir: Path,
    *,
    protect: frozenset[str] = frozenset(),
    audio_cache_max_bytes: int = AUDIO_CACHE_MAX_BYTES,
    recordings_max_bytes: int = RECORDINGS_MAX_BYTES,
) -> None:
    """Launch both evictions in a single background daemon thread.

    Returns immediately; the daemon thread runs ``evict_dir`` on both
    directories concurrently with the recording worker.  The thread is
    marked daemon=True so it never prevents process exit.

    Parameters
    ----------
    audio_cache_dir:
        Path to the TTS chunk WAV cache directory.
    recordings_dir:
        Path to the finished MP3 recordings directory.
    protect:
        Absolute path strings of files that must not be deleted (typically
        the output paths of currently-running recording jobs).
    audio_cache_max_bytes:
        Cap for the audio cache (default: ``AUDIO_CACHE_MAX_BYTES``).
    recordings_max_bytes:
        Cap for the recordings directory (default: ``RECORDINGS_MAX_BYTES``).
    """

    def _run() -> None:
        try:
            evict_dir(audio_cache_dir, audio_cache_max_bytes, protect=protect)
        except Exception as exc:  # pragma: no cover — belt-and-suspenders
            logger.warning("eviction: audio_cache error: %s", exc)
        try:
            evict_dir(recordings_dir, recordings_max_bytes, protect=protect)
        except Exception as exc:  # pragma: no cover
            logger.warning("eviction: recordings error: %s", exc)

    t = threading.Thread(target=_run, daemon=True, name="eviction")
    t.start()
