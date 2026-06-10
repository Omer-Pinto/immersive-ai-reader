"""Section tree ingestion — parse PDF TOC into persisted sections table.

Design:
- Parse via PyMuPDF get_toc() (fast, embedded metadata only).
- Compute end_page as (next entry's start_page - 1); last entry ends at last PDF page.
- If the PDF has no embedded TOC, fall back to fixed 10-page-chunk sections.
- All page values stored as 0-based doc indices (TOC page numbers are 1-based,
  so we subtract 1 when persisting).
- sec_id is a stable slug: "{level}-{sequential_index}" to avoid clashes with
  duplicate titles.
"""

from __future__ import annotations

import sqlite3
from dataclasses import dataclass
from typing import Sequence

import pymupdf


@dataclass
class Section:
    sec_id: str
    title: str
    level: int
    start_page: int
    end_page: int


# ---------------------------------------------------------------------------
# TOC-based ingestion
# ---------------------------------------------------------------------------

_FALLBACK_CHUNK_SIZE = 10  # pages per synthetic section when TOC is absent


def _build_sections_from_toc(
    toc: list[list], last_page: int
) -> list[Section]:
    """Convert a PyMuPDF TOC list into Section objects with computed end_pages.

    end_page rule: each section ends at (next entry's start_page - 1).
    The very last entry ends at last_page.
    """
    if not toc:
        return []

    sections: list[Section] = []
    for idx, entry in enumerate(toc):
        level, title, page_1indexed = entry[0], entry[1], entry[2]
        start_page = max(0, page_1indexed - 1)  # convert 1-indexed to 0-indexed

        # end_page: look ahead for next entry's start
        if idx + 1 < len(toc):
            next_start_1indexed = toc[idx + 1][2]
            next_start = max(0, next_start_1indexed - 1)
            # end_page is the last page still inside this section.
            # If next section starts on the same page, this section still
            # "owns" that page (end = next_start, not next_start - 1), but
            # for narration we want non-overlapping ranges so we use
            # next_start - 1.  When they share a page, end == start is fine.
            end_page = max(start_page, next_start - 1)
        else:
            end_page = last_page

        sec_id = f"{level}-{idx}"
        sections.append(Section(
            sec_id=sec_id,
            title=title,
            level=level,
            start_page=start_page,
            end_page=end_page,
        ))

    return sections


def _build_fallback_sections(last_page: int) -> list[Section]:
    """Create fixed-size page-range sections when no TOC is available."""
    sections = []
    page = 0
    idx = 0
    while page <= last_page:
        end = min(page + _FALLBACK_CHUNK_SIZE - 1, last_page)
        sections.append(Section(
            sec_id=f"chunk-{idx}",
            title=f"Pages {page + 1}–{end + 1}",  # human-readable 1-indexed
            level=1,
            start_page=page,
            end_page=end,
        ))
        page = end + 1
        idx += 1
    return sections


# ---------------------------------------------------------------------------
# Persistence helpers
# ---------------------------------------------------------------------------


def ensure_sections(book_id: int, db: sqlite3.Connection) -> None:
    """Ingest sections for *book_id* if not already done.

    Idempotent: if rows already exist for this book, returns immediately.
    """
    existing = db.execute(
        "SELECT COUNT(*) FROM sections WHERE book_id = ?", (book_id,)
    ).fetchone()[0]
    if existing > 0:
        return

    row = db.execute(
        "SELECT path, page_count FROM books WHERE id = ?", (book_id,)
    ).fetchone()
    if row is None:
        raise ValueError(f"Book {book_id} not found")

    pdf_path: str = row["path"]
    page_count: int = row["page_count"]
    last_page = page_count - 1

    doc = pymupdf.open(pdf_path)
    try:
        raw_toc = doc.get_toc()
    finally:
        doc.close()

    if raw_toc:
        sections = _build_sections_from_toc(raw_toc, last_page)
    else:
        sections = _build_fallback_sections(last_page)

    db.executemany(
        """
        INSERT OR IGNORE INTO sections
            (book_id, sec_id, title, level, start_page, end_page)
        VALUES (?, ?, ?, ?, ?, ?)
        """,
        [
            (book_id, s.sec_id, s.title, s.level, s.start_page, s.end_page)
            for s in sections
        ],
    )
    db.commit()


def get_sections(book_id: int, db: sqlite3.Connection) -> list[dict]:
    """Return all sections for *book_id* as a list of dicts (ordered by start_page, level)."""
    ensure_sections(book_id, db)
    rows = db.execute(
        """
        SELECT sec_id, title, level, start_page, end_page
        FROM sections
        WHERE book_id = ?
        ORDER BY start_page, level
        """,
        (book_id,),
    ).fetchall()
    return [dict(r) for r in rows]


def get_section_by_sec_id(
    book_id: int, sec_id: str, db: sqlite3.Connection
) -> dict | None:
    """Return a single section by its sec_id, or None if not found."""
    ensure_sections(book_id, db)
    row = db.execute(
        """
        SELECT sec_id, title, level, start_page, end_page
        FROM sections
        WHERE book_id = ? AND sec_id = ?
        """,
        (book_id, sec_id),
    ).fetchone()
    return dict(row) if row else None


def get_current_section(book_id: int, page: int, db: sqlite3.Connection) -> dict | None:
    """Return the deepest (highest level) section whose range contains *page*.

    If *page* is beyond the last section's end_page, clamp to the last section.
    """
    ensure_sections(book_id, db)

    # Deepest section containing the page
    row = db.execute(
        """
        SELECT sec_id, title, level, start_page, end_page
        FROM sections
        WHERE book_id = ? AND start_page <= ? AND end_page >= ?
        ORDER BY level DESC, start_page DESC
        LIMIT 1
        """,
        (book_id, page, page),
    ).fetchone()

    if row:
        return dict(row)

    # If no section contains the page, return the last section (clamping)
    row = db.execute(
        """
        SELECT sec_id, title, level, start_page, end_page
        FROM sections
        WHERE book_id = ?
        ORDER BY end_page DESC, level DESC
        LIMIT 1
        """,
        (book_id,),
    ).fetchone()
    return dict(row) if row else None
