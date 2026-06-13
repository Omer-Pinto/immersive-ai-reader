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


# ---------------------------------------------------------------------------
# Issue #15 — bigger pauses + distinct voices
# ---------------------------------------------------------------------------

from app.tts import (
    CAPTION_VOICE,
    HEADING_VOICE,
    _CAPTION_PAUSE_SENTINEL,
    _CAPTION_SILENCE_SAMPLES,
    _VOICE_TAG_RE,
)


def test_heading_silence_is_at_least_1_second() -> None:
    """Heading pause must be >= 1.0 s (24 000 samples at 24 kHz)."""
    assert _HEADING_SILENCE_SAMPLES >= 24000, (
        f"Heading silence {_HEADING_SILENCE_SAMPLES} samples < 1.0 s"
    )


def test_caption_silence_is_at_least_1_second() -> None:
    """Caption pause must be >= 1.0 s (24 000 samples at 24 kHz)."""
    assert _CAPTION_SILENCE_SAMPLES >= 24000, (
        f"Caption silence {_CAPTION_SILENCE_SAMPLES} samples < 1.0 s"
    )


def test_caption_sentinel_chunk_returns_silent_wav(tmp_path: Path) -> None:
    """_synth_one_chunk_wav returns _CAPTION_SILENCE_SAMPLES zeros for caption sentinel."""
    svc = _make_tts(tmp_path)
    wav_bytes = svc._synth_one_chunk_wav(_CAPTION_PAUSE_SENTINEL)
    assert wav_bytes[:4] == b"RIFF"
    samples, sr = sf.read(io.BytesIO(wav_bytes), dtype="float32")
    assert sr == 24000
    assert len(samples) == _CAPTION_SILENCE_SAMPLES, (
        f"Expected {_CAPTION_SILENCE_SAMPLES} samples, got {len(samples)}"
    )
    assert np.all(samples == 0.0), "Caption pause WAV must be silent"


def test_chunks_for_preserves_caption_sentinel(tmp_path: Path) -> None:
    """__CAPTION_PAUSE__ sentinel is preserved as its own chunk entry."""
    svc = _make_tts(tmp_path)
    text = (
        f"Body text before caption.\n\n"
        f"{_CAPTION_PAUSE_SENTINEL}\n\n"
        f"__VOICE:af_sky||Figure 1. A diagram.\n\n"
        f"{_CAPTION_PAUSE_SENTINEL}\n\n"
        f"Body text after caption."
    )
    chunks = svc._chunks_for(text)
    caption_sentinels = [c for c in chunks if c == _CAPTION_PAUSE_SENTINEL]
    assert len(caption_sentinels) == 2, (
        f"Expected 2 caption sentinels, got {len(caption_sentinels)}; chunks: {chunks}"
    )


def test_voice_tag_regex_matches_heading_tagged_chunk() -> None:
    """_VOICE_TAG_RE correctly parses heading-tagged chunk text."""
    tagged = f"__VOICE:{HEADING_VOICE}||Title. What Is Language AI?"
    m = _VOICE_TAG_RE.match(tagged)
    assert m is not None, f"Regex did not match: {tagged!r}"
    assert m.group(1) == HEADING_VOICE
    assert m.group(2) == "Title. What Is Language AI?"


def test_voice_tag_regex_matches_caption_tagged_chunk() -> None:
    """_VOICE_TAG_RE correctly parses caption-tagged chunk text."""
    tagged = f"__VOICE:{CAPTION_VOICE}||Figure 2-1. Architecture diagram."
    m = _VOICE_TAG_RE.match(tagged)
    assert m is not None, f"Regex did not match: {tagged!r}"
    assert m.group(1) == CAPTION_VOICE
    assert m.group(2) == "Figure 2-1. Architecture diagram."


def test_voice_tag_regex_no_match_for_plain_body() -> None:
    """_VOICE_TAG_RE does not match plain body text."""
    assert _VOICE_TAG_RE.match("Plain body text here.") is None


def test_chunks_for_heading_chunks_carry_voice_tag(tmp_path: Path) -> None:
    """Voice-tagged heading text produces chunks with the voice tag retained."""
    svc = _make_tts(tmp_path)
    tagged_heading = f"__VOICE:{HEADING_VOICE}||Title. What Is Language AI?"
    text = f"{tagged_heading}\n\n{_HEADING_PAUSE_SENTINEL}\n\nBody text."
    chunks = svc._chunks_for(text)
    tagged_chunks = [c for c in chunks if c.startswith("__VOICE:")]
    assert tagged_chunks, f"No voice-tagged chunks found; got: {chunks}"
    for tc in tagged_chunks:
        m = _VOICE_TAG_RE.match(tc)
        assert m is not None, f"Tagged chunk did not parse: {tc!r}"
        assert m.group(1) == HEADING_VOICE


def test_synthesize_with_caption_pause_produces_more_audio(tmp_path: Path) -> None:
    """synthesize() for text with caption sentinels produces longer audio than without."""
    svc = _make_tts(tmp_path)

    def _mock_synth_caption(chunk_text: str) -> bytes:
        if chunk_text == _HEADING_PAUSE_SENTINEL:
            return _silence_wav(_HEADING_SILENCE_SAMPLES)
        if chunk_text == _CAPTION_PAUSE_SENTINEL:
            return _silence_wav(_CAPTION_SILENCE_SAMPLES)
        return _silence_wav(100)

    svc._synth_one_chunk_wav = _mock_synth_caption  # type: ignore[method-assign]

    def _chunks_plain(text: str) -> list[str]:
        return ["Body before.", "Figure 1. A diagram.", "Body after."]

    def _chunks_with_caption(text: str) -> list[str]:
        return [
            "Body before.",
            _CAPTION_PAUSE_SENTINEL,
            f"__VOICE:{CAPTION_VOICE}||Figure 1. A diagram.",
            _CAPTION_PAUSE_SENTINEL,
            "Body after.",
        ]

    svc._chunks_for = _chunks_plain  # type: ignore[method-assign]
    wav_plain = svc.synthesize("body text plain")
    samples_plain, _ = sf.read(io.BytesIO(wav_plain), dtype="float32")

    svc._chunk_list_cache.clear()
    svc._chunks_for = _chunks_with_caption  # type: ignore[method-assign]
    wav_caption = svc.synthesize("body text with caption")
    samples_caption, _ = sf.read(io.BytesIO(wav_caption), dtype="float32")

    assert len(samples_caption) > len(samples_plain), (
        f"Expected more audio with caption sentinels ({len(samples_caption)}) "
        f"than without ({len(samples_plain)})"
    )
    extra = len(samples_caption) - len(samples_plain)
    # Two caption sentinels at 1.0 s each = 48000 samples, minus 2× normal silence
    assert extra >= 2 * _CAPTION_SILENCE_SAMPLES - 4 * _SILENCE_SAMPLES, (
        f"Expected extra samples >= {2 * _CAPTION_SILENCE_SAMPLES - 4 * _SILENCE_SAMPLES}, got {extra}"
    )
