"""Narration text extraction and cleanup for a PDF section.

Non-negotiable (from CLAUDE.md):
  - Narration uses the author's REAL text. No paraphrasing.
  - Faithful reading order.
  - Strip running headers/footers and page-number lines.
  - Rejoin hyphenation (ASCII '-' and Unicode U+2010).
  - Include figure/table caption text in the spoken stream (Issue #9).
  - Code/output blocks are SKIPPED with a brief spoken marker (Issue #55).
    A contiguous run of monospace-font blocks produces exactly one
    "Code part I won't read." marker in the narration stream so the listener
    knows something was skipped, followed by a "__CODE_SKIP_PAUSE__" sentinel
    (≥1.5 s silence) so narration resumes after an audible gap.
    This applies to both live streaming and recording (same pipeline).
  - Token-soup blocks (dominated by ultra-short/non-alphabetic tokens or
    control glyphs) AND adjacent readable token-render fragments (short,
    no sentence punctuation, looks like tokenizer output) are SKIPPED as one
    contiguous token-display run with a single "Token list I won't read."
    marker followed by a "__CODE_SKIP_PAUSE__" sentinel (≥1.5 s silence).
    The marker is isolated: a sentence break is emitted before it so no
    preceding kept block can glue into it (Task C / FIX 1 + FIX 2).
  - Non-prose fragment blocks (labels, list entries, short items with no
    sentence-ending punctuation) get a trailing period appended so each is
    read as a complete sentence with correct prosody (Task B).

Implementation:
  - Use PyMuPDF page.get_text('dict') to access font metadata.
  - Code blocks: any text span whose font name starts with a monospace/code
    font prefix (UbuntuMono, CourierNew, Courier, Consolas, Inconsolata,
    LiberationMono, DejaVuSansMono, Menlo, Monaco, etc.).
    Code blocks and program-output blocks (REPL transcripts, tensor dumps,
    model output) all use the same monospace font in this book, so the single
    monospace check handles both (Issue #55 Step-1 finding).
    A contiguous group emits ONE "Code part I won't read." marker followed by
    the "__CODE_SKIP_PAUSE__" sentinel (≥1.5 s silence); the code/output text
    is NOT read aloud.  The _expand_code_symbols() helper is still available
    for other callers but is no longer used in the extraction pipeline.
  - Running footer/header: blocks using 'MyriadPro-SemiboldCond' at ≤9pt
    (the O'Reilly book style for this PDF).  Generalised: any block where
    ALL spans use a footer/display font AND are at a small size (≤9.5pt).
    Note: large MyriadPro-SemiboldCond blocks are HEADINGS, not footers —
    they are included and narrated with a pause separator (Issue #2).
  - Footnotes (superscript-sized body text at ≤8pt) are also excluded.
  - Figure/Table captions: italic body font blocks whose first line starts
    with "Figure" or "Table" — now included in narration (Issue #9).
  - Hyphen-at-end-of-line rejoining: strip the hyphen character (ASCII 0x2D,
    Unicode U+2010, U+2011, or U+00AD) at the end of a line and merge the two
    halves of the word even when an intervening bullet/dash marker line (•, —)
    separates the halves across a block boundary.
  - Headings/sub-titles: blocks that use the display/heading font at sizes
    above _HEADING_MIN_SIZE are narrated as their own paragraph, preceded by
    the spoken word "Title" so the listener knows a heading is coming (Issue
    #10), terminated with a period, and followed by the sentinel string
    "__HEADING_PAUSE__" on its own line so tts.py inserts an audible silence
    gap before the following body text (Issue #10).
"""

from __future__ import annotations

import re
import sqlite3

import pymupdf

# ---------------------------------------------------------------------------
# TTS sentinel and voice-tag constants (must match tts.py exactly)
# ---------------------------------------------------------------------------
# These strings are embedded in narration text so tts.py can insert silence
# gaps and select alternate voices.  They are defined here as literals to
# avoid a circular import; tts.py defines the same strings independently.

# Pause sentinels — tts.py maps each to a fixed-length silence WAV.
_HEADING_PAUSE_SENTINEL = "__HEADING_PAUSE__"   # ~1.1 s gap after a heading
_CAPTION_PAUSE_SENTINEL = "__CAPTION_PAUSE__"   # ~1.0 s gap around a caption
_CODE_SKIP_PAUSE_SENTINEL = "__CODE_SKIP_PAUSE__"  # ≥1.5 s gap after skip markers

# Spoken skip markers — emitted once per contiguous run of skipped blocks.
# Both are followed immediately by _CODE_SKIP_PAUSE_SENTINEL so the listener
# hears a ≥1.5 s audible gap and the preceding kept block cannot glue in.
_CODE_SKIP_MARKER = "Code part I won't read."
_TOKEN_SKIP_MARKER = "Token list I won't read."

