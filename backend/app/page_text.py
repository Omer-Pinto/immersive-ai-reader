"""What the narrator reads for ONE page, with sentences kept whole across the page turn.

A book's sentence often starts at the bottom of one page and ends at the top
of the next ("... to change the model and make it" | "better. The basic ...").
Read page by page, that sentence was cut in two tiny pieces with a stop between
them. Here the cut-off sentence is finished on the page where it starts:

  - a page whose text ends mid-sentence takes the rest of that sentence from
    the top of the next page;
  - the next page then starts after that sentence.

Both sides use the same rule, so nothing is read twice and nothing is skipped.
"""

from __future__ import annotations

import os
import re
from collections import OrderedDict
from typing import Callable

Extract = Callable[[str, int, int], str]

# The end of a sentence: . ! or ? (with closing quotes/brackets), then a space or the end.
_SENTENCE_END_RE = re.compile(r"[.!?][\"'”’)\]]*(?=\s|$)")
# A page "ends a sentence" when its last visible character is one of these.
_ENDS_CLEANLY_RE = re.compile(r"[.!?:][\"'”’)\]]*$")
# The rest of a sentence is looked for only this far into the next page.
_MAX_CARRY_CHARS = 700

_cache: OrderedDict[tuple, str] = OrderedDict()
_CACHE_SIZE = 64


def _page(extract: Extract, pdf_path: str, page: int) -> str:
    try:
        stamp = os.stat(pdf_path).st_mtime_ns
    except OSError:
        stamp = 0
    key = (extract, str(pdf_path), stamp, page)
    if key in _cache:
        _cache.move_to_end(key)
        return _cache[key]
    text = extract(pdf_path, page, page)
    _cache[key] = text
    if len(_cache) > _CACHE_SIZE:
        _cache.popitem(last=False)
    return text


def _ends_mid_sentence(text: str) -> bool:
    t = text.rstrip()
    if not t or t.endswith("__"):  # empty, or ends with a pause marker / tagged block
        return False
    return _ENDS_CLEANLY_RE.search(t) is None


def _carry_length(text: str) -> int:
    """How many characters at the top of *text* finish a sentence begun on the
    page before; 0 when the top is not plain prose or no sentence end is near."""
    lead = len(text) - len(text.lstrip())
    head = text[lead : lead + _MAX_CARRY_CHARS]
    if not head or head.startswith("__"):  # a heading / caption / pause comes first
        return 0
    marker = head.find("__")
    if marker != -1:
        head = head[:marker]
    paragraph = head.find("\n\n")
    if paragraph != -1:
        head = head[:paragraph]
    m = _SENTENCE_END_RE.search(head)
    return lead + m.end() if m else 0


def page_narration_text(extract: Extract, pdf_path: str, page: int, page_count: int) -> str:
    """The narration text of 0-based *page*, sentences whole across page turns."""
    text = _page(extract, pdf_path, page)
    if not text.strip():
        return text

    # The top of this page finished the previous page's last sentence: it was read there.
    if page > 0:
        before = _page(extract, pdf_path, page - 1)
        if before.strip() and _ends_mid_sentence(before):
            text = text[_carry_length(text) :].lstrip()

    # This page stops mid-sentence: finish the sentence from the top of the next page.
    if page + 1 < page_count and _ends_mid_sentence(text):
        after = _page(extract, pdf_path, page + 1)
        n = _carry_length(after)
        if n:
            tail = text.rstrip()
            rest = after[:n].strip()
            # A word broken by a hyphen at the page end is put back together.
            if re.search(r"[a-z]-$", tail) and rest[:1].islower():
                text = tail[:-1] + rest
            else:
                text = tail + " " + rest
    return text
