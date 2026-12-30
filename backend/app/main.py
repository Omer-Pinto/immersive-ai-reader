"""FastAPI application — local-first PDF reading companion backend."""

from __future__ import annotations

import hashlib
import io
import logging
import shutil
import sqlite3
import threading
from pathlib import Path
from typing import Callable
from urllib.parse import quote

import numpy as np
import pymupdf

logger = logging.getLogger(__name__)
from fastapi import Depends, FastAPI, File, Header, HTTPException, Query, UploadFile
from fastapi.responses import FileResponse, Response, StreamingResponse

from . import ai as companion
from .database import init_db
from .extraction import extract_narration_text, extract_page_raw_text
from .page_text import page_narration_text as whole_sentence_page_text
from .human_voice import VOICE_ID as OMER_VOICE
from .human_voice import HumanVoice
from .models import (
    AiActionRequest,
    AiActionResponse,
    AiModel,
    AiStatusResponse,
    BookResponse,
    ClientLogRequest,
    ImportBookRequest,
    NarrationPlanResponse,
    NarrationVoice,
    NarrationTextResponse,
    PageNarrationTextResponse,
    PositionResponse,
    RecordProgressResponse,
    RecordStartResponse,
    SearchHit,
    SectionResponse,
    SetPositionRequest,
)
from .recording import RecordingRegistry
from .sections import (
    get_current_section,
    get_section_by_sec_id,
    get_sections,
)
from .paths import data_home
from .tts import DEFAULT_CACHE_DIR, TTSService

# ---------------------------------------------------------------------------
# Default paths (overridden in tests via dependency injection)
# ---------------------------------------------------------------------------

DEFAULT_DB_PATH = str(data_home() / "library.db")
DEFAULT_BOOKS_DIR = str(data_home() / "books")
DEFAULT_COVER_CACHE_DIR = str(data_home() / "cover_cache")
DEFAULT_RECORDINGS_DIR = str(data_home() / "recordings")
DEFAULT_HUMAN_VOICE_DIR = str(data_home() / "voice_omer")

# The first voice's name in the app: its model's name.
KOKORO_VOICE = "kokoro"
# Making ahead in the owner's voice: the rest of the page being read and this many pages after it (about 5 minutes of listening).
_AHEAD_PAGES = 2


def _make_default_db_factory() -> Callable[[], sqlite3.Connection]:  # pragma: no cover
    """Return a get_db that gives each THREAD its own sqlite3 connection.

    uvicorn runs sync endpoints in a threadpool, so a single shared connection
    is used concurrently from multiple threads — which corrupts cursor state
    ("sqlite3.InterfaceError: bad parameter or other API misuse") and returns
    wrong rows.  This is easy to trigger now that streaming narration fetches
    many chunks concurrently.  Thread-local connections + WAL make concurrent
    reads safe; writes serialize via SQLite's own file lock (busy_timeout).
    """
    _local = threading.local()
    _init_lock = threading.Lock()

    def _get_db() -> sqlite3.Connection:
        conn = getattr(_local, "conn", None)
        if conn is None:
            Path(DEFAULT_DB_PATH).parent.mkdir(parents=True, exist_ok=True)
            # Serialize the very first schema creation so two threads opening
            # the DB at startup can't race on CREATE/ALTER.  init_db is
            # idempotent, so each thread safely runs it for its own connection.
            with _init_lock:
                conn = init_db(DEFAULT_DB_PATH)
            _local.conn = conn
        return conn

    return _get_db


# ---------------------------------------------------------------------------
# App factory — callers inject get_db, audio_cache_dir, books_dir for tests
# ---------------------------------------------------------------------------


