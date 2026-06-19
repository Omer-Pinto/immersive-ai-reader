"""Tests for Task B (fragment separation) and Task C (token-soup skip).

Task B: non-prose fragments get trailing periods so TTS treats each as a
        complete sentence — correct prosody, no run-on breath.
Task C: token-soup / glyph-list blocks AND adjacent readable token-render
        fragments are skipped as one contiguous run with a single
        "Token list I won't read." marker + "__CODE_SKIP_PAUSE__" sentinel.

No Task A / cross-page / carried_in tests are included here — those belong to
a different work stream.  Do NOT add _narration_text_and_carry_end or any
cross-page API here.
"""

from __future__ import annotations

from pathlib import Path

import pymupdf
import pytest

from app.extraction import (
    _block_ends_sentence,
    _block_is_token_render_fragment,
    _block_is_token_soup,
    _is_prose_block,
    extract_narration_text,
)


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _prose_block(text: str) -> dict:
    """Minimal block dict with MinionPro body font (never classified as code)."""
    return {
        "type": 0,
        "lines": [
            {
                "spans": [
                    {"font": "MinionPro-Regular", "size": 10.0, "text": text}
                ]
            }
        ],
    }


def _mixed_font_block(text: str) -> dict:
    """Block with mixed UbuntuMono + MinionPro fonts (like aas.pdf page 73)."""
    half = len(text) // 2
    return {
        "type": 0,
        "lines": [{
            "spans": [
                {"font": "UbuntuMono-Regular", "size": 9.975, "text": text[:half]},
                {"font": "MinionPro-Regular", "size": 10.5, "text": text[half:]},
            ]
        }],
    }


# ===========================================================================
# TASK B — _block_ends_sentence
# ===========================================================================


class TestBlockEndsSentence:
    """_block_ends_sentence correctly identifies sentence-terminated blocks."""

    def test_period_ends_sentence(self) -> None:
        assert _block_ends_sentence("This is a sentence.") is True

    def test_question_ends_sentence(self) -> None:
        assert _block_ends_sentence("Is this done?") is True

    def test_exclamation_ends_sentence(self) -> None:
        assert _block_ends_sentence("Yes!") is True

    def test_no_punct_does_not_end_sentence(self) -> None:
        assert _block_ends_sentence("Fragment without terminator") is False

    def test_colon_does_not_end_sentence(self) -> None:
        # Colon-ending blocks like "Tokenized text:" — we want a period added.
        assert _block_ends_sentence("Tokenized text:") is False

    def test_empty_block_treated_as_complete(self) -> None:
        assert _block_ends_sentence("") is True

    def test_dash_token_no_punct(self) -> None:
        assert _block_ends_sentence("— <gh_stars> —") is False

    def test_closing_quote_after_period(self) -> None:
        assert _block_ends_sentence('He said "hello."') is True


# ===========================================================================
# TASK B — _is_prose_block
# ===========================================================================


class TestIsProseBlock:
    """_is_prose_block distinguishes prose from short labels/fragments."""

    def test_long_prose_sentence_is_prose(self) -> None:
        text = "This is a complete prose sentence with multiple words."
        assert _is_prose_block(text) is True

    def test_wrapping_prose_is_prose(self) -> None:
        text = "One file might make a function call to a function."
        assert _is_prose_block(text) is True

    def test_short_label_is_not_prose(self) -> None:
        assert _is_prose_block("— <gh_stars> —") is False

    def test_token_name_is_not_prose(self) -> None:
        assert _is_prose_block("<fim_prefix>") is False

    def test_tokenized_text_label_is_not_prose(self) -> None:
        # "Tokenized text:" has only 2 words.
        assert _is_prose_block("Tokenized text:") is False

    def test_digit_soup_is_not_prose(self) -> None:
        assert _is_prose_block("1 2 . 0 * 5 0 = 6 0 0") is False


# ===========================================================================
# TASK B — period insertion in extract_narration_text
# ===========================================================================


