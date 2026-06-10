"""Narration text extraction and cleanup for a PDF section.

Non-negotiable (from CLAUDE.md):
  - Narration uses the author's REAL text. No paraphrasing.
  - Faithful reading order.
  - Strip running headers/footers and page-number lines.
  - Rejoin hyphenation (ASCII '-' and Unicode U+2010).
  - Exclude figure/table captions (lines starting "Figure" / "Table N...").
  - Exclude code blocks from the spoken stream.

Implementation:
  - Use PyMuPDF page.get_text('dict') to access font metadata.
  - Code blocks: any text span whose font name starts with a monospace/code
    font prefix (UbuntuMono, CourierNew, Courier, Consolas, Inconsolata,
    LiberationMono, DejaVuSansMono, Menlo, Monaco, etc.).
  - Running footer/header: blocks using 'MyriadPro-SemiboldCond' at ≤9pt
    (the O'Reilly book style for this PDF).  Generalised: any block where
    ALL spans use a font at ≤9pt AND the font is a serifed or condensed
    display type (not body text) is treated as a footer/header.
  - Footnotes (superscript-sized body text at ≤8pt) are also excluded.
  - Figure/Table captions: italic body font blocks whose first line starts
    with "Figure" or "Table".
  - Hyphen-at-end-of-line rejoining: strip the hyphen character (ASCII 0x2D
    or Unicode U+2010) immediately followed by a newline and merge the two
    parts of the word.
"""

from __future__ import annotations

import re
import sqlite3

import pymupdf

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
_FOOTER_MAX_SIZE = 9.5     # pt — running footers/headers


def _is_mono_font(font_name: str) -> bool:
    n = font_name.lower().replace("-", "").replace(" ", "")
    return any(n.startswith(p.replace("-", "")) for p in _MONO_PREFIXES)


def _is_footer_font(font_name: str) -> bool:
    n = font_name.lower()
    return any(n.startswith(p) for p in _FOOTER_FONTS)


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

    Heuristic: all spans use a footer/display font OR all spans are at
    a size ≤ FOOTER_MAX_SIZE and the font is not the normal body font.
    """
    if block.get("type") != 0:
        return False
    spans = [s for line in block.get("lines", []) for s in line.get("spans", [])]
    if not spans:
        return False
    all_footer_font = all(_is_footer_font(s.get("font", "")) for s in spans)
    all_small = all(s.get("size", 99) <= _FOOTER_MAX_SIZE for s in spans)
    return all_footer_font or (all_small and not any(
        s.get("font", "").lower().startswith("minionpro-regular") for s in spans
    ))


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
# Hyphenation rejoining
# ---------------------------------------------------------------------------

# Case 1: ASCII or Unicode hyphen at end of line before a newline
#   e.g. "adopt-\ning" -> "adopting"
_HYPHEN_NEWLINE_RE = re.compile(r"[-‐][ \t]*\n[ \t]*")

# Case 2: Unicode hyphen (U+2010) directly between word characters (no newline)
#   PyMuPDF sometimes concatenates spans such that the line-break is already
#   removed, leaving e.g. "adopt‐ing".  Strip the soft-hyphen between letters.
_UNICODE_MID_HYPHEN_RE = re.compile(r"(\w)‐(\w)")


def _rejoin_hyphens(text: str) -> str:
    """Merge hyphenated breaks.

    Handles both:
    - line-break hyphens: 'adopt-\ning' or 'adopt‐\ning' -> 'adopting'
    - inline Unicode hyphens between letters: 'adopt‐ing' -> 'adopting'
    """
    # First handle newline-break hyphens
    text = _HYPHEN_NEWLINE_RE.sub("", text)
    # Then handle inline Unicode soft-hyphens (U+2010) between word chars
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
      2. Skip code blocks (monospace font).
      3. Skip footer/header blocks (small display font).
      4. Skip footnote blocks (very small body font).
      5. Skip figure/table caption blocks.
      6. Collect remaining text in reading order (blocks are already sorted
         top-to-bottom by PyMuPDF).
      7. After collecting all pages, rejoin hyphenated line-breaks.
      8. Strip residual page-number lines.
      9. Collapse excessive whitespace.
    """
    doc = pymupdf.open(pdf_path)
    try:
        chunks: list[str] = []
        for pg_idx in range(start_page, min(end_page + 1, doc.page_count)):
            page = doc[pg_idx]
            page_dict = page.get_text("dict", sort=True)  # sort=True = reading order

            for block in page_dict.get("blocks", []):
                if block.get("type") != 0:
                    # Skip image blocks (type 1)
                    continue
                if _block_is_code(block):
                    continue
                if _block_is_footer_or_header(block):
                    continue
                if _block_is_footnote(block):
                    continue
                if _block_is_caption(block):
                    continue

                # Collect all text from this block, inserting a newline between
                # lines so that hyphen-rejoin and plain-line-break normalisation
                # can distinguish within-line span boundaries (no separator
                # needed — PyMuPDF already includes surrounding spaces in span
                # text) from line-to-line boundaries (need either hyphen-drop or
                # a space).
                line_texts = [
                    "".join(span["text"] for span in line.get("spans", []))
                    for line in block.get("lines", [])
                ]
                block_text = "\n".join(line_texts)
                if block_text.strip():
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