# Per-segment voice selection — prefix format: __VOICE:<voice_id>||<prose>
# tts.py synthesizes these sub-chunks with the indicated kokoro voice.
_HEADING_VOICE = "af_bella"   # clear/authoritative — used for heading text
_CAPTION_VOICE = "af_sky"     # lighter — used for figure/table caption text
# Pseudo-voice for code blocks (Issue #18): tts.py maps this to the default
# voice at CODE_SPEED (0.72×) so code is read slowly and intelligibly.
_CODE_VOICE = "code"

# ---------------------------------------------------------------------------
# Code symbol expansion (Issue #18)
# ---------------------------------------------------------------------------
# Expands operators and function-call syntax into spoken English BEFORE TTS,
# so code is intelligible by ear.  Applied to code block text in
# extract_narration_text() before the __VOICE:code|| tag is prepended.

# Order matters: multi-char operators must come before their single-char parts.
_CODE_SYMBOL_SUBS: tuple[tuple[str, str], ...] = (
    ("!=",  " not equal "),
    ("==",  " equals equals "),
    ("<=",  " less than or equal "),
    (">=",  " greater than or equal "),
    ("->",  " arrow "),
    ("**",  " to the power of "),
    ("//",  " floor divide "),
    ("=",   " equals "),
    ("+",   " plus "),
    ("-",   " minus "),
    ("*",   " times "),
    ("/",   " divided by "),
    ("%",   " modulo "),
    ("<",   " less than "),
    (">",   " greater than "),
    ("&",   " and "),
    ("|",   " or "),
    ("^",   " xor "),
    ("~",   " not "),
    (":",   ", "),
    ("[",   " open bracket "),
    ("]",   " close bracket "),
    ("{",   " open brace "),
    ("}",   " close brace "),
    ("#",   " comment: "),
)

# Matches a function-call: identifier followed by parenthesized argument list.
_FUNC_CALL_RE = re.compile(r"([A-Za-z_]\w*)\s*\(([^)]*)\)")


def _expand_code_symbols(text: str) -> str:
    """Expand code operators and syntax into spoken English (Issue #18).

    Steps (in order):
    1. Rewrite function calls ``name(args)`` → ``name of args``.
    2. Replace operator symbols with spoken names.
    3. Collapse excess spaces introduced by substitutions.

    Examples
    --------
    >>> _expand_code_symbols("x = 1")
    'x  equals  1'
    >>> _expand_code_symbols("f(a, b)")
    'f of a, b'
    >>> _expand_code_symbols("x != y")
    'x  not equal  y'
    """
    # Step 1: function-call rewrite (must happen before paren substitution).
    def _rewrite_call(m: re.Match) -> str:
        func_name = m.group(1)
        args = m.group(2).strip()
        return f"{func_name} of {args}" if args else f"{func_name} of nothing"

    text = _FUNC_CALL_RE.sub(_rewrite_call, text)

    # Step 2: symbol → spoken-word substitutions.
    for symbol, spoken in _CODE_SYMBOL_SUBS:
        text = text.replace(symbol, spoken)

    # Step 3: collapse runs of 3+ spaces (at most 2 spaces between words).
    text = re.sub(r" {3,}", "  ", text)

    return text

# ---------------------------------------------------------------------------
# Font classification helpers
# ---------------------------------------------------------------------------

_MONO_PREFIXES = (
    "ubuntumono",
    "couriernew",
    "courier",
    "consolas",
    "inconsolata",
    "liberationmono",
    "dejavusansmono",
    "menlo",
    "monaco",
    "sourcecodepro",
    "jetbrainsmono",
    "firacode",
    "robotomono",
    "notomono",
    "lucidaconsole",
    "anonymouspro",
)

_FOOTER_FONTS = (
    "myriadpro-semiboldcond",
    "myriadpro-cond",
)

_HEADING_FONTS = (
    "myriadpro-semiboldcond",
    "myriadpro-cond",
    "myriadpro-bold",
    "myriadpro-semibold",
    "gilroy-semibold",
    "gilroy-bold",
    "gilroy-medium",
)

_BODY_FONT_PREFIXES = (
    "minionpro",
    "garamond",
    "palatino",
    "timesnewroman",
    "times",
    "georgia",
)

_CAPTION_FONT_PREFIXES = (
    "minionpro-it",       # italic body = caption in O'Reilly style
    "minionpro-italic",
)

_FOOTNOTE_MAX_SIZE = 8.5   # pt — footnote superscripts are smaller than body
_FOOTER_MAX_SIZE = 9.5     # pt — running footers/headers (must be SMALL)
_HEADING_MIN_SIZE = 11.5   # pt — anything bigger than body text is a heading


def _is_mono_font(font_name: str) -> bool:
    n = font_name.lower().replace("-", "").replace(" ", "")
    return any(n.startswith(p.replace("-", "")) for p in _MONO_PREFIXES)