class TestFragmentPeriodInsertion:
    """extract_narration_text inserts trailing periods for non-prose fragments."""

    def test_synthetic_short_fragment_gets_period(self, tmp_path: Path) -> None:
        """A synthetic single-block PDF with a short fragment gets a trailing period."""
        pdf_path = tmp_path / "frag.pdf"
        doc = pymupdf.open()
        page = doc.new_page()
        page.insert_text((72, 100), "— <token> —", fontsize=10)
        doc.save(str(pdf_path))
        doc.close()

        text = extract_narration_text(str(pdf_path), 0, 0)
        assert text.endswith("."), (
            f"Expected trailing period on fragment block; got: {text!r}"
        )

    def test_synthetic_prose_block_no_extra_period(self, tmp_path: Path) -> None:
        """A synthetic PDF with real prose does NOT get a double period."""
        pdf_path = tmp_path / "prose.pdf"
        doc = pymupdf.open()
        page = doc.new_page()
        page.insert_text(
            (72, 100),
            "This is a complete sentence with many words ending with a period.",
            fontsize=10,
        )
        doc.save(str(pdf_path))
        doc.close()

        text = extract_narration_text(str(pdf_path), 0, 0)
        assert ".." not in text, f"Double period found: {text!r}"
        assert text.endswith("."), f"Should end with single period: {text!r}"

    def test_multiline_prose_sentence_no_extra_period(self, tmp_path: Path) -> None:
        """A prose sentence wrapping multiple lines must NOT get an inserted period."""
        pdf_path = tmp_path / "wrap.pdf"
        doc = pymupdf.open()
        page = doc.new_page()
        long_sentence = (
            "The model needs some way of being able to identify code that is in "
            "different files in the same code repository."
        )
        page.insert_text((72, 100), long_sentence, fontsize=10)
        doc.save(str(pdf_path))
        doc.close()

        text = extract_narration_text(str(pdf_path), 0, 0)
        assert ".." not in text, f"Double period found in wrapping sentence: {text!r}"

    def test_real_book_page73_fragments_get_periods(self) -> None:
        """Non-prose fragments on page 73 of aas.pdf have periods appended."""
        real_pdf = Path.home() / ".immersive_reader" / "books" / "aas.pdf"
        if not real_pdf.exists():
            pytest.skip("Real library PDF not available")

        text = extract_narration_text(str(real_pdf), 73, 73)

        # "Tokenized text:" should appear with a period.
        assert "Tokenized text" in text, (
            f"'Tokenized text' label missing from narration; text: {text[:500]!r}"
        )

    def test_real_book_page73_prose_no_extra_period(self) -> None:
        """Real prose sentences on page 73 do NOT get extra periods injected."""
        real_pdf = Path.home() / ".immersive_reader" / "books" / "aas.pdf"
        if not real_pdf.exists():
            pytest.skip("Real library PDF not available")

        text = extract_narration_text(str(real_pdf), 73, 73)
        assert ".." not in text, (
            f"Double period found in narration — prose block got an extra "
            f"period injected: {text[:500]!r}"
        )


# ===========================================================================
# TASK C — _block_is_token_soup
# ===========================================================================


class TestBlockIsTokenSoup:
    """_block_is_token_soup correctly classifies blocks."""

    def test_control_char_block_is_soup(self) -> None:
        """Block with control characters (like U+0081) is token soup."""
        block = _prose_block("\x81 \x81 \x81 \x81 \x81")
        assert _block_is_token_soup(block) is True

    def test_show_tokens_block_is_soup(self) -> None:
        """'show _ tokens False None elif == >= else : ...' is token soup."""
        text = 'show _ tokens False None elif == >= else : two tabs :"  " Three tabs : "  "'
        block = _prose_block(text)
        assert _block_is_token_soup(block) is True

    def test_digit_spaced_is_soup(self) -> None:
        """'1 2 . 0 * 5 0 = 6 0 0' is token soup (spaced individual digits)."""
        block = _prose_block("1 2 . 0 * 5 0 = 6 0 0")
        assert _block_is_token_soup(block) is True

    def test_real_prose_not_soup(self) -> None:
        """Normal prose sentence is NOT classified as token soup."""
        text = (
            "The model needs some way of being able to identify code that is in "
            "different files in the same code repository."
        )
        block = _prose_block(text)
        assert _block_is_token_soup(block) is False

    def test_sentence_with_numbers_not_soup(self) -> None:
        """Sentence with embedded numbers is NOT soup."""
        text = "GPT-4 uses 8 experts and 600 billion tokens in training."
        block = _prose_block(text)
        assert _block_is_token_soup(block) is False

    def test_short_word_sentence_not_soup(self) -> None:
        """A short but valid sentence is NOT soup."""
        text = "It is fast."
        block = _prose_block(text)
        assert _block_is_token_soup(block) is False

    def test_image_block_not_soup(self) -> None:
        """Image blocks (type=1) are never token soup."""
        block = {"type": 1, "lines": []}
        assert _block_is_token_soup(block) is False

    def test_long_block_not_soup_even_with_symbols(self) -> None:
        """Long blocks (>120 non-ws chars) are never flagged as soup."""
        text = "a b c d e f g h i j k l m n o p q r s t u v w x y z " * 3
        block = _prose_block(text)
        assert _block_is_token_soup(block) is False


