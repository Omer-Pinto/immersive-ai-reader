"""Unit tests for extraction.py — heading/caption narration (Issues #2, #9, #10).

These tests do NOT require the kokoro model or a real library PDF.
They create minimal in-memory PDFs via PyMuPDF and verify the extraction
behaviour: headings should appear in the narration text preceded by "Title",
captions should be included in reading order, and heading blocks should be
followed by the __HEADING_PAUSE__ sentinel so tts.py can insert audible silence.
"""

from __future__ import annotations

import io
import tempfile
from pathlib import Path

import pymupdf
import pytest

from app.extraction import (
    _block_is_caption,
    _block_is_footer_or_header,
    _block_is_heading,
    _normalize_heading_text,
    extract_narration_text,
)


# ---------------------------------------------------------------------------
# Unit tests for block classifiers
# ---------------------------------------------------------------------------


def _make_span(font: str, size: float, text: str = "x") -> dict:
    return {"font": font, "size": size, "text": text}


def _make_block(spans: list[dict]) -> dict:
    return {
        "type": 0,
        "lines": [{"spans": spans}],
    }


def test_footer_font_small_is_footer() -> None:
    """MyriadPro-SemiboldCond at 9pt → footer (should be filtered)."""
    block = _make_block([_make_span("MyriadPro-SemiboldCond", 9.0, "4 | Chapter 1")])
    assert _block_is_footer_or_header(block) is True


def test_heading_font_large_is_not_footer() -> None:
    """MyriadPro-SemiboldCond at 18.9pt → heading (must NOT be filtered as footer)."""
    block = _make_block([_make_span("MyriadPro-SemiboldCond", 18.9, "What Is Language AI?")])
    assert _block_is_footer_or_header(block) is False


def test_heading_font_large_is_heading() -> None:
    """MyriadPro-SemiboldCond at 18.9pt → classified as heading."""
    block = _make_block([_make_span("MyriadPro-SemiboldCond", 18.9, "What Is Language AI?")])
    assert _block_is_heading(block) is True


def test_body_font_large_is_not_heading() -> None:
    """MinionPro-Regular even at 12pt is body text, not a heading."""
    block = _make_block([_make_span("MinionPro-Regular", 12.0, "Some body text.")])
    assert _block_is_heading(block) is False


def test_normalize_heading_adds_period() -> None:
    """Headings without trailing punctuation get a period appended."""
    # After Issue #10 the heading is prefixed with "Title. ", so the full
    # string starts with that and ends with a period.
    result_q = _normalize_heading_text("What Is Language AI?")
    assert result_q.startswith("Title. ")
    assert "What Is Language AI?" in result_q

    result_plain = _normalize_heading_text("Prerequisites")
    assert result_plain.startswith("Title. ")
    assert result_plain.endswith(".")

    result_dot = _normalize_heading_text("API Keys.")
    assert result_dot.startswith("Title. ")
    assert "API Keys." in result_dot


def test_normalize_heading_collapses_newlines() -> None:
    """Internal newlines in heading text are collapsed to spaces."""
    text = "CHAPTER 1\nAn Introduction to LLMs"
    result = _normalize_heading_text(text)
    assert "\n" not in result
    assert "CHAPTER 1" in result


def test_normalize_heading_announces_title() -> None:
    """_normalize_heading_text always prepends 'Title. ' (Issue #10)."""
    result = _normalize_heading_text("Understanding Transformers")
    assert result.startswith("Title. "), f"Expected 'Title. ' prefix, got: {result!r}"


# ---------------------------------------------------------------------------
# Issue #9: caption blocks are classified correctly and included in narration
# ---------------------------------------------------------------------------


def test_caption_block_is_detected() -> None:
    """A block starting with 'Figure N.' is classified as a caption."""
    block = _make_block([
        _make_span("MinionPro-It", 9.5, "Figure 2-2. High-level view of a language model.")
    ])
    assert _block_is_caption(block) is True


def test_caption_block_table_is_detected() -> None:
    """A block starting with 'Table N.' is also classified as a caption."""
    block = _make_block([
        _make_span("MinionPro-It", 9.5, "Table 3-1. Benchmark results.")
    ])
    assert _block_is_caption(block) is True


def _create_test_pdf_with_caption(tmp_path: Path) -> Path:
    """Create a one-page PDF with body text and a Figure caption.

    The caption is rendered at 10.5pt (above the footer threshold of 9.5pt)
    so that the footer heuristic does not filter it out when using Helvetica
    (which is not in the body-font list).
    """
    pdf_path = tmp_path / "caption_test.pdf"
    doc = pymupdf.open()
    page = doc.new_page()
    page.insert_text((72, 72), "Body text before the figure.", fontsize=10)
    # Use a font size above _FOOTER_MAX_SIZE (9.5pt) so the heuristic does
    # not misclassify this block as a running footer.
    page.insert_text((72, 200), "Figure 1. A diagram showing the architecture.", fontsize=10.5)
    page.insert_text((72, 240), "Body text after the figure.", fontsize=10)
    doc.save(str(pdf_path))
    doc.close()
    return pdf_path


def test_caption_text_is_included_in_narration(tmp_path: Path) -> None:
    """Caption text must appear in the narration output (Issue #9)."""
    pdf_path = _create_test_pdf_with_caption(tmp_path)
    text = extract_narration_text(str(pdf_path), 0, 0)
    assert "diagram showing the architecture" in text or "Figure 1" in text, (
        f"Caption text missing from narration; got: {text!r}"
    )