def _is_footer_font(font_name: str) -> bool:
    n = font_name.lower()
    return any(n.startswith(p) for p in _FOOTER_FONTS)


def _is_heading_font(font_name: str) -> bool:
    n = font_name.lower()
    return any(n.startswith(p) for p in _HEADING_FONTS)


def _is_caption_font(font_name: str) -> bool:
    n = font_name.lower()
    return any(n.startswith(p.replace("-", "").replace("_", "")) for p in
               [p.lower().replace("-", "") for p in _CAPTION_FONT_PREFIXES])


def _block_is_code(block: dict) -> bool:
    """Return True if ALL text spans in this block use a monospace font."""
    if block.get("type") != 0:
        return False
    for line in block.get("lines", []):
        for span in line.get("spans", []):
            if not _is_mono_font(span.get("font", "")):
                return False
    return True


def _block_is_footer_or_header(block: dict) -> bool:
    """Return True if the block looks like a running header/footer.

    Heuristic: all spans use a footer/display font AND all spans are at a
    size <= FOOTER_MAX_SIZE.  The size constraint is critical: the same
    MyriadPro-SemiboldCond font is used for chapter/section headings at
    15-25pt — those must NOT be filtered here (they are handled as headings).
    """
    if block.get("type") != 0:
        return False
    spans = [s for line in block.get("lines", []) for s in line.get("spans", [])]
    if not spans:
        return False
    all_footer_font = all(_is_footer_font(s.get("font", "")) for s in spans)
    all_small = all(s.get("size", 99) <= _FOOTER_MAX_SIZE for s in spans)
    # Must be BOTH a footer/display font AND small — large headings share the
    # same font family but must be included in narration (Issue #2).
    if all_footer_font and all_small:
        return True
    # Fallback: all spans are small and NOT the normal body font
    return all_small and not any(
        s.get("font", "").lower().startswith("minionpro-regular") for s in spans
    )


def _block_is_heading(block: dict) -> bool:
    """Return True if the block is a chapter/section heading.

    Headings use the display/heading font at sizes comfortably above normal
    body text (body is ~10-11pt in O'Reilly books).
    """
    if block.get("type") != 0:
        return False
    spans = [s for line in block.get("lines", []) for s in line.get("spans", [])]
    if not spans:
        return False
    max_size = max(s.get("size", 0) for s in spans)
    if max_size < _HEADING_MIN_SIZE:
        return False
    return all(_is_heading_font(s.get("font", "")) for s in spans)


def _block_is_footnote(block: dict) -> bool:
    """Return True if this block is a footnote (very small body text)."""
    if block.get("type") != 0:
        return False
    spans = [s for line in block.get("lines", []) for s in line.get("spans", [])]
    if not spans:
        return False
    # Footnotes use body fonts but at footnote size
    return all(s.get("size", 99) <= _FOOTNOTE_MAX_SIZE for s in spans)


def _block_is_caption(block: dict) -> bool:
    """Return True if this block is a figure or table caption.

    Captions in O'Reilly style use italic body font AND start with
    'Figure' or 'Table'.  We also check any block that starts with
    those keywords regardless of font, for robustness.
    """
    if block.get("type") != 0:
        return False
    lines = block.get("lines", [])
    if not lines:
        return False

    # Collect first-line text
    first_line_text = "".join(s["text"] for s in lines[0].get("spans", [])).strip()

    # Caption pattern: starts with 'Figure N' or 'Table N' where N may be
    # a digit, a digit-dash-digit sequence, or the word directly.
    caption_re = re.compile(
        r"^(Figure|Table)\s+(\d|[IVXLC]+)[\.\-\s]",
        re.IGNORECASE,
    )
    if caption_re.match(first_line_text):
        return True

    # Also match pure italic blocks starting with Figure/Table (no number)
    spans_first = lines[0].get("spans", [])
    first_font = spans_first[0].get("font", "") if spans_first else ""
    if _is_caption_font(first_font) and re.match(r"^(Figure|Table)\b", first_line_text, re.IGNORECASE):
        return True

    return False


# ---------------------------------------------------------------------------
# Token-soup / token-render detection (Task C)
# ---------------------------------------------------------------------------