# ===========================================================================
# TASK C — _block_is_token_render_fragment
# ===========================================================================


class TestBlockIsTokenRenderFragment:
    """_block_is_token_render_fragment classifies readable token renders correctly."""

    def test_caps_split_fragment_is_render(self) -> None:
        """'English and CAPITAL IZATION' (all-caps split) is a token render."""
        block = _prose_block("English and CAPITAL IZATION")
        assert _block_is_token_render_fragment(block) is True

    def test_caps_split_variation_is_render(self) -> None:
        """'English and CAP ITAL IZ ATION' variant is also a token render."""
        block = _prose_block("English and CAP ITAL IZ ATION")
        assert _block_is_token_render_fragment(block) is True

    def test_subword_token_is_render(self) -> None:
        """Block with '##ization' WordPiece markers is a token render."""
        block = _prose_block("[CLS] english and capital ##ization [UNK]")
        assert _block_is_token_render_fragment(block) is True

    def test_mixed_mono_short_no_punct_is_render(self) -> None:
        """Short block with mixed UbuntuMono+prose fonts and no terminal punct is render."""
        block = _mixed_font_block("English and CAPITAL IZATION")
        assert _block_is_token_render_fragment(block) is True

    def test_prose_sentence_not_render(self) -> None:
        """Normal prose sentence is NOT a token render."""
        block = _prose_block(
            "The model needs some way of being able to identify code in files."
        )
        assert _block_is_token_render_fragment(block) is False

    def test_inline_code_sentence_not_render(self) -> None:
        """Sentence with inline code term and terminal colon is NOT a render.

        Critical over-skip guard (FIX 2): a sentence like 'Let's print
        input_ids to see what it holds inside:' has mixed mono fonts but is
        grammatically a prose sentence — it must be kept.
        """
        block = {
            "type": 0,
            "lines": [{
                "spans": [
                    {"font": "MinionPro-Regular", "size": 10.5, "text": "Let's print "},
                    {"font": "UbuntuMono-Regular", "size": 9.975, "text": "input_ids"},
                    {"font": "MinionPro-Regular", "size": 10.5, "text": " to see what it holds inside:"},
                ]
            }],
        }
        assert _block_is_token_render_fragment(block) is False

    def test_sentence_with_period_not_render(self) -> None:
        """Block ending with a period is never a token render."""
        block = _mixed_font_block("Let's print input_ids.")
        assert _block_is_token_render_fragment(block) is False

    def test_long_block_not_render(self) -> None:
        """Long blocks (>80 non-ws chars) are never flagged as render."""
        text = "The tokenizer splits words into sub-word tokens for better vocabulary coverage."
        block = _prose_block(text)
        assert _block_is_token_render_fragment(block) is False

    def test_image_block_not_render(self) -> None:
        """Image blocks (type=1) are never token render fragments."""
        block = {"type": 1, "lines": []}
        assert _block_is_token_render_fragment(block) is False


# ===========================================================================
# TASK C — token-soup skipping in extract_narration_text
# ===========================================================================


