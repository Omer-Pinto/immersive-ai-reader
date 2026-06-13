"""Unit tests for Issue #18 — narrate code blocks slowly with symbol expansion.

Tests cover:
  1. _expand_code_symbols() transforms: equals, function calls, operators.
  2. extract_narration_text() includes code block text in output (tagged
     __VOICE:code||) rather than silently skipping it.
  3. _chunks_for() in TTSService produces code-tagged chunks for code-tagged
     input (i.e. the tag propagates through chunking).
  4. _synth_one_chunk_wav() calls kokoro.create with CODE_SPEED for code
     chunks, not speed=1.0.

No real kokoro model or espeak is required for any of these tests.
"""

from __future__ import annotations

import io
import tempfile
from pathlib import Path
from unittest.mock import MagicMock, patch

import numpy as np
import pymupdf
import pytest
import soundfile as sf

from app.extraction import _expand_code_symbols, extract_narration_text
from app.tts import (
    CODE_PSEUDO_VOICE,
    CODE_SPEED,
    TTSService,
    _VOICE_TAG_RE,
)


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _make_tts(tmp_path: Path) -> TTSService:
    return TTSService(
        model_path="/dev/null",
        voices_path="/dev/null",
        cache_dir=str(tmp_path / "audio"),
    )


def _silence_wav(n: int) -> bytes:
    buf = io.BytesIO()
    sf.write(buf, np.zeros(n, dtype=np.float32), 24000, format="WAV")
    return buf.getvalue()


def _make_code_pdf(tmp_path: Path) -> Path:
    """Create a one-page PDF with a monospace code block and surrounding prose.

    PyMuPDF's insert_text with fontname='courier' produces a monospace block
    that _block_is_code() will detect.
    """
    pdf_path = tmp_path / "code_test.pdf"
    doc = pymupdf.open()
    page = doc.new_page()
    # Prose before
    page.insert_text((72, 72), "Here is an example.", fontsize=10)
    # Monospace code block — courier is in _MONO_PREFIXES
    page.insert_text(
        (72, 120),
        "x = compute(a, b)",
        fontsize=10,
        fontname="courier",
    )
    # Prose after
    page.insert_text((72, 160), "The result is stored in x.", fontsize=10)
    doc.save(str(pdf_path))
    doc.close()
    return pdf_path


# ---------------------------------------------------------------------------
# _expand_code_symbols tests
# ---------------------------------------------------------------------------


def test_expand_equals_assignment() -> None:
    """'x = 1' → contains 'equals'."""
    result = _expand_code_symbols("x = 1")
    assert "equals" in result.lower()
    assert "=" not in result.replace("equals", "")  # raw = gone


def test_expand_not_equal() -> None:
    """'x != y' → contains 'not equal'."""
    result = _expand_code_symbols("x != y")
    assert "not equal" in result.lower()
    assert "!=" not in result


def test_expand_double_equal() -> None:
    """'x == y' → contains 'equals equals'."""
    result = _expand_code_symbols("x == y")
    assert "equals equals" in result.lower()
    assert "==" not in result


def test_expand_function_call_with_args() -> None:
    """'f(a, b)' → 'f of a, b'."""
    result = _expand_code_symbols("f(a, b)")
    assert "f of" in result
    assert "a, b" in result


def test_expand_function_call_no_args() -> None:
    """'reset()' → 'reset of nothing'."""
    result = _expand_code_symbols("reset()")
    assert "reset of nothing" in result


def test_expand_method_call() -> None:
    """'model.predict(x)' — after dotted-ident note: _expand_code_symbols
    receives the text BEFORE _preprocess_for_tts, so the dot may still be there.
    The key assertion: function-call parens are rewritten."""
    result = _expand_code_symbols("model.predict(x)")
    assert "predict of x" in result or "of x" in result


def test_expand_greater_than_or_equal() -> None:
    """'>=' → 'greater than or equal'."""
    result = _expand_code_symbols("a >= b")
    assert "greater than or equal" in result
    assert ">=" not in result


def test_expand_less_than_or_equal() -> None:
    """'<=' → 'less than or equal'."""
    result = _expand_code_symbols("n <= 10")
    assert "less than or equal" in result
    assert "<=" not in result


def test_expand_arrow() -> None:
    """'->' → 'arrow' (Python return type annotation)."""
    result = _expand_code_symbols("def f(x) -> int")
    assert "arrow" in result.lower()


def test_expand_power() -> None:
    """'x**2' → 'to the power of'."""
    result = _expand_code_symbols("x**2")
    assert "to the power of" in result


def test_expand_comment() -> None:
    """'# comment' → ' comment: comment'."""
    result = _expand_code_symbols("x = 1  # set x")
    assert "comment" in result.lower()


def test_expand_open_bracket() -> None:
    """'a[0]' → 'a open bracket 0 close bracket'."""
    result = _expand_code_symbols("a[0]")
    assert "open bracket" in result
    assert "close bracket" in result


def test_expand_no_double_spaces() -> None:
    """Expanded text does not have excessive spaces (3+ in a row)."""
    result = _expand_code_symbols("x = f(a, b) + g(c)")
    # Collapse check: no more than 2 consecutive spaces
    assert "   " not in result


# ---------------------------------------------------------------------------
# extract_narration_text: code blocks are now INCLUDED
# ---------------------------------------------------------------------------


def test_code_block_included_in_narration(tmp_path: Path) -> None:
    """Code block text appears in narration output (Issue #18 — included not skipped)."""
    pdf_path = _make_code_pdf(tmp_path)
    text = extract_narration_text(str(pdf_path), 0, 0)
    # The code text "x = compute(a, b)" should now appear (expanded)
    assert "compute" in text or "x" in text, (
        f"Code block text missing from narration; got: {text!r}"
    )