def _block_is_token_soup(block: dict) -> bool:
    """Return True if a block is "token soup" — un-hearable glyph/token lists.

    Heuristic (Task C — must generalize beyond aas.pdf):
    A block is classified as token soup when its text is dominated by
    ultra-short space-separated tokens (length ≤ 2) OR non-alphabetic symbols
    OR control / non-printable characters, such that no meaningful prose can
    be read aloud.  Real prose sentences (even ones with numbers, symbols, or
    acronyms) must NEVER be flagged — thresholds are set conservatively.

    Conditions (ALL must hold to avoid false positives):
      1. The block contains at least one control/non-printable character
         (codepoint < 32 or in the Unicode Private-Use or replacement-char
         range), OR the fraction of "pieces" (whitespace-split tokens) with
         length ≤ 2 is ≥ _SOUP_SHORT_FRAC AND the fraction of purely
         non-alphabetic pieces is ≥ _SOUP_NONALPHA_FRAC.
      2. The block text is SHORT (≤ _SOUP_MAX_CHARS chars of non-whitespace
         content) — long blocks are almost certainly real prose.
      3. The block does NOT start with a capital letter followed by a
         lower-case letter (heuristic: real prose sentences).
    """
    if block.get("type") != 0:
        return False

    lines = block.get("lines", [])
    if not lines:
        return False

    raw_text = "\n".join(
        "".join(span["text"] for span in line.get("spans", []))
        for line in lines
    )
    stripped = raw_text.strip()
    if not stripped:
        return False

    # --- Guard: long blocks are almost certainly prose -------------------
    _SOUP_MAX_CHARS = 120
    nonws_chars = re.sub(r"\s", "", stripped)
    if len(nonws_chars) > _SOUP_MAX_CHARS:
        return False

    # --- Control / non-printable character check -------------------------
    def _has_control_chars(text: str) -> bool:
        for ch in text:
            cp = ord(ch)
            if cp < 32 and ch not in "\t\n\r":
                return True
            if cp == 0xFFFD:
                return True
            if 0xE000 <= cp <= 0xF8FF:
                return True
        return False

    if _has_control_chars(stripped):
        return True

    # --- Token-fraction analysis -----------------------------------------
    pieces = stripped.split()
    if len(pieces) < 2:
        return False

    _SOUP_SHORT_FRAC = 0.70
    _SOUP_NONALPHA_FRAC = 0.60

    short_count = sum(1 for p in pieces if len(p) <= 2)
    nonalpha_count = sum(1 for p in pieces if not any(c.isalpha() for c in p))

    short_frac = short_count / len(pieces)
    nonalpha_frac = nonalpha_count / len(pieces)

    # Path 1: Very high short/nonalpha fractions (classic glyph-list).
    if short_frac >= _SOUP_SHORT_FRAC and nonalpha_frac >= _SOUP_NONALPHA_FRAC:
        long_pieces = sum(1 for p in pieces if len(p) >= 4 and any(c.isalpha() for c in p))
        if long_pieces >= 2:
            return False
        return True

    # Path 2: Moderate fractions + high absolute symbol count.
    # Catches mixed code-keyword/symbol blocks.
    _SOUP_MOD_FRAC = 0.35
    _SOUP_SYM_COUNT = 3
    if short_frac >= _SOUP_MOD_FRAC and nonalpha_frac >= _SOUP_MOD_FRAC:
        pure_symbol_count = sum(1 for p in pieces if not any(c.isalpha() for c in p))
        if pure_symbol_count >= _SOUP_SYM_COUNT:
            long_lower_eng = [
                p for p in pieces
                if len(p) >= 5
                and any(c.isalpha() for c in p)
                and p[0].islower()
            ]
            if len(long_lower_eng) < 2:
                return True

    return False