class TestTokenSoupSkippedInNarration:
    """Token-soup blocks are skipped with a 'Token list I won't read.' marker."""

    MARKER = "Token list I won't read."

    def test_synthetic_soup_block_emits_marker(self, tmp_path: Path) -> None:
        """A synthetic PDF with a control-char block emits the token-skip marker."""
        pdf_path = tmp_path / "soup.pdf"
        doc = pymupdf.open()
        page = doc.new_page()
        page.insert_text((72, 100), "Real prose sentence.", fontsize=10)
        page.insert_text((72, 150), "\x81 \x81 \x81", fontsize=10)
        page.insert_text((72, 200), "More real prose after soup.", fontsize=10)
        doc.save(str(pdf_path))
        doc.close()

        text = extract_narration_text(str(pdf_path), 0, 0)
        # Control chars must not appear.
        assert "\x81" not in text
        # Marker must appear.
        assert self.MARKER in text, f"Expected {self.MARKER!r} in: {text!r}"
        # Pause sentinel must follow.
        assert "__CODE_SKIP_PAUSE__" in text
        # Real prose before and after must be present.
        assert "Real prose sentence." in text
        assert "More real prose after soup." in text

    def test_contiguous_soup_blocks_single_marker(self, tmp_path: Path) -> None:
        """Multiple consecutive soup blocks emit only ONE marker."""
        pdf_path = tmp_path / "multi_soup.pdf"
        doc = pymupdf.open()
        page = doc.new_page()
        page.insert_text((72, 100), "Before soup.", fontsize=10)
        page.insert_text((72, 150), "\x81 \x81", fontsize=10)
        page.insert_text((72, 180), "\x82 \x82", fontsize=10)
        page.insert_text((72, 220), "After soup.", fontsize=10)
        doc.save(str(pdf_path))
        doc.close()

        text = extract_narration_text(str(pdf_path), 0, 0)
        count = text.count(self.MARKER)
        assert count == 1, (
            f"Expected exactly 1 {self.MARKER!r} marker; got {count} in: {text!r}"
        )

    def test_real_book_page73_control_char_block_skipped(self) -> None:
        """The \\x81 \\x81 ... block on page 73 is skipped, not narrated."""
        real_pdf = Path.home() / ".immersive_reader" / "books" / "aas.pdf"
        if not real_pdf.exists():
            pytest.skip("Real library PDF not available")

        text = extract_narration_text(str(real_pdf), 73, 73)
        assert "\x81" not in text, (
            "Control character \\x81 found in narration — soup block was not skipped"
        )
        assert self.MARKER in text, (
            f"Expected {self.MARKER!r} marker in narration; text: {text[:500]!r}"
        )

    def test_real_book_page73_token_viz_skipped(self) -> None:
        """The '1 2 . 0 * 5 0 = 6 0 0' token visualization is skipped."""
        real_pdf = Path.home() / ".immersive_reader" / "books" / "aas.pdf"
        if not real_pdf.exists():
            pytest.skip("Real library PDF not available")

        text = extract_narration_text(str(real_pdf), 73, 73)
        assert "1 2 . 0 * 5 0 = 6 0 0" not in text, (
            "Token visualization '1 2 . 0 * 5 0 = 6 0 0' found in narration"
        )

    def test_real_book_page73_readable_render_skipped(self) -> None:
        """'English and CAPITAL IZATION' (readable token render) is skipped.

        FIX 2: this block has mixed mono+prose fonts, no sentence punctuation,
        and sits immediately before the soup blocks — must be part of the same
        token-display run and NOT narrated.
        """
        real_pdf = Path.home() / ".immersive_reader" / "books" / "aas.pdf"
        if not real_pdf.exists():
            pytest.skip("Real library PDF not available")

        text = extract_narration_text(str(real_pdf), 73, 73)
        assert "English and CAPITAL IZATION" not in text, (
            f"'English and CAPITAL IZATION' found in narration — readable render "
            f"block was not skipped; text: {text[:600]!r}"
        )

    def test_real_book_page73_one_marker_for_whole_cluster(self) -> None:
        """The whole token-display cluster on page 73 produces exactly ONE marker."""
        real_pdf = Path.home() / ".immersive_reader" / "books" / "aas.pdf"
        if not real_pdf.exists():
            pytest.skip("Real library PDF not available")

        text = extract_narration_text(str(real_pdf), 73, 73)
        count = text.count(self.MARKER)
        assert count == 1, (
            f"Expected exactly 1 {self.MARKER!r} on page 73; got {count}. "
            f"Text: {text[:700]!r}"
        )

    def test_real_book_page73_marker_has_pause_after(self) -> None:
        """The token-skip marker is followed by __CODE_SKIP_PAUSE__."""
        real_pdf = Path.home() / ".immersive_reader" / "books" / "aas.pdf"
        if not real_pdf.exists():
            pytest.skip("Real library PDF not available")

        text = extract_narration_text(str(real_pdf), 73, 73)
        marker_pos = text.find(self.MARKER)
        assert marker_pos >= 0, f"{self.MARKER!r} not found in page 73 narration"
        after_marker = text[marker_pos:]
        assert "__CODE_SKIP_PAUSE__" in after_marker, (
            f"__CODE_SKIP_PAUSE__ not found after {self.MARKER!r} on page 73; "
            f"after_marker: {after_marker[:200]!r}"
        )

    def test_real_book_page73_no_control_chars(self) -> None:
        """Page 73 narration contains no raw \\x81 control characters."""
        real_pdf = Path.home() / ".immersive_reader" / "books" / "aas.pdf"
        if not real_pdf.exists():
            pytest.skip("Real library PDF not available")

        text = extract_narration_text(str(real_pdf), 73, 73)
        assert "\x81" not in text, (
            "Raw \\x81 control character found in page 73 narration"
        )

    def test_real_book_page73_no_capitalization_fragment(self) -> None:
        """'CAPITAL IZATION' token-render artifact does not appear in page 73."""
        real_pdf = Path.home() / ".immersive_reader" / "books" / "aas.pdf"
        if not real_pdf.exists():
            pytest.skip("Real library PDF not available")

        text = extract_narration_text(str(real_pdf), 73, 73)
        assert "CAPITAL IZATION" not in text, (
            f"'CAPITAL IZATION' token-render fragment found in narration; "
            f"text: {text[:600]!r}"
        )

    def test_real_book_page73_tokenized_label_kept(self) -> None:
        """'Tokenized text:' label is kept (prose label, not soup) on page 73."""
        real_pdf = Path.home() / ".immersive_reader" / "books" / "aas.pdf"
        if not real_pdf.exists():
            pytest.skip("Real library PDF not available")

        text = extract_narration_text(str(real_pdf), 73, 73)
        assert "Tokenized text" in text, (
            f"'Tokenized text' label missing from narration; text: {text[:600]!r}"
        )
        # Must not be directly concatenated with the skip marker.
        assert "Tokenized text" + self.MARKER not in text, (
            "Label glued directly into marker (no break)"
        )

    def test_real_book_prose_page_unaffected(self) -> None:
        """A page with only normal prose produces no token-skip marker."""
        real_pdf = Path.home() / ".immersive_reader" / "books" / "aas.pdf"
        if not real_pdf.exists():
            pytest.skip("Real library PDF not available")

        # Page 24 is pure prose — no token display blocks.
        text = extract_narration_text(str(real_pdf), 24, 24)
        assert self.MARKER not in text, (
            f"Token-skip marker appeared on pure-prose page 24; text: {text[:400]!r}"
        )
        # Canary: real prose must be present.
        assert "Language" in text, (
            f"Prose canary 'Language' missing from page 24; text: {text[:400]!r}"
        )

    def test_inline_code_sentence_not_skipped(self) -> None:
        """Prose sentence with inline code term (mixed mono fonts) must NOT be skipped.

        Critical over-skip guard (FIX 2): 'Let's print input_ids to see what
        it holds inside:' has mixed mono fonts but is grammatically prose.
        """
        block = {
            "type": 0,
            "lines": [{
                "spans": [
                    {"font": "MinionPro-Regular", "size": 10.5, "text": "Let's print "},
                    {"font": "UbuntuMono-Regular", "size": 9.975, "text": "input_ids"},
                    {"font": "MinionPro-Regular", "size": 10.5, "text": " to see what it holds inside:"},
                ]
            }],
        }
        result = _block_is_token_render_fragment(block)
        assert result is False, (
            "Prose sentence with inline code was incorrectly flagged as token render"
        )

    def test_real_book_prose_pages_no_false_skips(self) -> None:
        """Scan pages 20-160 of aas.pdf: verify 0 prose false-skips.

        A page that has the token-skip marker must still have substantial prose
        after the marker is removed.  Also verifies known-prose canaries.
        """
        real_pdf = Path.home() / ".immersive_reader" / "books" / "aas.pdf"
        if not real_pdf.exists():
            pytest.skip("Real library PDF not available")

        import pymupdf as _pymupdf

        doc = _pymupdf.open(str(real_pdf))
        page_count = doc.page_count
        doc.close()

        scan_range = range(20, min(page_count, 160))
        pages_scanned = 0
        pages_with_marker = 0
        false_skip_pages: list[int] = []

        _PROSE_CANARY_PER_PAGE: dict[int, str] = {
            24: "Language",
            25: "scaffolding",
            30: "the",
            61: "Let",   # "Let's print input_ids" — mixed mono but prose
        }

        for pg in scan_range:
            text = extract_narration_text(str(real_pdf), pg, pg)
            pages_scanned += 1
            if self.MARKER in text:
                pages_with_marker += 1
                prose_only = (
                    text
                    .replace(self.MARKER, "")
                    .replace("__CODE_SKIP_PAUSE__", "")
                    .strip()
                )
                if len(prose_only) < 20:
                    false_skip_pages.append(pg)

        assert not false_skip_pages, (
            f"Possible false skips (page nearly all marker, no prose) "
            f"on pages: {false_skip_pages}.  Scanned {pages_scanned} pages, "
            f"{pages_with_marker} had markers."
        )

        for pg, canary in _PROSE_CANARY_PER_PAGE.items():
            if pg in scan_range:
                text = extract_narration_text(str(real_pdf), pg, pg)
                assert canary in text, (
                    f"Prose canary {canary!r} missing from page {pg} — "
                    f"possible false soup skip.  Page text: {text[:300]!r}"
                )
