"""SQLite persistence layer — thin, synchronous sqlite3 wrapper."""

from __future__ import annotations

import sqlite3
from pathlib import Path


def _connect(db_path: str) -> sqlite3.Connection:
    conn = sqlite3.connect(db_path, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    # Under concurrent requests (e.g. streaming narration fetches many chunks
    # while the reader also saves position) two threads may want the write lock
    # at once.  busy_timeout makes the second one WAIT briefly instead of
    # raising "database is locked".  Note: a single sqlite3.Connection must NOT
    # be shared across threads — see _make_default_db_factory, which gives each
    # thread its own connection.
    conn.execute("PRAGMA busy_timeout=5000")
    return conn


def init_db(db_path: str) -> sqlite3.Connection:
    """Create tables if they do not exist and return an open connection.

    Safe to run against an existing database: uses CREATE TABLE IF NOT EXISTS
    and ALTER TABLE ... ADD COLUMN IF NOT EXISTS so that older DBs gain the
    new `content_hash` column without being destroyed.
    """
    conn = _connect(db_path)
    conn.executescript(
        """
        CREATE TABLE IF NOT EXISTS books (
            id           INTEGER PRIMARY KEY AUTOINCREMENT,
            title        TEXT    NOT NULL,
            author       TEXT    NOT NULL DEFAULT '',
            path         TEXT    NOT NULL,
            page_count   INTEGER NOT NULL,
            content_hash TEXT    DEFAULT NULL
        );

        CREATE TABLE IF NOT EXISTS positions (
            book_id   INTEGER PRIMARY KEY REFERENCES books(id),
            page      INTEGER NOT NULL DEFAULT 0
        );

        CREATE TABLE IF NOT EXISTS sections (
            id         INTEGER PRIMARY KEY AUTOINCREMENT,
            book_id    INTEGER NOT NULL REFERENCES books(id),
            sec_id     TEXT    NOT NULL,
            title      TEXT    NOT NULL,
            level      INTEGER NOT NULL,
            start_page INTEGER NOT NULL,
            end_page   INTEGER NOT NULL,
            UNIQUE(book_id, sec_id)
        );
        """
    )
    conn.commit()

    # Migrations: add columns to books if they don't yet exist
    # (handles databases created before these columns were added).
    existing_cols = {
        row[1]
        for row in conn.execute("PRAGMA table_info(books)").fetchall()
    }
    if "content_hash" not in existing_cols:
        conn.execute("ALTER TABLE books ADD COLUMN content_hash TEXT DEFAULT NULL")
        conn.commit()

    if "author" not in existing_cols:
        conn.execute("ALTER TABLE books ADD COLUMN author TEXT NOT NULL DEFAULT ''")
        conn.commit()

    return conn