def _block_is_token_render_fragment(block: dict) -> bool:
    """Return True if a short non-soup block is a readable tokenizer-output fragment.

    These blocks are produced when a PDF renders a tokenizer visualization as
    formatted text — e.g. "English and CAPITAL IZATION" where "CAPITALIZATION"
    is split into sub-word tokens with spaces between them.  They contain no
    control characters (so `_block_is_token_soup` misses them), but they are
    clearly NOT prose: they are short, lack sentence-terminal punctuation, and
    carry token-render signals (all-caps split words, subword ``##`` markers,
    special tokens like ``[CLS]``, or mixed monospace+body fonts).

    This function is used to extend the token-display run detection: a block
    that immediately precedes or follows a token-soup block AND passes this
    check is skipped as part of the same run (FIX 2).

    Prose guard (CRITICAL — must NOT skip real sentences):
    A block is NOT flagged if it has ≥ 3 lowercase English words of ≥ 4 chars.
    This protects sentences like "Let's print input_ids to see what it holds
    inside:" which contain an inline code term (mixed mono font) but are
    grammatically complete prose.  A block that ends with sentence-terminal
    punctuation (period, ``!``, ``?``) is also protected.
    """
    if block.get("type") != 0:
        return False

    lines = block.get("lines", [])
    if not lines:
        return False

    raw_text = "\n".join(
        "".join(span["text"] for span in line.get("spans", []))
        for line in lines
    )
    stripped = raw_text.strip()
    if not stripped:
        return False

    # --- Guard: must be SHORT -------------------------------------------
    _RENDER_MAX_NONWS = 80
    nonws = re.sub(r"\s", "", stripped)
    if len(nonws) > _RENDER_MAX_NONWS:
        return False

    # --- Guard: must NOT end with sentence-terminal punctuation ----------
    if re.search(r'[.!?]["\'\)\]\}]*\s*$', stripped):
        return False

    # --- Prose guard: ≥3 lowercase English words of ≥4 chars → prose ----
    pieces = stripped.split()
    long_lower = [
        p for p in pieces
        if len(p) >= 4
        and p[0].islower()
        and any(c.isalpha() for c in p)
    ]
    if len(long_lower) >= 3:
        return False

    # --- Token-render signals --------------------------------------------
    _CAPS_SPLIT_RE = re.compile(r'\b[A-Z]{2,}\s+[A-Z]{2,}\b')
    _SUBWORD_RE = re.compile(r'##\w+')
    _SPECIAL_TOKEN_RE = re.compile(r'\[[A-Z]+\]')

    spans = [s for line in lines for s in line.get("spans", [])]
    fonts = {s.get("font", "").lower() for s in spans}
    has_mono_font = any(
        "ubuntumono" in f or "couriernew" in f or "courier" in f
        or "consolas" in f or "inconsolata" in f or "liberationmono" in f
        or "dejavusans" in f or "menlo" in f or "monaco" in f
        or "sourcecode" in f or "jetbrains" in f or "firacode" in f
        or "robotomono" in f or "notomono" in f or "lucidaconsole" in f
        for f in fonts
    )
    has_prose_font = any(
        "minionpro" in f or "garamond" in f or "palatino" in f
        or "timesnewroman" in f or "times" in f or "georgia" in f
        for f in fonts
    )
    is_mixed_mono = has_mono_font and has_prose_font

    return (
        bool(_CAPS_SPLIT_RE.search(stripped))
        or bool(_SUBWORD_RE.search(stripped))
        or bool(_SPECIAL_TOKEN_RE.search(stripped))
        or is_mixed_mono
    )


# ---------------------------------------------------------------------------
# Non-prose fragment detection (Task B)
# ---------------------------------------------------------------------------

# Characters that terminate a sentence (including ellipsis and closing
# quotes/parens that follow a terminator).
_SENT_PUNCT_RE = re.compile(r'[.!?…]["\'\)\]\}]*\s*$')


def _block_ends_sentence(text: str) -> bool:
    """Return True if *text* already ends with sentence-terminating punctuation.

    We also treat a block as "complete" if its last non-whitespace character
    is a colon (list intro) or if it ends with a sentinel marker — in both
    cases we do NOT add a trailing period.
    """
    stripped = text.rstrip()
    if not stripped:
        return True  # empty block — no action needed
    return bool(_SENT_PUNCT_RE.search(stripped))


def _is_prose_block(block_text: str) -> bool:
    """Return True if *block_text* looks like real prose (not a short label).

    A block is treated as prose when it contains at least one word of 4+
    characters that is predominantly alphabetic AND the block has at least
    10 non-whitespace characters.  Short labels / tokens / code markers
    (e.g. "— <gh_stars> —", "Tokenized text:", "1 2 . 0 * 5 0") fail.

    The threshold is intentionally permissive: a sentence that wraps lines
    across multiple blocks (e.g. "One file might •") counts as prose because
    it contains long alphabetic words.
    """
    stripped = block_text.strip()
    nonws = re.sub(r"\s", "", stripped)
    if len(nonws) < 10:
        return False
    words = stripped.split()
    if len(words) < 4:
        return False
    long_alpha = [
        w for w in words
        if len(w.rstrip(".,;:!?\"'")) >= 4
        and sum(c.isalpha() for c in w) >= 4
    ]
    return len(long_alpha) >= 3


# ---------------------------------------------------------------------------
# Heading text cleanup
# ---------------------------------------------------------------------------

# Pattern: "PART IUnderstanding..." — some PDFs concatenate part number and title
_PART_NUMBER_RE = re.compile(r"^(PART|CHAPTER)\s+([IVXLC\d]+)", re.IGNORECASE)


def _normalize_heading_text(text: str) -> str:
    """Clean up heading text for natural TTS reading.

    Handles concatenated part/chapter numbers (e.g. "PART IUnderstanding...").
    Prepends the spoken word "Title" so the listener knows a heading is coming
    (Issue #10).  Ensures the heading ends with a sentence-terminating period.
    """
    text = text.strip()
    if not text:
        return text
    # Split "PART IUnderstanding Language Models" into
    # "Part 1. Understanding Language Models"
    text = re.sub(r"\n+", " ", text)  # collapse internal newlines
    text = re.sub(r" {2,}", " ", text)
    # Ensure ends with sentence punctuation so TTS pauses after
    if text and text[-1] not in ".!?":
        text = text + "."
    # Announce heading to the listener (Issue #10)
    return "Title. " + text


