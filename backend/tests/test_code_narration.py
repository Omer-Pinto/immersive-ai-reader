"""Unit tests for Issue #18 / #55 — code/output block handling in narration.

Issue #18 introduced symbol expansion (_expand_code_symbols); that helper is
still present and tested here.

Issue #55 changed the pipeline: instead of reading code aloud (tagged
__VOICE:code||), code/output blocks are now SKIPPED and replaced with a
single "Code." spoken marker per contiguous block run.

Tests cover:
  1. _expand_code_symbols() transforms — still valid as a utility.
  2. extract_narration_text() emits "Code." marker for a code block (NOT the
     raw code text).
  3. extract_narration_text() does NOT include __VOICE:code|| tags in output.
  4. A contiguous run of code blocks produces EXACTLY ONE "Code." marker.
  5. Plain prose around a code block is preserved verbatim.
  6. A code block followed by non-code text, then another code block, produces
     TWO separate "Code." markers.
  7. The tensor-dump / output-block scenario (Issue #55 primary use-case):
     monospace output blocks are skipped, not read as number spew.
  8. TTSService._chunks_for() no longer produces __VOICE:code|| chunks for
     pages that previously had code blocks (they now contain "Code." prose).
  9. CODE_SPEED constant is still 1.0 (plumbing kept, even though unused).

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


def _make_multi_code_block_pdf(tmp_path: Path) -> Path:
    """Create a PDF with two consecutive code blocks between prose paragraphs.

    Tests that a contiguous run of mono blocks → one "Code." marker.
    """
    pdf_path = tmp_path / "multi_code_test.pdf"
    doc = pymupdf.open()
    page = doc.new_page()
    page.insert_text((72, 72), "Prose before.", fontsize=10)
    # Two consecutive monospace blocks (contiguous run)
    page.insert_text((72, 120), "import torch", fontsize=10, fontname="courier")
    page.insert_text((72, 140), "model = torch.load('m.pt')", fontsize=10, fontname="courier")
    page.insert_text((72, 180), "Prose after.", fontsize=10)
    doc.save(str(pdf_path))
    doc.close()
    return pdf_path


def _make_two_separate_code_blocks_pdf(tmp_path: Path) -> Path:
    """Create a PDF with two code blocks separated by prose.

    Tests that non-contiguous runs each get their own "Code." marker.
    """
    pdf_path = tmp_path / "two_blocks_test.pdf"
    doc = pymupdf.open()
    page = doc.new_page()
    page.insert_text((72, 72), "First prose.", fontsize=10)
    page.insert_text((72, 120), "a = 1", fontsize=10, fontname="courier")
    page.insert_text((72, 160), "Middle prose.", fontsize=10)
    page.insert_text((72, 200), "b = 2", fontsize=10, fontname="courier")
    page.insert_text((72, 240), "Last prose.", fontsize=10)
    doc.save(str(pdf_path))
    doc.close()
    return pdf_path


def _make_tensor_dump_pdf(tmp_path: Path) -> Path:
    """Create a PDF simulating a tensor-dump / model output block.

    This is the primary Issue #55 scenario: monospace output that should
    be skipped entirely rather than read as hundreds of numbers.
    """
    pdf_path = tmp_path / "tensor_test.pdf"
    doc = pymupdf.open()
    page = doc.new_page()
    page.insert_text((72, 72), "Let us print input_ids to see what it holds.", fontsize=10)
    # Simulate a tensor dump — long numeric monospace output
    tensor_text = "tensor([[ 1, 14350, 385, 4876, 27746, 5281, 304, 19235, 363, 278, 25305, 293, 16423, 292, 286, 728, 481, 29889, 12027, 7420]])"
    page.insert_text((72, 120), tensor_text, fontsize=10, fontname="courier")
    page.insert_text((72, 180), "This reveals the inputs LLMs respond to.", fontsize=10)
    doc.save(str(pdf_path))
    doc.close()
    return pdf_path


# ---------------------------------------------------------------------------
# _expand_code_symbols tests (helper still present, Issue #18)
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
    """'model.predict(x)' — function-call parens are rewritten."""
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
# Issue #55: code blocks → "Code." marker, NOT the code text
# ---------------------------------------------------------------------------


def test_code_block_emits_marker_not_code_text(tmp_path: Path) -> None:
    """Code block text does NOT appear in narration; 'Code.' marker does (Issue #55)."""
    pdf_path = _make_code_pdf(tmp_path)
    text = extract_narration_text(str(pdf_path), 0, 0)
    # The literal code "x = compute(a, b)" must NOT appear
    assert "compute" not in text, (
        f"Raw code text leaked into narration; got: {text!r}"
    )
    # "Code." marker must appear instead
    assert "Code." in text, (
        f"Expected 'Code.' marker in narration; got: {text!r}"
    )


def test_code_block_not_tagged_as_code_voice(tmp_path: Path) -> None:
    """Code blocks no longer produce __VOICE:code|| tags in narration (Issue #55)."""
    pdf_path = _make_code_pdf(tmp_path)
    text = extract_narration_text(str(pdf_path), 0, 0)
    assert f"__VOICE:{CODE_PSEUDO_VOICE}||" not in text, (
        f"Unexpected __VOICE:code|| tag in narration output; got: {text!r}"
    )


def test_code_block_prose_preserved(tmp_path: Path) -> None:
    """Prose surrounding a code block is preserved verbatim (Issue #55)."""
    pdf_path = _make_code_pdf(tmp_path)
    text = extract_narration_text(str(pdf_path), 0, 0)
    assert "Here is an example" in text, (
        f"Prose before code block missing; got: {text!r}"
    )
    assert "The result is stored in x" in text, (
        f"Prose after code block missing; got: {text!r}"
    )


def test_contiguous_code_run_emits_one_marker(tmp_path: Path) -> None:
    """A run of consecutive code blocks produces exactly ONE 'Code.' marker."""
    pdf_path = _make_multi_code_block_pdf(tmp_path)
    text = extract_narration_text(str(pdf_path), 0, 0)
    # Count occurrences of the marker
    marker_count = text.count("Code.")
    assert marker_count == 1, (
        f"Expected exactly 1 'Code.' marker for a contiguous code run, "
        f"got {marker_count}; text: {text!r}"
    )


def test_two_separate_code_blocks_emit_two_markers(tmp_path: Path) -> None:
    """Two code blocks separated by prose produce two 'Code.' markers."""
    pdf_path = _make_two_separate_code_blocks_pdf(tmp_path)
    text = extract_narration_text(str(pdf_path), 0, 0)
    marker_count = text.count("Code.")
    assert marker_count == 2, (
        f"Expected 2 'Code.' markers for two separate code blocks, "
        f"got {marker_count}; text: {text!r}"
    )
    # Prose between the two blocks must also be present
    assert "Middle prose" in text, (
        f"Middle prose missing from narration; got: {text!r}"
    )


def test_tensor_dump_skipped_no_number_spew(tmp_path: Path) -> None:
    """Tensor-dump / output blocks are skipped — no numeric content in narration."""
    pdf_path = _make_tensor_dump_pdf(tmp_path)
    text = extract_narration_text(str(pdf_path), 0, 0)
    # The numeric token IDs must NOT appear in the narration
    assert "14350" not in text, (
        f"Tensor number leaked into narration; got: {text!r}"
    )
    # "Code." marker must appear (tensor dump uses monospace font)
    assert "Code." in text, (
        f"Expected 'Code.' marker for tensor dump; got: {text!r}"
    )
    # Surrounding prose must be preserved
    assert "inputs LLMs respond to" in text, (
        f"Prose after tensor dump missing; got: {text!r}"
    )


def test_real_book_tensor_pages_no_number_spew() -> None:
    """Pages 61-63 of the real book (tensor dumps) do not have numeric IDs in narration."""
    real_pdf = Path.home() / ".immersive_reader" / "books" / "aas.pdf"
    if not real_pdf.exists():
        pytest.skip("Real library PDF not available")

    for pg in range(61, 64):
        text = extract_narration_text(str(real_pdf), pg, pg)
        # Specific tensor token IDs that appear in the book pages 61-63
        for number in ["14350", "25305", "16423"]:
            assert number not in text, (
                f"Tensor token ID {number!r} leaked into narration on page {pg}; "
                f"text excerpt: {text[:400]!r}"
            )
        # "Code." marker must be present (those pages have code/output blocks)
        assert "Code." in text, (
            f"Expected 'Code.' marker on page {pg}; text: {text[:400]!r}"
        )


# ---------------------------------------------------------------------------
# TTSService: "Code." is just prose — no special code-voice chunks
# ---------------------------------------------------------------------------


def test_chunks_for_code_marker_is_plain_prose(tmp_path: Path) -> None:
    """'Code.' in the pipeline is treated as plain prose, not a voice-tagged chunk."""
    svc = _make_tts(tmp_path)
    text = "Prose before.\n\nCode.\n\nProse after."
    chunks = svc._chunks_for(text)
    # No chunk should have the __VOICE:code|| tag
    code_chunks = [c for c in chunks if c.startswith(f"__VOICE:{CODE_PSEUDO_VOICE}||")]
    assert not code_chunks, (
        f"Unexpected code-voice-tagged chunks: {code_chunks}"
    )
    # 'Code.' must appear as plain prose in one of the chunks
    has_code_marker = any("Code" in c for c in chunks)
    assert has_code_marker, (
        f"'Code.' marker missing from chunks; got: {chunks}"
    )


# ---------------------------------------------------------------------------
# Plumbing preservation: CODE_SPEED still 1.0, _synth path still handles
# __VOICE:code|| (even though extraction no longer emits it)
# ---------------------------------------------------------------------------


def test_code_speed_is_normal() -> None:
    """CODE_SPEED must be 1.0 — code plumbing preserved but reads at normal speed."""
    assert CODE_SPEED == pytest.approx(1.0), (
        f"CODE_SPEED {CODE_SPEED} is not 1.0"
    )


def test_synth_code_chunk_uses_code_speed_if_tagged(tmp_path: Path) -> None:
    """_synth_one_chunk_wav still honours __VOICE:code|| if one were emitted."""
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
            code_chunk = f"__VOICE:{CODE_PSEUDO_VOICE}||x  equals  1"
            svc._synth_one_chunk_wav(code_chunk)

    assert speeds_used, "kokoro.create was not called"
    assert speeds_used[0] == pytest.approx(CODE_SPEED, rel=0.01), (
        f"Expected CODE_SPEED ({CODE_SPEED}), got {speeds_used[0]}"
    )


def test_synth_normal_chunk_uses_normal_speed(tmp_path: Path) -> None:
    """Plain prose chunks use speed=1.0."""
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
