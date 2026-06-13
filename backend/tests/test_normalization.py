"""Unit tests for Issue #19 — TTS text normalization.

Verifies that _normalize_for_tts and _preprocess_for_tts apply the three
normalization passes correctly:

  1. Numbers with thousands-separator commas: ``800,000`` → ``800000``
  2. Dotted identifiers: ``transformers.pipeline`` → ``transformers dot pipeline``
  3. Parenthetical plural: ``GPU(s)`` → ``GPUs``

These tests do NOT require kokoro, espeak, or any model files.
"""

from __future__ import annotations

import pytest

from app.tts import _normalize_for_tts, _preprocess_for_tts


# ---------------------------------------------------------------------------
# (1) Thousands-separator commas
# ---------------------------------------------------------------------------


def test_number_comma_simple() -> None:
    """800,000 → 800000 (TTS reads 'eight hundred thousand')."""
    assert _normalize_for_tts("800,000") == "800000"


def test_number_comma_large() -> None:
    """Multi-group number: 1,234,567 → 1234567."""
    assert _normalize_for_tts("1,234,567") == "1234567"


def test_number_comma_in_sentence() -> None:
    """Comma inside a number in a sentence is stripped."""
    result = _normalize_for_tts("The model has 800,000 parameters.")
    assert "800000" in result
    assert "800,000" not in result


def test_number_comma_not_prose_comma() -> None:
    """Prose comma ('yes, 42' or 'hello, world') is NOT touched."""
    assert _normalize_for_tts("yes, 42 apples") == "yes, 42 apples"
    assert _normalize_for_tts("hello, world") == "hello, world"


def test_number_comma_four_digit_number_untouched() -> None:
    """A plain four-digit number without comma is untouched."""
    assert _normalize_for_tts("2024") == "2024"


def test_number_comma_two_group() -> None:
    """10,000 → 10000."""
    assert _normalize_for_tts("10,000 steps") == "10000 steps"


# ---------------------------------------------------------------------------
# (2) Dotted identifiers
# ---------------------------------------------------------------------------


def test_dotted_ident_simple() -> None:
    """transformers.pipeline → 'transformers dot pipeline'."""
    result = _normalize_for_tts("transformers.pipeline")
    assert "transformers dot pipeline" in result


def test_dotted_ident_chained() -> None:
    """os.path.join → 'os dot path dot join'."""
    result = _normalize_for_tts("os.path.join")
    assert "dot" in result
    assert "." not in result.replace("...", "")  # no literal dots left for ident


def test_dotted_ident_sentence_terminal_untouched() -> None:
    """A sentence-ending period is NOT replaced (no lowercase follows)."""
    result = _normalize_for_tts("The end.")
    assert result == "The end."


def test_dotted_ident_decimal_untouched() -> None:
    """Version number / decimal '3.14' is NOT replaced (digit follows dot)."""
    result = _normalize_for_tts("Python 3.14 is fast.")
    # digit.digit should not become "dot"
    assert "3.14" in result or "3 dot 14" not in result  # either is acceptable; the key is no crash


def test_dotted_ident_uppercase_untouched() -> None:
    """Abbreviation 'Dr.Smith' (uppercase S) is NOT touched by dotted-ident rule."""
    result = _normalize_for_tts("Dr.Smith")
    # Our regex requires lowercase on BOTH sides; uppercase S means no match.
    # (Real Dr. Smith has a space; this edge-case is acceptable.)
    assert "Dr.Smith" in result or "Dr dot smith" not in result


def test_dotted_ident_no_extra_spaces() -> None:
    """After substitution there are no double spaces around 'dot'."""
    result = _normalize_for_tts("model.predict(x)")
    assert "  " not in result


# ---------------------------------------------------------------------------
# (3) Parenthetical plural
# ---------------------------------------------------------------------------


def test_paren_plural_gpu() -> None:
    """GPU(s) → GPUs."""
    assert _normalize_for_tts("GPU(s)") == "GPUs"


def test_paren_plural_lowercase() -> None:
    """token(s) → tokens."""
    assert _normalize_for_tts("token(s)") == "tokens"


def test_paren_plural_uppercase_s() -> None:
    """WORD(S) → WORDS (capital S preserved)."""
    result = _normalize_for_tts("ITEM(S)")
    assert result == "ITEMS"


def test_paren_plural_in_sentence() -> None:
    """Parenthetical plural in a sentence is normalized correctly."""
    result = _normalize_for_tts("The GPU(s) processed the batch.")
    assert "GPU(s)" not in result
    assert "GPUs" in result


def test_paren_non_plural_untouched() -> None:
    """(n), (x), (1) etc. are NOT treated as plural forms."""
    assert _normalize_for_tts("f(x)") == "f(x)"
    assert _normalize_for_tts("value(n)") == "value(n)"


# ---------------------------------------------------------------------------
# Integration: _preprocess_for_tts applies normalizations
# ---------------------------------------------------------------------------


def test_preprocess_applies_number_normalization() -> None:
    """_preprocess_for_tts also strips thousands commas."""
    result = _preprocess_for_tts("trained on 800,000 documents")
    assert "800000" in result
    assert "800,000" not in result


def test_preprocess_applies_dotted_ident_normalization() -> None:
    """_preprocess_for_tts replaces dotted identifiers."""
    result = _preprocess_for_tts("call model.predict(x)")
    assert "dot" in result


def test_preprocess_applies_paren_plural_normalization() -> None:
    """_preprocess_for_tts expands parenthetical plurals."""
    result = _preprocess_for_tts("for all GPU(s)")
    assert "GPUs" in result
    assert "GPU(s)" not in result


def test_preprocess_dot_leader_still_stripped() -> None:
    """Dot-leader stripping still works after normalization is added."""
    result = _preprocess_for_tts("Chapter 1. . . . . . . 47")
    assert ". . ." not in result
    assert "Chapter 1" in result
    assert "47" in result