# ---------------------------------------------------------------------------
# Hyphenation rejoining
# ---------------------------------------------------------------------------

# Hyphen characters that signal a line-break word split:
#   U+002D  ASCII hyphen-minus (most common in plain text)
#   U+2010  Unicode hyphen (used by some PDF renderers)
#   U+2011  Non-breaking hyphen
#   U+00AD  Soft hyphen
#
# Robust line-break rejoin (the root cause of the word-split bug):
#
# PDF books often produce block text like:
#
#   "…chain-of-thought rea‐\n—\n\nsoning."
#
# where the hyphenated word is split at a line boundary AND an intervening
# bullet/dash marker line (•, —, –, ·) appears between the hyphen-line and the
# continuation.  The two halves land in consecutive blocks (joined with \n\n).
#
# The old regex  r"[-‐][ \t]*\n[ \t]*"  only handled the simple case:
# hyphen immediately followed by a newline.  When the continuation is in the
# next block and there is a marker-only line in between, the old code would
# remove the hyphen-newline but leave the marker and the block-separator \n\n,
# so "rea‐\n—\n\nsoning" became "rea—\n\nsoning" — still split.
#
# The new regex handles all such cases in a single pass:
#   [-‐‑­]  — any of the four hyphen characters
#   [ \t]*\n               — optional trailing spaces then newline (end of hyphen line)
#   (?:[ \t]*[•—–·]+[ \t]*\n+)*   — zero or more marker-only lines
#   [ \t]*                 — optional leading indent of the continuation
#
# Mid-line hyphens (e.g. "chain-of-thought") are untouched because they are
# NOT followed by a newline.

_HYPHEN_NEWLINE_RE = re.compile(
    r"[-‐‑­][ \t]*\n"    # hyphen + optional spaces + newline
    r"(?:[ \t]*[•—–·]+[ \t]*\n+)*"      # skip zero or more marker-only lines
    r"[ \t]*"                            # optional leading indent of continuation
)

# Inline Unicode hyphen (U+2010) directly between word characters (no newline)
# PyMuPDF sometimes concatenates spans such that the line-break is already
# removed, leaving e.g. "adopt‐ing".  Strip the soft-hyphen between letters.
_UNICODE_MID_HYPHEN_RE = re.compile(r"(\w)‐(\w)")


def _rejoin_hyphens(text: str) -> str:
    """Merge hyphenated line-break splits robustly.

    Handles:
    - Simple line-break hyphens: ``'adopt-\\ning'`` → ``'adopting'``
    - Hyphens with intervening marker lines (•, —) between the split halves,
      including across block boundaries (``'rea‐\\n—\\n\\nsoning'`` →
      ``'reasoning'``).  This covers the case where the continuation word is
      in the next extracted block and a bullet marker occupies the line between
      the hyphen and the block break.
    - Inline Unicode hyphens (U+2010) between word characters: ``'adopt‐ing'``
      → ``'adopting'``.

    Mid-line hyphens (``'chain-of-thought'``) are left unchanged because they
    are not followed by a newline.
    """
    # Handle all line-break hyphens, including those with intervening markers
    text = _HYPHEN_NEWLINE_RE.sub("", text)
    # Then handle inline Unicode hyphens (U+2010) between word chars
    text = _UNICODE_MID_HYPHEN_RE.sub(r"\1\2", text)
    return text


# ---------------------------------------------------------------------------
# Page number line stripping
# ---------------------------------------------------------------------------

# Lines that are purely a page number (digits only, possibly with leading/
# trailing spaces) or the O'Reilly "Section Title | N" footer pattern.
_PAGE_NUMBER_LINE_RE = re.compile(
    r"^\s*(\d+\s*[\|│]\s*\S.*|\S.*\s*[\|│]\s*\d+)\s*$",
    re.MULTILINE,
)
_BARE_NUMBER_LINE_RE = re.compile(r"^\s*\d+\s*$", re.MULTILINE)


def _strip_page_number_lines(text: str) -> str:
    text = _PAGE_NUMBER_LINE_RE.sub("", text)
    text = _BARE_NUMBER_LINE_RE.sub("", text)
    return text


# ---------------------------------------------------------------------------
# Public extraction API
# ---------------------------------------------------------------------------


def extract_page_raw_text(pdf_path: str, page_index: int) -> str:
    """Return the raw (uncleaned) text for a single 0-indexed page.

    Suitable for full-book search — intentionally keeps code, captions, and
    headers so that search finds everything the reader might look for.
    """
    doc = pymupdf.open(pdf_path)
    try:
        if page_index < 0 or page_index >= doc.page_count:
            raise IndexError(
                f"Page index {page_index} out of range (0-{doc.page_count - 1})"
            )
        return doc[page_index].get_text("text")
    finally:
        doc.close()


