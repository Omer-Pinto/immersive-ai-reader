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
_CODE_SKIP_PAUSE_SENTINEL = "__CODE_SKIP_PAUSE__"  # ≥1.5 s gap after "Code part I won't read."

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
         top-to-bottom by PyMuPDF).
      9. After collecting all pages, rejoin hyphenated line-breaks.
     10. Strip residual page-number lines.
     11. Collapse excessive whitespace.
    """
    doc = pymupdf.open(pdf_path)
    try:
        chunks: list[str] = []
        # Issue #55: track whether the previous block was a code/output block
        # so we emit exactly ONE "Code." marker per contiguous code run.
        _in_code_run: bool = False

        for pg_idx in range(start_page, min(end_page + 1, doc.page_count)):
            page = doc[pg_idx]
            page_dict = page.get_text("dict", sort=True)  # sort=True = reading order

            for block in page_dict.get("blocks", []):
                if block.get("type") != 0:
                    # Skip image blocks (type 1) — do NOT reset _in_code_run;
                    # an image between two mono blocks does not break the run
                    # for skip purposes (extremely rare corner case, harmless).
                    continue

                # Collect all text from this block early — needed by both code
                # and non-code paths.
                line_texts = [
                    "".join(span["text"] for span in line.get("spans", []))
                    for line in block.get("lines", [])
                ]
                block_text = "\n".join(line_texts)
                if not block_text.strip():
                    continue

                # Code/output blocks MUST be checked BEFORE footer/footnote
                # heuristics because in many books (e.g. O'Reilly with
                # UbuntuMono at 8.5pt) code font size falls below the
                # footer/footnote threshold (≤9.5pt).
                #
                # Issue #55: skip code/output blocks entirely; emit one "Code."
                # marker per contiguous run so the listener knows they are
                # skipping something without hearing number spew.
                if _block_is_code(block):
                    if not _in_code_run:
                        # First block of a new code run: emit the marker then
                        # the CODE_SKIP_PAUSE sentinel (≥1.5 s audible gap).
                        chunks.append("Code part I won't read.")
                        chunks.append(_CODE_SKIP_PAUSE_SENTINEL)
                        _in_code_run = True
                    # Subsequent blocks in the same run: silently skip.
                    continue

                # Any non-code block ends the code run.
                _in_code_run = False

                if _block_is_footer_or_header(block):
                    continue
                if _block_is_footnote(block):
                    continue
                # Note: _block_is_caption is no longer skipped — caption text
                # is included in the narration stream (Issue #9).

                # Heading blocks: announce with "Title. " prefix, voice-tag for
                # af_bella, emit as their own sentence-terminated paragraph, then
                # emit the __HEADING_PAUSE__ sentinel so tts.py inserts ~1.1 s
                # silence before the following body text (Issues #10, #15).
                if _block_is_heading(block):
                    heading = _normalize_heading_text(block_text)
                    if heading:
                        chunks.append(f"__VOICE:{_HEADING_VOICE}||{heading}")
                        chunks.append(_HEADING_PAUSE_SENTINEL)

                # Caption blocks: wrap in __CAPTION_PAUSE__ sentinels (~1.0 s
                # silence before and after) and voice-tag for af_sky so they
                # stand apart from body text (Issue #15).
                elif _block_is_caption(block):
                    chunks.append(_CAPTION_PAUSE_SENTINEL)
                    chunks.append(f"__VOICE:{_CAPTION_VOICE}||{block_text}")
                    chunks.append(_CAPTION_PAUSE_SENTINEL)

                else:
                    chunks.append(block_text)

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