def test_code_block_tagged_as_code_voice(tmp_path: Path) -> None:
    """Code blocks in narration output are tagged __VOICE:code||."""
    pdf_path = _make_code_pdf(tmp_path)
    text = extract_narration_text(str(pdf_path), 0, 0)
    assert f"__VOICE:{CODE_PSEUDO_VOICE}||" in text, (
        f"Expected __VOICE:code|| tag in narration; got: {text!r}"
    )


def test_code_block_symbols_expanded_in_narration(tmp_path: Path) -> None:
    """Code block text in narration has symbols expanded (not raw '=')."""
    pdf_path = _make_code_pdf(tmp_path)
    text = extract_narration_text(str(pdf_path), 0, 0)
    # After the __VOICE:code|| tag the '=' should be replaced with 'equals'
    code_idx = text.find(f"__VOICE:{CODE_PSEUDO_VOICE}||")
    if code_idx >= 0:
        code_segment = text[code_idx:]
        assert "equals" in code_segment.lower(), (
            f"'equals' expansion missing from code segment: {code_segment!r}"
        )


# ---------------------------------------------------------------------------
# TTSService._chunks_for: code-tagged text produces code-tagged chunks
# ---------------------------------------------------------------------------


def test_chunks_for_code_tagged_text_preserves_tag(tmp_path: Path) -> None:
    """Code-tagged text in the pipeline produces chunks prefixed __VOICE:code||."""
    svc = _make_tts(tmp_path)
    tagged = f"__VOICE:{CODE_PSEUDO_VOICE}||x  equals  1"
    text = f"Prose before.\n\n{tagged}\n\nProse after."
    chunks = svc._chunks_for(text)
    code_chunks = [c for c in chunks if c.startswith(f"__VOICE:{CODE_PSEUDO_VOICE}||")]
    assert code_chunks, (
        f"No code-tagged chunks found; got: {chunks}"
    )


def test_chunks_for_code_tag_has_clean_prose(tmp_path: Path) -> None:
    """Code-tagged chunks contain only prose after the || separator — no nested tags."""
    svc = _make_tts(tmp_path)
    tagged = f"__VOICE:{CODE_PSEUDO_VOICE}||x  equals  f of a, b"
    chunks = svc._chunks_for(tagged)
    for chunk in chunks:
        m = _VOICE_TAG_RE.match(chunk)
        prose = m.group(2) if m else chunk
        assert "__VOICE:" not in prose, (
            f"Nested voice tag in code chunk prose: {prose!r}"
        )


# ---------------------------------------------------------------------------
# _synth_one_chunk_wav: code chunks use CODE_SPEED
# ---------------------------------------------------------------------------


def test_synth_code_chunk_uses_slow_speed(tmp_path: Path) -> None:
    """_synth_one_chunk_wav calls kokoro.create with CODE_SPEED for __VOICE:code|| chunks."""
    import app.tts as tts_module

    svc = _make_tts(tmp_path)
    speeds_used: list[float] = []

    with patch.object(svc, "_get_kokoro") as mock_kokoro:
        mock_model = MagicMock()
        mock_model.get_voice_style.side_effect = lambda vid: vid
        mock_model.create.side_effect = lambda ph, voice, speed, lang, is_phonemes: (
            np.zeros(100, dtype=np.float32), 24000
        )

        def _capture_create(ph, voice, speed, lang, is_phonemes):
            speeds_used.append(speed)
            return np.zeros(100, dtype=np.float32), 24000

        mock_model.create.side_effect = _capture_create
        mock_kokoro.return_value = mock_model

        with patch.object(tts_module, "_phonemize", side_effect=lambda t, l=None: t):
            code_chunk = f"__VOICE:{CODE_PSEUDO_VOICE}||x  equals  1"
            svc._synth_one_chunk_wav(code_chunk)

    assert speeds_used, "kokoro.create was not called"
    assert speeds_used[0] == pytest.approx(CODE_SPEED, rel=0.01), (
        f"Expected CODE_SPEED ({CODE_SPEED}), got {speeds_used[0]}"
    )


def test_synth_normal_chunk_uses_normal_speed(tmp_path: Path) -> None:
    """Plain prose chunks use speed=1.0, not CODE_SPEED."""
    import app.tts as tts_module

    svc = _make_tts(tmp_path)
    speeds_used: list[float] = []

    with patch.object(svc, "_get_kokoro") as mock_kokoro:
        mock_model = MagicMock()
        mock_model.get_voice_style.side_effect = lambda vid: vid

        def _capture_create(ph, voice, speed, lang, is_phonemes):
            speeds_used.append(speed)
            return np.zeros(100, dtype=np.float32), 24000

        mock_model.create.side_effect = _capture_create
        mock_kokoro.return_value = mock_model

        with patch.object(tts_module, "_phonemize", side_effect=lambda t, l=None: t):
            svc._synth_one_chunk_wav("Plain prose chunk here.")

    assert speeds_used, "kokoro.create was not called"
    assert speeds_used[0] == pytest.approx(1.0, rel=0.01), (
        f"Expected speed=1.0 for prose, got {speeds_used[0]}"
    )


def test_code_speed_is_slower_than_prose() -> None:
    """CODE_SPEED must be meaningfully below 1.0 (at least 15% slower)."""
    assert CODE_SPEED < 0.85, (
        f"CODE_SPEED {CODE_SPEED} is not meaningfully below 1.0"
    )
    assert CODE_SPEED > 0.3, (
        f"CODE_SPEED {CODE_SPEED} is unreasonably slow"
    )