def test_caption_real_book_included() -> None:
    """Caption text on a page with figures is present in narration output (Issue #9)."""
    real_pdf = Path.home() / ".immersive_reader" / "books" / "aas.pdf"
    if not real_pdf.exists():
        pytest.skip("Real library PDF not available")

    # Page 30 of the O'Reilly LLM book typically has a figure with a caption.
    # We check a range to find any page that contains a caption.
    found_caption = False
    for pg in range(28, 45):
        text = extract_narration_text(str(real_pdf), pg, pg)
        if "Figure" in text or "Table" in text:
            found_caption = True
            break
    assert found_caption, (
        "Expected at least one page with 'Figure'/'Table' caption text in narration"
    )


# ---------------------------------------------------------------------------
# Issue #10: heading sentinel is emitted so tts.py can insert audible silence
# ---------------------------------------------------------------------------


def test_heading_sentinel_in_narration_output() -> None:
    """A page with a heading emits __HEADING_PAUSE__ in the narration text."""
    real_pdf = Path.home() / ".immersive_reader" / "books" / "aas.pdf"
    if not real_pdf.exists():
        pytest.skip("Real library PDF not available")

    # Page 25 has a heading 'What Is Language AI?' (18.9pt MyriadPro-SemiboldCond)
    text = extract_narration_text(str(real_pdf), 25, 25)
    assert "__HEADING_PAUSE__" in text, (
        "Expected __HEADING_PAUSE__ sentinel after heading block; "
        f"got text (first 300 chars): {text[:300]!r}"
    )


def test_heading_title_prefix_in_narration_output() -> None:
    """Each heading in narration is preceded by the word 'Title' (Issue #10)."""
    real_pdf = Path.home() / ".immersive_reader" / "books" / "aas.pdf"
    if not real_pdf.exists():
        pytest.skip("Real library PDF not available")

    text = extract_narration_text(str(real_pdf), 25, 25)
    assert "Title." in text or "Title. " in text, (
        f"Expected 'Title.' prefix before heading; got (first 300): {text[:300]!r}"
    )


# ---------------------------------------------------------------------------
# Integration: extract_narration_text with a synthetic PDF
# ---------------------------------------------------------------------------


def _create_test_pdf_with_heading(tmp_path: Path) -> Path:
    """Create a one-page PDF with a MyriadPro-SemiboldCond-size heading block
    followed by body text, using PyMuPDF.

    Because we cannot embed arbitrary fonts in a unit test, we use the built-in
    Helvetica for both.  The heading is identified by font SIZE (> _HEADING_MIN_SIZE)
    via the _block_is_heading logic — so we just need a block with a large font.

    NOTE: For Helvetica-based PDFs (like the fixture) the heading font check
    won't match our _HEADING_FONTS list, so this test focuses on _normalize_heading_text
    and the double-newline separator rather than the font-based classifier.
    We directly test the classifier with synthetic span dicts above.
    """
    pdf_path = tmp_path / "heading_test.pdf"
    doc = pymupdf.open()  # new empty document
    page = doc.new_page()
    # Insert text blocks: first a large heading-size line, then body text
    page.insert_text((72, 72), "Limited Resources Are All You Need", fontsize=20)
    page.insert_text((72, 120), "This is the body of the section.", fontsize=10)
    doc.save(str(pdf_path))
    doc.close()
    return pdf_path


def test_extract_narration_text_returns_nonempty(tmp_path: Path) -> None:
    """extract_narration_text returns text for a simple page."""
    pdf_path = _create_test_pdf_with_heading(tmp_path)
    text = extract_narration_text(str(pdf_path), 0, 0)
    assert text.strip() != ""
    assert "body of the section" in text


def test_heading_terminator_present_in_narration() -> None:
    """Headings found in the real LLM book are terminated with a period.

    Skipped when the real library PDF is absent (CI environment).
    """
    real_pdf = Path.home() / ".immersive_reader" / "books" / "aas.pdf"
    if not real_pdf.exists():
        pytest.skip("Real library PDF not available")

    # Page 25 has the heading 'What Is Language AI?' (18.9pt MyriadPro-SemiboldCond)
    text = extract_narration_text(str(real_pdf), 25, 25)
    assert "What Is Language AI?" in text, "Heading should appear in narration text"

    # Heading should be separated from body by a double newline (paragraph break)
    idx = text.find("What Is Language AI?")
    assert idx >= 0
    after_heading = text[idx + len("What Is Language AI?"):]
    # After the heading (and its period) there should be a paragraph break
    assert "\n\n" in after_heading or after_heading.lstrip().startswith("\n"), (
        f"Expected paragraph break after heading, got: {after_heading[:80]!r}"
    )


def test_heading_not_merged_into_body() -> None:
    """Chapter title on page 24 is not concatenated into the first body sentence."""
    real_pdf = Path.home() / ".immersive_reader" / "books" / "aas.pdf"
    if not real_pdf.exists():
        pytest.skip("Real library PDF not available")

    text = extract_narration_text(str(real_pdf), 24, 24)
    # The heading and first body word must NOT be jammed together without a gap
    assert "ModelsHumanity" not in text, (
        "Heading must be separated from body text (no run-together)"
    )