def create_app(
    get_db: Callable[[], sqlite3.Connection] | None = None,
    audio_cache_dir: str | None = None,
    books_dir: str | None = None,
    cover_cache_dir: str | None = None,
    recordings_dir: str | None = None,
    human_voice_dir: str | None = None,
    human_voice: HumanVoice | None = None,
    warm: bool = False,
    companion_dir: str | None = None,
    companion_ask: Callable[..., companion.Answer] | None = None,
    companion_ready: Callable[[], bool] | None = None,
) -> FastAPI:
    if get_db is None:
        get_db = _make_default_db_factory()  # pragma: no cover

    _get_db = get_db  # local binding captured by closures below

    # AI Companion: a Claude Code session on this Mac (ADR-0012). The folder is
    # where its sessions are started, so `claude --resume` finds them from there.
    # The call and the "is it signed in" check are injectable for tests.
    if companion_dir is not None:
        _companion_dir = Path(companion_dir)
    elif audio_cache_dir is not None:
        _companion_dir = Path(audio_cache_dir).parent / "companion"
    else:
        _companion_dir = data_home() / "companion"
    _companion_ask = companion_ask if companion_ask is not None else companion.ask
    _companion_ready = companion_ready if companion_ready is not None else companion.logged_in

    # Resolved books storage directory
    _books_dir = Path(books_dir if books_dir is not None else DEFAULT_BOOKS_DIR)

    # TTS service — one instance per app, shared across requests
    _tts = TTSService(
        cache_dir=audio_cache_dir if audio_cache_dir is not None else DEFAULT_CACHE_DIR
    )

    # Cover thumbnail cache directory
    _cover_cache_dir = Path(
        cover_cache_dir if cover_cache_dir is not None else DEFAULT_COVER_CACHE_DIR
    )
    _cover_cache_dir.mkdir(parents=True, exist_ok=True)

    # Recording job registry — one per app instance (in-process, not persisted)
    _recordings_dir = Path(
        recordings_dir if recordings_dir is not None else DEFAULT_RECORDINGS_DIR
    )
    _rec_registry = RecordingRegistry(_recordings_dir, audio_cache_dir=_tts._cache_dir)

    # The second voice (the owner's own). Its audio lives beside the first
    # voice's: next to the audio cache unless told otherwise, so tests that
    # give a temp audio folder never touch the real one.
    def _book_exists(book_id: int) -> bool:
        return _get_db().execute("SELECT 1 FROM books WHERE id = ?", (book_id,)).fetchone() is not None

    if human_voice is not None:
        _human = human_voice
    else:
        if human_voice_dir is not None:
            _human_dir = Path(human_voice_dir)
        elif audio_cache_dir is not None:
            _human_dir = Path(audio_cache_dir).parent / "voice_omer"
        else:
            _human_dir = Path(DEFAULT_HUMAN_VOICE_DIR)
        _human = HumanVoice(_human_dir, _book_exists)

    def _kokoro_dir(book_id: int) -> Path:
        """The first voice's audio of one book: its own folder, deleted with the book."""
        folder = _tts._cache_dir / f"book_{book_id}"
        folder.mkdir(parents=True, exist_ok=True)
        return folder

    def _check_voice(voice: str) -> None:
        if voice == KOKORO_VOICE:
            return
        if voice != OMER_VOICE:
            raise HTTPException(status_code=422, detail=f"Unknown voice: {voice}")
        if not _human.available():
            raise HTTPException(status_code=503, detail="The Omer voice is not set up on this Mac.")

    app = FastAPI(title="Immersive Reader API", version="0.1.0")

    # Optional startup warm-up (server.py enables; tests leave it off).  Loads
    # the model and initializes espeak in a daemon thread so the first user
    # "Listen" is fast.  Safe: _tts.warm() phonemizes under _ESPEAK_LOCK, so it
    # cannot race a real request's phonemization (the old gibberish bug).
    if warm:
        @app.on_event("startup")  # pragma: no cover
        async def _startup_warm() -> None:  # pragma: no cover
            def _run() -> None:
                try:
                    logger.info("TTS warm-up started (background thread).")
                    _tts.warm()
                    logger.info("TTS warm-up complete.")
                except Exception:
                    logger.exception("TTS warm-up failed (non-fatal); first request loads lazily.")

            threading.Thread(target=_run, daemon=True, name="tts-warmup").start()

    # ------------------------------------------------------------------
    # Internal helpers
    # ------------------------------------------------------------------

    def _sha256_of_bytes(data: bytes) -> str:
        return hashlib.sha256(data).hexdigest()

    def _sha256_of_path(path: Path) -> str:
        return _sha256_of_bytes(path.read_bytes())

    def _find_existing_by_hash(
        content_hash: str, db: sqlite3.Connection
    ) -> BookResponse | None:
        """Return a BookResponse if this hash is already in the library."""
        row = db.execute(
            "SELECT id, title, author, page_count FROM books WHERE content_hash = ?",
            (content_hash,),
        ).fetchone()
        if row is None:
            return None
        return BookResponse(
            id=row["id"],
            title=row["title"],
            author=row["author"],
            page_count=row["page_count"],
        )

    def _register_book(
        title: str,
        author: str,
        path: str,
        page_count: int,
        content_hash: str,
        db: sqlite3.Connection,
    ) -> BookResponse:
        """Insert book + position row and return a BookResponse."""
        cur = db.execute(
            "INSERT INTO books (title, author, path, page_count, content_hash) VALUES (?, ?, ?, ?, ?)",
            (title, author, path, page_count, content_hash),
        )
        book_id = cur.lastrowid
        db.execute(
            "INSERT INTO positions (book_id, page) VALUES (?, 0)",
            (book_id,),
        )
        db.commit()
        return BookResponse(id=book_id, title=title, author=author, page_count=page_count)

    # ------------------------------------------------------------------
    # GET /books
    # ------------------------------------------------------------------

    @app.get("/books", response_model=list[BookResponse])
    def list_books(db: sqlite3.Connection = Depends(_get_db)):
        rows = db.execute(
            "SELECT id, title, author, page_count FROM books ORDER BY id"
        ).fetchall()
        return [
            BookResponse(
                id=r["id"],
                title=r["title"],
                author=r["author"],
                page_count=r["page_count"],
            )
            for r in rows
        ]

    # ------------------------------------------------------------------
    # POST /books
    # ------------------------------------------------------------------

    @app.post("/books", response_model=BookResponse, status_code=201)
    def import_book(body: ImportBookRequest, db: sqlite3.Connection = Depends(_get_db)):
        pdf_path = Path(body.path)

        if not pdf_path.exists():
            raise HTTPException(status_code=422, detail="File not found")

        if pdf_path.suffix.lower() != ".pdf":
            raise HTTPException(status_code=422, detail="Path is not a .pdf file")

        try:
            doc = pymupdf.open(str(pdf_path))
        except Exception as exc:
            raise HTTPException(status_code=422, detail=f"Cannot open PDF: {exc}") from exc

        page_count = doc.page_count
        meta = doc.metadata or {}
        meta_title = meta.get("title", "").strip()
        title = meta_title if meta_title else pdf_path.stem
        author = meta.get("author", "").strip()
        doc.close()

        # Dedupe by content hash — return existing book if already imported.
        content_hash = _sha256_of_path(pdf_path)
        existing = _find_existing_by_hash(content_hash, db)
        if existing is not None:
            return existing

        return _register_book(title, author, str(pdf_path), page_count, content_hash, db)

    # ------------------------------------------------------------------
    # POST /books/upload
    # ------------------------------------------------------------------

    @app.post("/books/upload", response_model=BookResponse, status_code=201)
    def upload_book(
        file: UploadFile = File(...),
        db: sqlite3.Connection = Depends(_get_db),
    ):
        """Upload a PDF via multipart/form-data.

        Saves the file to the configured books directory, reads title and
        page_count via PyMuPDF, dedupes by content hash, and registers the
        book.  Returns the same shape as POST /books.
        """
        # Validate MIME type / extension before reading all bytes
        filename = file.filename or ""
        if not filename.lower().endswith(".pdf"):
            raise HTTPException(
                status_code=422, detail="Uploaded file must be a .pdf"
            )

        raw_bytes = file.file.read()
        if not raw_bytes:
            raise HTTPException(status_code=422, detail="Uploaded file is empty")

        # Validate PDF magic bytes (basic check before calling PyMuPDF)
        if not raw_bytes.startswith(b"%PDF"):
            raise HTTPException(
                status_code=422, detail="Uploaded file is not a valid PDF"
            )

        # Parse with PyMuPDF (operates on bytes via stream)
        try:
            doc = pymupdf.open(stream=raw_bytes, filetype="pdf")
        except Exception as exc:
            raise HTTPException(
                status_code=422, detail=f"Cannot open uploaded PDF: {exc}"
            ) from exc

        page_count = doc.page_count
        meta = doc.metadata or {}
        meta_title = meta.get("title", "").strip()
        stem = Path(filename).stem
        title = meta_title if meta_title else stem
        author = meta.get("author", "").strip()
        doc.close()

        # Dedupe by content hash — return existing book if already imported.
        content_hash = _sha256_of_bytes(raw_bytes)
        existing = _find_existing_by_hash(content_hash, db)
        if existing is not None:
            return existing

        # Persist the bytes to the books directory
        _books_dir.mkdir(parents=True, exist_ok=True)
        dest_path = _books_dir / filename
        # If a file with that name already exists (different hash), make unique
        if dest_path.exists() and _sha256_of_path(dest_path) != content_hash:
            base = Path(filename).stem
            suffix = Path(filename).suffix
            counter = 1
            while dest_path.exists():
                dest_path = _books_dir / f"{base}_{counter}{suffix}"
                counter += 1

        dest_path.write_bytes(raw_bytes)

        return _register_book(title, author, str(dest_path), page_count, content_hash, db)

    # ------------------------------------------------------------------
    # DELETE /books/{id}
    # ------------------------------------------------------------------

    @app.delete("/books/{book_id}", status_code=204)
    def delete_book(book_id: int, db: sqlite3.Connection = Depends(_get_db)):
        """Remove a book, its position/section rows and everything the app
        made for it: the narration audio of both voices, its recordings and its
        cover thumbnail.

        Returns 204 on success, 404 if the book id is not found.
        Stored PDF files on disk are NOT removed (local-first: user owns files).
        """
        row = db.execute(
            "SELECT id FROM books WHERE id = ?", (book_id,)
        ).fetchone()
        if row is None:
            raise HTTPException(status_code=404, detail="Book not found")

        db.execute("DELETE FROM sections WHERE book_id = ?", (book_id,))
        db.execute("DELETE FROM positions WHERE book_id = ?", (book_id,))
        db.execute("DELETE FROM books WHERE id = ?", (book_id,))
        db.commit()

        # After the row is gone: audio still being made finds no book and is dropped.
        shutil.rmtree(_tts._cache_dir / f"book_{book_id}", ignore_errors=True)
        _human.forget_book(book_id)
        _rec_registry.forget_book(book_id)
        (_cover_cache_dir / f"cover_{book_id}.png").unlink(missing_ok=True)
        return Response(status_code=204)

    # ------------------------------------------------------------------
    # GET /books/{id}/file
    # ------------------------------------------------------------------

    @app.get("/books/{book_id}/file")
    def get_book_file(
        book_id: int,
        if_none_match: str | None = Header(None),
        db: sqlite3.Connection = Depends(_get_db),
    ):
        row = db.execute(
            "SELECT path FROM books WHERE id = ?", (book_id,)
        ).fetchone()
        if row is None:
            raise HTTPException(status_code=404, detail="Book not found")

        pdf_path = Path(row["path"])
        if not pdf_path.exists():
            raise HTTPException(status_code=404, detail="PDF file missing from disk")

        # Let the browser keep its copy of the book: it stores the file and, on
        # the next open, only asks "still the same?" (a few bytes) instead of
        # downloading tens of MB again. "no-cache" = always ask first, so a
        # replaced file is never served stale.
        stat = pdf_path.stat()
        etag = f'"{stat.st_mtime_ns:x}-{stat.st_size:x}"'
        cache_headers = {"ETag": etag, "Cache-Control": "private, no-cache"}
        if if_none_match is not None and etag in [
            tag.strip().removeprefix("W/") for tag in if_none_match.split(",")
        ]:
            return Response(status_code=304, headers=cache_headers)

        return FileResponse(
            path=str(pdf_path),
            media_type="application/pdf",
            headers={
                **cache_headers,
                # RFC 5987 form: a header can only carry Latin-1, and book file
                # names often hold other characters (e.g. the curly quote in
                # "O’Reilly").
                "Content-Disposition": f"inline; filename*=UTF-8''{quote(pdf_path.name)}",
            },
        )

    # ------------------------------------------------------------------
    # GET /books/{id}/cover
    # ------------------------------------------------------------------

    # Target width for the cover thumbnail (pixels).  The scale factor is
    # computed per-page so that page 0 is rendered at approximately this width.
    _COVER_TARGET_WIDTH_PX = 400

    @app.get("/books/{book_id}/cover")
    def get_book_cover(book_id: int, db: sqlite3.Connection = Depends(_get_db)):
        """Return a PNG thumbnail of page 0 of the book.

        Rendered via PyMuPDF at ~400 px width.  The PNG is cached on disk
        (keyed by book_id) so it is generated only once.  Returns 404 for
        an unknown book id.
        """
        row = db.execute(
            "SELECT path FROM books WHERE id = ?", (book_id,)
        ).fetchone()
        if row is None:
            raise HTTPException(status_code=404, detail="Book not found")

        # Stable cache path: one file per book_id (page 0 never changes).
        cache_path = _cover_cache_dir / f"cover_{book_id}.png"
        if cache_path.exists():
            return Response(content=cache_path.read_bytes(), media_type="image/png")

        pdf_path = Path(row["path"])
        if not pdf_path.exists():
            raise HTTPException(status_code=404, detail="PDF file missing from disk")

        try:
            doc = pymupdf.open(str(pdf_path))
            page = doc[0]
            scale = _COVER_TARGET_WIDTH_PX / page.rect.width
            mat = pymupdf.Matrix(scale, scale)
            pix = page.get_pixmap(matrix=mat)
            png_bytes = pix.tobytes("png")
            doc.close()
        except Exception as exc:
            raise HTTPException(
                status_code=500, detail=f"Could not render cover: {exc}"
            ) from exc

        cache_path.write_bytes(png_bytes)
        return Response(content=png_bytes, media_type="image/png")

    # ------------------------------------------------------------------
    # GET /books/{id}/position
    # ------------------------------------------------------------------

    @app.get("/books/{book_id}/position", response_model=PositionResponse)
    def get_position(book_id: int, db: sqlite3.Connection = Depends(_get_db)):
        book_row = db.execute(
            "SELECT id FROM books WHERE id = ?", (book_id,)
        ).fetchone()
        if book_row is None:
            raise HTTPException(status_code=404, detail="Book not found")

        pos_row = db.execute(
            "SELECT page FROM positions WHERE book_id = ?", (book_id,)
        ).fetchone()
        page = pos_row["page"] if pos_row else 0
        return PositionResponse(page=page)

    # ------------------------------------------------------------------
    # PUT /books/{id}/position
    # ------------------------------------------------------------------

    @app.put("/books/{book_id}/position", response_model=PositionResponse)
    def set_position(
        book_id: int,
        body: SetPositionRequest,
        db: sqlite3.Connection = Depends(_get_db),
    ):
        book_row = db.execute(
            "SELECT id FROM books WHERE id = ?", (book_id,)
        ).fetchone()
        if book_row is None:
            raise HTTPException(status_code=404, detail="Book not found")

        db.execute(
            """
            INSERT INTO positions (book_id, page) VALUES (?, ?)
            ON CONFLICT(book_id) DO UPDATE SET page = excluded.page
            """,
            (book_id, body.page),
        )
        db.commit()
        return PositionResponse(page=body.page)

    # ------------------------------------------------------------------
    # GET /books/{id}/sections
    # ------------------------------------------------------------------

    @app.get("/books/{book_id}/sections", response_model=list[SectionResponse])
    def list_sections(book_id: int, db: sqlite3.Connection = Depends(_get_db)):
        book_row = db.execute(
            "SELECT id FROM books WHERE id = ?", (book_id,)
        ).fetchone()
        if book_row is None:
            raise HTTPException(status_code=404, detail="Book not found")
        return get_sections(book_id, db)

    # ------------------------------------------------------------------
    # GET /books/{id}/current-section?page=N
    # ------------------------------------------------------------------

    @app.get("/books/{book_id}/current-section", response_model=SectionResponse)
    def current_section(
        book_id: int,
        page: int = Query(..., ge=0),
        db: sqlite3.Connection = Depends(_get_db),
    ):
        book_row = db.execute(
            "SELECT id FROM books WHERE id = ?", (book_id,)
        ).fetchone()
        if book_row is None:
            raise HTTPException(status_code=404, detail="Book not found")

        section = get_current_section(book_id, page, db)
        if section is None:
            raise HTTPException(status_code=404, detail="No sections found for this book")
        return section

    # ------------------------------------------------------------------
    # GET /books/{id}/sections/{sec_id}/narration-text
    # ------------------------------------------------------------------

    @app.get(
        "/books/{book_id}/sections/{sec_id}/narration-text",
        response_model=NarrationTextResponse,
    )
    def narration_text(
        book_id: int,
        sec_id: str,
        db: sqlite3.Connection = Depends(_get_db),
    ):
        book_row = db.execute(
            "SELECT path FROM books WHERE id = ?", (book_id,)
        ).fetchone()
        if book_row is None:
            raise HTTPException(status_code=404, detail="Book not found")

        section = get_section_by_sec_id(book_id, sec_id, db)
        if section is None:
            raise HTTPException(status_code=404, detail="Section not found")

        text = extract_narration_text(
            book_row["path"],
            section["start_page"],
            section["end_page"],
        )
        return NarrationTextResponse(text=text)

    # ------------------------------------------------------------------
    # GET /books/{id}/sections/{sec_id}/audio
    # ------------------------------------------------------------------

    @app.get("/books/{book_id}/sections/{sec_id}/audio")
    def section_audio(
        book_id: int,
        sec_id: str,
        db: sqlite3.Connection = Depends(_get_db),
    ):
        book_row = db.execute(
            "SELECT path FROM books WHERE id = ?", (book_id,)
        ).fetchone()
        if book_row is None:
            raise HTTPException(status_code=404, detail="Book not found")

        section = get_section_by_sec_id(book_id, sec_id, db)
        if section is None:
            raise HTTPException(status_code=404, detail="Section not found")

        text = extract_narration_text(
            book_row["path"],
            section["start_page"],
            section["end_page"],
        )
        if not text.strip():
            raise HTTPException(
                status_code=422,
                detail="No narration text available for this section",
            )

        wav_bytes = _tts.synthesize(text, _kokoro_dir(book_id))
        return Response(content=wav_bytes, media_type="audio/wav")

    # ------------------------------------------------------------------
    # Helpers shared by page narration endpoints
    # ------------------------------------------------------------------

    def _get_book_path_and_count(
        book_id: int, db: sqlite3.Connection
    ) -> tuple[str, int]:
        """Return (pdf_path, page_count) or raise 404 if book not found."""
        row = db.execute(
            "SELECT path, page_count FROM books WHERE id = ?", (book_id,)
        ).fetchone()
        if row is None:
            raise HTTPException(status_code=404, detail="Book not found")
        return row["path"], row["page_count"]

    def _validate_page(page: int, page_count: int) -> None:
        """Raise 404 if *page* is out of range for the book."""
        if page < 0 or page >= page_count:
            raise HTTPException(
                status_code=404,
                detail=f"Page {page} out of range (book has {page_count} pages, 0-indexed 0–{page_count - 1})",
            )

    # ------------------------------------------------------------------
    # GET /books/{id}/narration/text?page=N
    # ------------------------------------------------------------------

    @app.get(
        "/books/{book_id}/narration/text",
        response_model=PageNarrationTextResponse,
    )
    def page_narration_text(
        book_id: int,
        page: int = Query(..., ge=0),
        db: sqlite3.Connection = Depends(_get_db),
    ):
        """Return cleaned, narration-ready text for a single 0-based page.

        Applies the same extraction pipeline as the section endpoint (strip
        headers/footers/captions/code, rejoin hyphens, join wrapped lines)
        but scoped to exactly one page so the frontend can start narration
        at the reader's current page and chain forward page-by-page.
        """
        pdf_path, page_count = _get_book_path_and_count(book_id, db)
        _validate_page(page, page_count)

        text = whole_sentence_page_text(extract_narration_text, pdf_path, page, page_count)
        return PageNarrationTextResponse(page=page, text=text)

    # ------------------------------------------------------------------
    # GET /books/{id}/narration/audio?page=N
    # ------------------------------------------------------------------

    @app.get("/books/{book_id}/narration/audio")
    def page_narration_audio(
        book_id: int,
        page: int = Query(..., ge=0),
        db: sqlite3.Connection = Depends(_get_db),
    ):
        """Return WAV bytes for a single 0-based page, cached per (book, page).

        Cache key uses the page's cleaned narration text so that if the text
        extraction result changes the audio is regenerated.  Repeat requests
        with unchanged text return the cached file without invoking Kokoro.
        """
        pdf_path, page_count = _get_book_path_and_count(book_id, db)
        _validate_page(page, page_count)

        text = whole_sentence_page_text(extract_narration_text, pdf_path, page, page_count)
        if not text.strip():
            raise HTTPException(
                status_code=422,
                detail=f"No narration text available for page {page}",
            )

        wav_bytes = _tts.synthesize(text, _kokoro_dir(book_id))
        return Response(content=wav_bytes, media_type="audio/wav")

    # ------------------------------------------------------------------
    # Streaming narration (issue 08): per-chunk playback so audio starts in
    # ~2-3s instead of waiting for the whole page.
    #
    #   GET /narration/plan?page=N   -> { page, chunk_count }
    #   GET /narration/chunk?page=N&i=K -> WAV bytes for chunk K
    #
    # The frontend fetches chunk 0 and starts playing it, then fetches the
    # remaining chunks while chunk 0 plays.  Synthesis is far faster than
    # playback, so later chunks are ready well before they are needed.
    # ------------------------------------------------------------------

    @app.get("/narration/voices", response_model=list[NarrationVoice])
    def narration_voices():
        """The voices that can read on this Mac; the first is the default."""
        voices = [NarrationVoice(id=KOKORO_VOICE, name="Kokoro")]
        if _human.available():
            voices.append(NarrationVoice(id=OMER_VOICE, name="Omer"))
        return voices

    @app.get(
        "/books/{book_id}/narration/plan",
        response_model=NarrationPlanResponse,
    )
    def page_narration_plan(
        book_id: int,
        page: int = Query(..., ge=0),
        voice: str = Query(KOKORO_VOICE, description="kokoro or omer"),
        db: sqlite3.Connection = Depends(_get_db),
    ):
        """Return the number of audio chunks for a single 0-based page."""
        pdf_path, page_count = _get_book_path_and_count(book_id, db)
        _validate_page(page, page_count)

        text = whole_sentence_page_text(extract_narration_text, pdf_path, page, page_count)
        if not text.strip():
            raise HTTPException(
                status_code=422,
                detail=f"No narration text available for page {page}",
            )
        _check_voice(voice)
        chunks = _tts.chunks(text)
        if voice == OMER_VOICE:
            durations = [_human.chunk_seconds(book_id, c) for c in chunks]
        else:
            folder = _kokoro_dir(book_id)
            durations = [_tts.chunk_seconds(c, folder) for c in chunks]
        return NarrationPlanResponse(page=page, chunk_count=len(chunks), durations=durations)

    @app.get("/books/{book_id}/narration/chunk")
    def page_narration_chunk(
        book_id: int,
        page: int = Query(..., ge=0),
        i: int = Query(..., ge=0, description="0-based chunk index within the page"),
        voice: str = Query(KOKORO_VOICE, description="kokoro or omer"),
        db: sqlite3.Connection = Depends(_get_db),
    ):
        """Return the audio of chunk *i* of a single 0-based page (WAV; the
        Omer voice gives AAC in .m4a).

        Each chunk is kept in its book's folder, so repeat requests reuse the
        same audio.  Returns 404 for an out-of-range chunk index and 422 when
        the page has no narration text.
        """
        _check_voice(voice)
        pdf_path, page_count = _get_book_path_and_count(book_id, db)
        _validate_page(page, page_count)

        text = whole_sentence_page_text(extract_narration_text, pdf_path, page, page_count)
        if not text.strip():
            raise HTTPException(
                status_code=422,
                detail=f"No narration text available for page {page}",
            )
        if voice == OMER_VOICE:
            chunks = _tts.chunks(text)
            if i >= len(chunks):
                raise HTTPException(status_code=404, detail=f"chunk index {i} out of range (0–{len(chunks) - 1})")

            def _ahead() -> list[tuple[int, str]]:
                """What follows this chunk: the rest of its page, then the next page(s)."""
                todo = [(book_id, c) for c in chunks[i + 1 :]]
                for pg in range(page + 1, min(page + 1 + _AHEAD_PAGES, page_count)):
                    pg_text = whole_sentence_page_text(extract_narration_text, pdf_path, pg, page_count)
                    if pg_text.strip():
                        todo += [(book_id, c) for c in _tts.chunks(pg_text)]
                return todo

            _human.make_ahead(_ahead)
            try:
                data, media = _human.chunk(book_id, chunks[i])
            except LookupError as exc:  # the book was deleted while its audio was being made
                raise HTTPException(status_code=404, detail="Book not found") from exc
            except (RuntimeError, TimeoutError, OSError) as exc:
                logger.exception("Omer voice failed on book %d page %d chunk %d", book_id, page, i)
                raise HTTPException(status_code=503, detail=f"The Omer voice failed: {exc}") from exc
            return Response(content=data, media_type=media)

        try:
            wav_bytes = _tts.synthesize_chunk(text, i, _kokoro_dir(book_id))
        except IndexError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        return Response(content=wav_bytes, media_type="audio/wav")

    # ------------------------------------------------------------------
    # Recording — background job endpoints (issues #40/#41/#43)
    #
    #   POST   /books/{id}/narration/record?start_page=N&end_page=M
    #   GET    /books/{id}/narration/record/{job_id}
    #   POST   /books/{id}/narration/record/{job_id}/stop
    #   GET    /books/{id}/narration/record/{job_id}/download
    #
    # The worker streams samples directly to an MP3 file on disk so RAM
    # usage is O(one page) rather than O(whole chapter).  A stopped job
    # keeps everything synthesised so far (keep-partial).
    # ------------------------------------------------------------------

    def _rec_progress_response(job: "object") -> RecordProgressResponse:
        """Build a RecordProgressResponse from a RecordJob (avoids circular import)."""
        from .recording import RecordJob as _RecordJob  # already imported at module level

        assert isinstance(job, _RecordJob)
        return RecordProgressResponse(
            job_id=job.job_id,
            status=job.status,
            pages_done=job.pages_done,
            total_pages=job.total_pages,
            percent=job.percent,
            error=job.error,
            download_ready=job.download_ready,
        )

    @app.post(
        "/books/{book_id}/narration/record",
        response_model=RecordStartResponse,
        status_code=202,
    )
    def narration_record_start(
        book_id: int,
        start_page: int = Query(..., ge=0, description="0-based start page (inclusive)"),
        end_page: int = Query(..., ge=0, description="0-based end page (inclusive)"),
        voice: str = Query(KOKORO_VOICE, description="kokoro or omer"),
        db: sqlite3.Connection = Depends(_get_db),
    ) -> RecordStartResponse:
        """Start a background recording job for pages [start_page, end_page].

        Returns immediately with a job_id.  Poll the progress endpoint to track
        completion.  start_page and end_page are 0-based inclusive.
        """
        _check_voice(voice)
        pdf_path, page_count = _get_book_path_and_count(book_id, db)
        _validate_page(start_page, page_count)
        _validate_page(end_page, page_count)
        if end_page < start_page:
            raise HTTPException(
                status_code=422,
                detail=f"end_page ({end_page}) must be >= start_page ({start_page})",
            )

        def _synthesize_page(text: str) -> bytes:
            if voice == OMER_VOICE:
                return _human.page_wav(book_id, _tts.chunks(text))
            return _tts.synthesize(text, _kokoro_dir(book_id))

        job = _rec_registry.start_job(
            book_id=book_id,
            start_page=start_page,
            end_page=end_page,
            pdf_path=pdf_path,
            synthesize_page=_synthesize_page,
        )
        return RecordStartResponse(job_id=job.job_id, total_pages=job.total_pages)

    @app.get(
        "/books/{book_id}/narration/record/{job_id}",
        response_model=RecordProgressResponse,
    )
    def narration_record_progress(
        book_id: int,
        job_id: str,
    ) -> RecordProgressResponse:
        """Return the current progress of a recording job.

        Status values: "running", "done", "stopped", "error".
        download_ready is True when the file is finalised (done or stopped).
        """
        job = _rec_registry.get_job(job_id)
        if job is None:
            raise HTTPException(status_code=404, detail="Recording job not found")
        return _rec_progress_response(job)

    @app.post(
        "/books/{book_id}/narration/record/{job_id}/stop",
        response_model=RecordProgressResponse,
    )
    def narration_record_stop(
        book_id: int,
        job_id: str,
    ) -> RecordProgressResponse:
        """Signal the recording worker to stop after the current page.

        The partial file is finalised and remains downloadable (keep-partial).
        Idempotent: stopping an already-finished job is harmless.
        """
        job = _rec_registry.stop_job(job_id)
        if job is None:
            raise HTTPException(status_code=404, detail="Recording job not found")
        return _rec_progress_response(job)

    @app.get("/books/{book_id}/narration/record/{job_id}/download")
    def narration_record_download(
        book_id: int,
        job_id: str,
    ) -> FileResponse:
        """Serve the finalised recording as a downloadable MP3 attachment.

        Returns 409 if the job is still running (file not yet finalised) and
        404 if the job_id is unknown.  Uses FastAPI FileResponse so the file
        is streamed from disk — NOT loaded into RAM.
        """
        job = _rec_registry.get_job(job_id)
        if job is None:
            raise HTTPException(status_code=404, detail="Recording job not found")
        if not job.download_ready:
            raise HTTPException(
                status_code=409,
                detail="Recording is still in progress; wait for status 'done' or 'stopped'",
            )
        if not job.output_path.exists():
            raise HTTPException(
                status_code=404,
                detail="Recording file not found on disk",
            )
        filename = (
            f"narration-book{job.book_id}"
            f"-p{job.start_page + 1}-{job.end_page + 1}.mp3"
        )
        return FileResponse(
            path=str(job.output_path),
            media_type="audio/mpeg",
            filename=filename,
            headers={
                "Content-Disposition": f'attachment; filename="{filename}"',
                "Content-Length": str(job.output_path.stat().st_size),
            },
        )

    # ------------------------------------------------------------------
    # GET /books/{id}/search?q=<term>
    # ------------------------------------------------------------------

    _SEARCH_MAX_HITS = 100
    _SNIPPET_CONTEXT_CHARS = 120  # characters of context around the match

    @app.get("/books/{book_id}/search", response_model=list[SearchHit])
    def search_book(
        book_id: int,
        q: str = Query(..., min_length=1),
        db: sqlite3.Connection = Depends(_get_db),
    ):
        """Case-insensitive full-book search over raw page text.

        Returns up to 100 hits as [{page, snippet}] where *page* is the
        0-based page index and *snippet* is a short surrounding context.
        Raw (uncleaned) page text is used so that code blocks and headings
        are also searchable.
        """
        row = db.execute(
            "SELECT path, page_count FROM books WHERE id = ?", (book_id,)
        ).fetchone()
        if row is None:
            raise HTTPException(status_code=404, detail="Book not found")

        pdf_path: str = row["path"]
        page_count: int = row["page_count"]
        term_lower = q.lower()
        hits: list[SearchHit] = []

        import pymupdf as _pymupdf  # already imported at module level; alias for clarity

        doc = _pymupdf.open(pdf_path)
        try:
            for pg_idx in range(page_count):
                if len(hits) >= _SEARCH_MAX_HITS:
                    break
                raw = doc[pg_idx].get_text("text")
                raw_lower = raw.lower()
                pos = raw_lower.find(term_lower)
                while pos != -1 and len(hits) < _SEARCH_MAX_HITS:
                    # Build a surrounding snippet
                    start = max(0, pos - _SNIPPET_CONTEXT_CHARS // 2)
                    end = min(len(raw), pos + len(q) + _SNIPPET_CONTEXT_CHARS // 2)
                    snippet = raw[start:end].replace("\n", " ").strip()
                    if start > 0:
                        snippet = "…" + snippet
                    if end < len(raw):
                        snippet = snippet + "…"
                    hits.append(SearchHit(page=pg_idx, snippet=snippet))
                    pos = raw_lower.find(term_lower, pos + 1)
        finally:
            doc.close()

        return hits

    # ------------------------------------------------------------------
    # Client log — the browser reports what went wrong on its side (e.g. a
    # narration error), so the server's log tells the whole story of a failure.
    # ------------------------------------------------------------------

    @app.post("/client-log", status_code=204)
    def client_log(body: ClientLogRequest):
        logger.warning("browser reported [%s]: %s", body.where, body.detail)
        return Response(status_code=204)

    # ------------------------------------------------------------------
    # AI companion (summarise / ask) — key stays server-side (ADR-0011)
    # ------------------------------------------------------------------

    @app.get("/ai/status", response_model=AiStatusResponse)
    def ai_status():
        return AiStatusResponse(
            ready=_companion_ready(),
            models=[AiModel(id=m, name=name) for m, name in companion.MODELS],
            default_model=companion.DEFAULT_MODEL,
        )

    @app.post("/ai", response_model=AiActionResponse)
    def ai_action(body: AiActionRequest):
        if body.model not in companion.MODEL_IDS:
            raise HTTPException(status_code=422, detail=f"Unknown model: {body.model}")
        if not body.session_id and not body.window_text.strip():
            raise HTTPException(status_code=422, detail="Nothing to read: the passage is empty.")
        prompt = companion.build_prompt(
            body.mode,  # type: ignore[arg-type]
            body.instruction,
            body.window_text,
            same_window=bool(body.session_id) and body.same_window,
        )
        try:
            answer = _companion_ask(prompt, body.model, _companion_dir, body.session_id or None)
        except companion.SessionGone as exc:
            raise HTTPException(
                status_code=410,
                detail="This conversation is no longer on this Mac. Clear it to start a new one.",
            ) from exc
        except companion.CompanionError as exc:
            raise HTTPException(status_code=502, detail=str(exc)) from exc
        return AiActionResponse(
            text=answer.text,
            session_id=answer.session_id,
            model_used=answer.model_used,
            resume_command=companion.resume_command(_companion_dir, answer.session_id),
        )

    return app
