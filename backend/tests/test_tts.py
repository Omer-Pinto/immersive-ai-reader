"""Unit tests for tts.py — heading-silence logic (Issue #10).

These tests do NOT require the kokoro model or espeak.  They exercise the
``_chunks_for`` memoisation and the sentinel-WAV path in
``_synth_one_chunk_wav`` by monkeypatching the synthesis internals, then
verify that:

  1. ``_chunks_for`` preserves ``__HEADING_PAUSE__`` sentinel entries.
  2. ``_synth_one_chunk_wav`` returns a WAV of silence for the sentinel
     (longer than the normal inter-chunk silence).
  3. ``synthesize()`` produces longer total audio when text contains a heading
     sentinel versus equivalent text without one (demonstrating the gap).
  4. The chunk list index of a sentinel is stable so streaming and record
     paths agree on which chunk index carries the silence.
"""

from __future__ import annotations

import io
from pathlib import Path
from unittest.mock import MagicMock, patch

import numpy as np
import pytest
import soundfile as sf

from app.tts import (
    TTSService,
    _HEADING_PAUSE_SENTINEL,
    _HEADING_SILENCE_SAMPLES,
    _SILENCE_SAMPLES,
)


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def _make_tts(tmp_path: Path) -> TTSService:
    """Return a TTSService wired to a temp cache dir (no model needed)."""
    return TTSService(
        model_path="/dev/null",
        voices_path="/dev/null",
        cache_dir=str(tmp_path / "audio"),
    )


def _silence_wav(n_samples: int) -> bytes:
    """Return WAV bytes for *n_samples* zeros at 24 kHz."""
    buf = io.BytesIO()
    sf.write(buf, np.zeros(n_samples, dtype=np.float32), 24000, format="WAV")
    return buf.getvalue()


def _mock_synth_chunk_wav(chunk_text: str) -> bytes:  # noqa: D401
    """Fake synthesis: 100-sample WAV for speech; sentinel gets heading-silence WAV.

    This mirrors the real logic of _synth_one_chunk_wav so the test exercises
    the sentinel branch without needing the kokoro model.
    """
    if chunk_text == _HEADING_PAUSE_SENTINEL:
        return _silence_wav(_HEADING_SILENCE_SAMPLES)
    return _silence_wav(100)


# ---------------------------------------------------------------------------
# _chunks_for: sentinel preservation
# ---------------------------------------------------------------------------


def test_chunks_for_preserves_sentinel(tmp_path: Path) -> None:
    """__HEADING_PAUSE__ sentinel is kept as its own chunk entry."""
    svc = _make_tts(tmp_path)
    text = f"Title. Some heading.\n\n{_HEADING_PAUSE_SENTINEL}\n\nBody sentence here."
    chunks = svc._chunks_for(text)
    assert _HEADING_PAUSE_SENTINEL in chunks, (
        f"Sentinel not found in chunks; got: {chunks}"
    )


def test_chunks_for_sentinel_position_stable(tmp_path: Path) -> None:
    """Calling _chunks_for twice returns the same list (memoised)."""
    svc = _make_tts(tmp_path)
    text = f"Title. Heading.\n\n{_HEADING_PAUSE_SENTINEL}\n\nBody text."
    chunks1 = svc._chunks_for(text)
    chunks2 = svc._chunks_for(text)
    assert chunks1 is chunks2, "Expected memoised list to be the exact same object"


def test_sentinel_is_own_chunk_not_merged(tmp_path: Path) -> None:
    """The sentinel is not merged into an adjacent speech chunk."""
    svc = _make_tts(tmp_path)
    text = f"Short heading.\n\n{_HEADING_PAUSE_SENTINEL}\n\nShort body."
    chunks = svc._chunks_for(text)
    # Sentinel must be a standalone entry, not concatenated with its neighbours.
    for chunk in chunks:
        if chunk == _HEADING_PAUSE_SENTINEL:
            break
        assert _HEADING_PAUSE_SENTINEL not in chunk, (
            f"Sentinel was merged into another chunk: {chunk!r}"
        )