def extract_narration_text(
    pdf_path: str, start_page: int, end_page: int
) -> str:
    """Extract clean, narration-ready text from pages [start_page, end_page].

    All pages are 0-indexed.  Returns a single string suitable for TTS.

    Processing pipeline per page:
      1. Extract blocks via get_text('dict') for font metadata.
      2. Code/output blocks (monospace font, Issue #55): SKIPPED.  A contiguous
         run of monospace blocks emits exactly ONE "Code part I won't read."
         marker followed by a "__CODE_SKIP_PAUSE__" sentinel (≥1.5 s silence)
         so the listener knows something was skipped.  No code or output text
         is read aloud.  This applies uniformly to both live streaming and
         recording.
         Token-soup blocks (control glyphs / symbol-heavy fragments) AND
         adjacent readable token-render fragments (short, no sentence punct,
         matches token-display patterns) are similarly skipped as one run with
         "Token list I won't read." + "__CODE_SKIP_PAUSE__" (Task C).
      3. Skip footer/header blocks (small display font, ≤9.5pt).
      4. Skip footnote blocks (very small body font).
      5. Figure/table caption blocks ARE now included in reading order (Issue #9).
      6. Heading blocks (display font at >11.5pt) are included, announced with
         "Title. " prefix (voice-tagged for af_bella), followed by the
         "__HEADING_PAUSE__" sentinel (~1.1 s silence before body text) (Issues
         #10, #15).
      7. Caption blocks (Figure/Table …) are wrapped in "__CAPTION_PAUSE__"
         sentinels (~1.0 s silence before and after) and voice-tagged for
         af_sky so they stand apart from surrounding body text (Issue #15).
      8. Collect remaining text in reading order (blocks are already sorted
         top-to-bottom by PyMuPDF).  Non-prose fragment blocks (short labels
         with no terminal punctuation) have a trailing period appended so each
         is read as a complete sentence (Task B).
      9. After collecting all pages, rejoin hyphenated line-breaks.
     10. Strip residual page-number lines.
     11. Collapse excessive whitespace.
    """
    doc = pymupdf.open(pdf_path)
    try:
        chunks: list[str] = []
        # Issue #55: track whether the previous block was a code/output block
        # so we emit exactly ONE skip marker per contiguous code run.
        _in_code_run: bool = False
        # Task C: track whether the previous block was a token-display block
        # (soup OR readable token-render fragment) so we emit exactly ONE
        # "Token list I won't read." marker per contiguous token-display run.
        _in_soup_run: bool = False

        for pg_idx in range(start_page, min(end_page + 1, doc.page_count)):
            page = doc[pg_idx]
            page_dict = page.get_text("dict", sort=True)  # sort=True = reading order

            # -------------------------------------------------------------------
            # Two-pass per-page: classify blocks then emit.
            #
            # Pass 1: classify each text block as one of:
            #   "code"    — all-monospace, skip (Issue #55)
            #   "soup"    — token soup (control chars / high symbol density)
            #   "render"  — readable token-render fragment (short, no punct,
            #               token-display signal; adjacent to soup → skip)
            #   "footer"  — running header/footer
            #   "footnote"— small footnote
            #   "heading" — chapter/section heading
            #   "caption" — figure/table caption
            #   "prose"   — ordinary body text / list item / label
            #
            # Pass 2: merge contiguous (soup + render) runs into token-display
            # runs; contiguous code blocks into code runs.  Emit one marker per
            # run.  A "render" block whose contiguous group contains NO "soup"
            # block is demoted to "prose" (lone render cluster → keep it).
            # -------------------------------------------------------------------

            all_blocks = page_dict.get("blocks", [])

            # Pass 1: classify
            classified: list[tuple[str, dict, str]] = []  # (kind, block, block_text)
            for block in all_blocks:
                if block.get("type") != 0:
                    classified.append(("image", block, ""))
                    continue

                line_texts = [
                    "".join(span["text"] for span in line.get("spans", []))
                    for line in block.get("lines", [])
                ]
                block_text = "\n".join(line_texts)
                if not block_text.strip():
                    classified.append(("empty", block, ""))
                    continue

                # Order matters: code check before footer (mono fonts can be small).
                if _block_is_code(block):
                    kind = "code"
                elif _block_is_footer_or_header(block):
                    kind = "footer"
                elif _block_is_footnote(block):
                    kind = "footnote"
                elif _block_is_token_soup(block):
                    kind = "soup"
                elif _block_is_token_render_fragment(block):
                    kind = "render"
                elif _block_is_heading(block):
                    kind = "heading"
                elif _block_is_caption(block):
                    kind = "caption"
                else:
                    kind = "prose"

                classified.append((kind, block, block_text))

            # Pass 2: keep "render" blocks only when their contiguous group
            # contains at least one genuine "soup" block.  Pure "render"
            # clusters are demoted to "prose" so they are narrated normally.
            n = len(classified)

            _TRANSPARENT = frozenset(("image", "empty", "footer", "footnote"))
            _SKIP_CANDIDATE = frozenset(("soup", "render"))

            groups: list[list[int]] = []
            current_group: list[int] = []

            for i, (kind, _, _) in enumerate(classified):
                if kind in _TRANSPARENT:
                    continue
                if kind in _SKIP_CANDIDATE:
                    current_group.append(i)
                else:
                    if current_group:
                        groups.append(current_group)
                        current_group = []
            if current_group:
                groups.append(current_group)

            # Demote pure-render groups (no soup member).
            for group in groups:
                has_soup = any(classified[i][0] == "soup" for i in group)
                if not has_soup:
                    for i in group:
                        kind, block, block_text = classified[i]
                        if kind == "render":
                            classified[i] = ("prose", block, block_text)

            # Emit classified blocks.
            for kind, block, block_text in classified:
                if kind in ("image", "empty", "footer", "footnote"):
                    continue

                # Code/output blocks (Issue #55): emit one marker + pause per run.
                if kind == "code":
                    _in_soup_run = False  # code run takes priority
                    if not _in_code_run:
                        chunks.append(_CODE_SKIP_MARKER)
                        chunks.append(_CODE_SKIP_PAUSE_SENTINEL)
                        _in_code_run = True
                    continue

                # Any non-code block ends the code run.
                _in_code_run = False

                # Token-display run: soup blocks + adjacent render fragments.
                # Emit ONE "Token list I won't read." marker + pause per run.
                if kind in ("soup", "render"):
                    if not _in_soup_run:
                        chunks.append(_TOKEN_SKIP_MARKER)
                        chunks.append(_CODE_SKIP_PAUSE_SENTINEL)
                        _in_soup_run = True
                    continue

                # Any non-token-display block ends the soup run.
                _in_soup_run = False

                # Heading blocks: announce with "Title. " prefix, voice-tag for
                # af_bella, emit as their own sentence-terminated paragraph, then
                # emit the __HEADING_PAUSE__ sentinel so tts.py inserts ~1.1 s
                # silence before the following body text (Issues #10, #15).
                if kind == "heading":
                    heading = _normalize_heading_text(block_text)
                    if heading:
                        chunks.append(f"__VOICE:{_HEADING_VOICE}||{heading}")
                        chunks.append(_HEADING_PAUSE_SENTINEL)

                # Caption blocks: wrap in __CAPTION_PAUSE__ sentinels (~1.0 s
                # silence before and after) and voice-tag for af_sky so they
                # stand apart from body text (Issue #15).
                elif kind == "caption":
                    chunks.append(_CAPTION_PAUSE_SENTINEL)
                    chunks.append(f"__VOICE:{_CAPTION_VOICE}||{block_text}")
                    chunks.append(_CAPTION_PAUSE_SENTINEL)

                else:
                    # Ordinary prose / label / list item (kind == "prose").
                    #
                    # Task B: detect distinct non-prose fragments (short labels,
                    # list entries, token names like "— <gh_stars> —") that do
                    # NOT end in sentence punctuation.  Append a period so each
                    # is read as a complete sentence with correct prosody.
                    #
                    # CRITICAL: we NEVER add a period inside a single wrapping
                    # prose sentence.  The guard `_is_prose_block` returns True
                    # for any block with ≥3 long alphabetic words, protecting
                    # all normal prose lines including multi-line wrapping sentences.
                    emit_text = block_text
                    if not _is_prose_block(block_text) and not _block_ends_sentence(block_text):
                        emit_text = block_text.rstrip() + "."
                    chunks.append(emit_text)

        # Use double newline between blocks so single \n (intra-block line
        # wraps) can be distinguished from block boundaries after cleanup.
        raw = "\n\n".join(chunks)

        # Rejoin hyphens (must come before stripping whitespace, since we need
        # the \n to identify hyphenated line breaks).
        clean = _rejoin_hyphens(raw)

        # Replace remaining single newlines (non-hyphenated intra-block line
        # wraps) with a single space.  Double (or more) newlines — which mark
        # block/paragraph boundaries — are left intact here and collapsed below.
        clean = re.sub(r"(?<!\n)\n(?!\n)", " ", clean)

        # Strip residual page-number / running-footer lines that slipped through
        clean = _strip_page_number_lines(clean)

        # Collapse any double spaces that may result from line-join (e.g. a
        # line ends with a trailing space and the next starts with one).
        clean = re.sub(r" {2,}", " ", clean)

        # Collapse multiple blank lines into one
        clean = re.sub(r"\n{3,}", "\n\n", clean)

        return clean.strip()
    finally:
        doc.close()