# ---------------------------------------------------------------------------
# _synth_one_chunk_wav: sentinel returns silent WAV
# ---------------------------------------------------------------------------


def test_sentinel_chunk_returns_silent_wav(tmp_path: Path) -> None:
    """_synth_one_chunk_wav returns a WAV with _HEADING_SILENCE_SAMPLES for sentinel."""
    svc = _make_tts(tmp_path)
    wav_bytes = svc._synth_one_chunk_wav(_HEADING_PAUSE_SENTINEL)
    assert wav_bytes[:4] == b"RIFF", "Expected WAV RIFF header"
    samples, sr = sf.read(io.BytesIO(wav_bytes), dtype="float32")
    assert sr == 24000
    assert len(samples) == _HEADING_SILENCE_SAMPLES, (
        f"Expected {_HEADING_SILENCE_SAMPLES} samples, got {len(samples)}"
    )
    assert np.all(samples == 0.0), "Sentinel WAV must be silent (all zeros)"


def test_heading_silence_longer_than_inter_chunk_silence() -> None:
    """_HEADING_SILENCE_SAMPLES is strictly greater than _SILENCE_SAMPLES."""
    assert _HEADING_SILENCE_SAMPLES > _SILENCE_SAMPLES, (
        f"Heading silence ({_HEADING_SILENCE_SAMPLES}) must exceed normal "
        f"inter-chunk silence ({_SILENCE_SAMPLES})"
    )


# ---------------------------------------------------------------------------
# synthesize(): sentinel produces extra-long gap (no model needed)
# ---------------------------------------------------------------------------


def test_synthesize_heading_sentinel_adds_longer_pause(tmp_path: Path) -> None:
    """synthesize() for text with a sentinel produces more audio than without.

    The test monkeypatches _synth_one_chunk_wav so speech chunks are 100
    silent samples.  A text with a sentinel should include
    _HEADING_SILENCE_SAMPLES for the sentinel chunk, resulting in more total
    samples than an equivalent text without one.
    """
    svc = _make_tts(tmp_path)

    # Monkeypatch the per-chunk synthesis so no model is needed.
    svc._synth_one_chunk_wav = _mock_synth_chunk_wav  # type: ignore[method-assign]

    text_no_sentinel = "Short heading. Body sentence."
    text_with_sentinel = (
        f"Short heading.\n\n{_HEADING_PAUSE_SENTINEL}\n\nBody sentence."
    )

    # Override _chunks_for so the sentinel appears predictably.
    def _fake_chunks_for_with(text: str) -> list[str]:
        return ["Short heading.", _HEADING_PAUSE_SENTINEL, "Body sentence."]

    def _fake_chunks_for_without(text: str) -> list[str]:
        return ["Short heading.", "Body sentence."]

    # -- without sentinel --
    svc._chunks_for = _fake_chunks_for_without  # type: ignore[method-assign]
    wav_no = svc.synthesize(text_no_sentinel)
    samples_no, _ = sf.read(io.BytesIO(wav_no), dtype="float32")

    # -- with sentinel --
    svc._chunk_list_cache.clear()
    svc._chunks_for = _fake_chunks_for_with  # type: ignore[method-assign]
    wav_with = svc.synthesize(text_with_sentinel)
    samples_with, _ = sf.read(io.BytesIO(wav_with), dtype="float32")

    assert len(samples_with) > len(samples_no), (
        f"Expected more samples with sentinel ({len(samples_with)}) than "
        f"without ({len(samples_no)})"
    )
    # The difference must be at least _HEADING_SILENCE_SAMPLES (the sentinel's
    # dedicated silence); the normal inter-chunk silence is NOT added for it.
    diff = len(samples_with) - len(samples_no)
    assert diff >= _HEADING_SILENCE_SAMPLES - _SILENCE_SAMPLES, (
        f"Expected difference >= {_HEADING_SILENCE_SAMPLES - _SILENCE_SAMPLES}, got {diff}"
    )
