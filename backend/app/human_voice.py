"""The second narration voice: the owner's own voice ("omer").

The main program's side. The model lives in its own process
(app.human_voice_child); here are the process handle, the audio kept on disk
and the making ahead.

Audio on disk: ``<root>/book_<id>/<key>.m4a``, one file per chunk of text, in
one folder per book so that deleting the book deletes all of it. It is slow to
make (about as long as it plays), so it is never evicted: it goes only with
its book.
"""

from __future__ import annotations

import hashlib
import io
import logging
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
from collections import deque
from multiprocessing.connection import Connection
from pathlib import Path
from typing import Callable

import numpy as np
import soundfile as sf

from .tts import _SENTINEL_SILENCE_SAMPLES, _SILENCE_SAMPLES, sentinel_wav, silence_wav, speech_text

logger = logging.getLogger(__name__)

BACKEND = Path(__file__).resolve().parents[1]

VOICE_ID = "omer"
VOICE_MODULE = "app.human_voice_omer"
# The voice's own Python (backend/requirements-voice.txt): its packages clash with the reader's.
DEFAULT_PYTHON = os.environ.get("OMER_VOICE_PYTHON") or str(BACKEND / ".venv-voice" / "bin" / "python")
DEFAULT_REF_AUDIO = os.environ.get("OMER_VOICE_REF_AUDIO") or str(
    Path("~/Library/Application Support/CarBuddy/ref-omer.wav").expanduser()
)

CHUNK_LIMIT = 300  # seconds for one chunk, loading included; a chunk takes 5-30 s, so only a hung process reaches this
IDLE_RELEASE = 600  # seconds with no chunk made before the process (and its memory) is let go
SAMPLE_RATE = 24000  # the reader's audio rate; the voice model's own rate is the same
_KEY_VERSION = "omer-v1"  # change when the voice's sound changes, so old audio is not reused
_HAS_WORD = re.compile(r"\w")


class Child:
    """The voice process. (text of one chunk, the .m4a to write) in, the chunk's
    length in seconds out. The process starts at the first call; `release` ends it."""

    def __init__(self, python: str = DEFAULT_PYTHON, module: str = VOICE_MODULE, limit: float = CHUNK_LIMIT):
        self.python, self.module, self.limit = python, module, limit
        self.proc: subprocess.Popen | None = None
        self.conn: Connection | None = None

    def __call__(self, text: str, out: Path) -> float:
        if self.proc is not None and self.proc.poll() is not None:  # died while resting
            self.release()
        if self.proc is None:
            mine, theirs = socket.socketpair()
            self.proc = subprocess.Popen(
                [self.python, "-m", "app.human_voice_child", self.module, str(theirs.fileno())],
                cwd=BACKEND,
                pass_fds=[theirs.fileno()],
            )
            theirs.close()
            self.conn = Connection(mine.detach())
        conn = self.conn
        try:
            conn.send((text, str(out)))
            if not conn.poll(self.limit):
                raise TimeoutError(f"voice: no answer in {self.limit} s")
            ok, value = conn.recv()  # EOFError when the process died
        except BaseException:
            self.release()  # dead or hung: the next try starts a fresh one
            out.unlink(missing_ok=True)  # and what it was writing
            for leftover in out.parent.glob("encode-*"):
                shutil.rmtree(leftover, ignore_errors=True)
            raise
        if not ok:
            raise RuntimeError(f"voice: {value}")
        return value

    @property
    def loaded(self) -> bool:
        proc = self.proc
        return proc is not None and proc.poll() is None

    def release(self) -> None:
        """End the process (and so free all its memory). Safe to call at any time."""
        proc, conn, self.proc, self.conn = self.proc, self.conn, None, None
        if conn:
            conn.close()  # a process waiting for text sees the end and exits by itself
        if proc:
            try:
                proc.wait(5)
            except subprocess.TimeoutExpired:  # busy or hung
                proc.kill()
                proc.wait()


def _m4a_seconds(path: Path) -> float | None:
    """Length of a kept .m4a, read from its header (the 'mvhd' box: a time
    scale and a duration in that scale). None when it cannot be read."""
    try:
        data = path.read_bytes()
        at = data.find(b"mvhd")
        if at == -1:
            return None
        body = data[at + 4 :]
        if body[0] == 1:  # 64-bit times
            scale = int.from_bytes(body[20:24], "big")
            length = int.from_bytes(body[24:32], "big")
        else:
            scale = int.from_bytes(body[12:16], "big")
            length = int.from_bytes(body[16:20], "big")
        return length / scale if scale else None
    except (OSError, IndexError):
        return None


def _m4a_samples(path: Path) -> np.ndarray:
    """A kept .m4a back as samples (for Record, which writes one MP3)."""
    with tempfile.TemporaryDirectory(prefix="reader-voice-") as d:
        wav = Path(d) / "out.wav"
        subprocess.run(["afconvert", "-f", "WAVE", "-d", "LEI16", str(path), str(wav)], check=True)
        samples, sr = sf.read(wav, dtype="float32")
    if sr != SAMPLE_RATE:
        raise RuntimeError(f"voice audio is {sr} Hz, expected {SAMPLE_RATE}")
    return samples


class HumanVoice:
    """Audio in the owner's voice, per book.

    ``book_exists(book_id)`` is asked just before a made chunk is put in place,
    so a chunk that finishes after its book was deleted is thrown away.
    """

    def __init__(
        self,
        root: Path,
        book_exists: Callable[[int], bool],
        *,
        python: str = DEFAULT_PYTHON,
        module: str = VOICE_MODULE,
        ref_audio: str | None = DEFAULT_REF_AUDIO,
        idle_release: float = IDLE_RELEASE,
    ) -> None:
        self._root = Path(root)
        self._book_exists = book_exists
        self._python, self._ref_audio = python, ref_audio
        self._child = Child(python, module)
        self._make_lock = threading.Lock()  # one chunk is made at a time
        self._files_lock = threading.Lock()  # putting a chunk in place and deleting a book must not run together
        self._state = threading.Lock()
        self._waiting = 0  # requests waiting for a chunk right now: making ahead steps aside for them
        self._plan: Callable[[], list[tuple[int, str]]] | None = None  # the newest "what to make ahead"
        self._wake = threading.Event()
        self._last_made = time.monotonic()
        self._idle_release = idle_release
        self._threads_started = False

    # ---- what is there -------------------------------------------------

    def available(self) -> bool:
        """Can this voice speak on this Mac: its Python and the recording are there."""
        return Path(self._python).exists() and (self._ref_audio is None or Path(self._ref_audio).exists())

    def book_dir(self, book_id: int) -> Path:
        return self._root / f"book_{book_id}"

    def _path(self, book_id: int, words: str) -> Path:
        key = hashlib.sha256(f"{_KEY_VERSION}||{words}".encode("utf-8")).hexdigest()
        return self.book_dir(book_id) / f"{key}.m4a"

    # ---- one chunk -----------------------------------------------------

    def chunk(self, book_id: int, chunk_text: str) -> tuple[bytes, str]:
        """(audio bytes, media type) of one chunk of a page (see TTSService.chunks)."""
        silence = sentinel_wav(chunk_text)
        if silence is not None:
            return silence, "audio/wav"
        words = speech_text(chunk_text).strip()
        if not _HAS_WORD.search(words):  # the model fails on text with no words
            return silence_wav(_SILENCE_SAMPLES), "audio/wav"
        path = self._path(book_id, words)
        if not path.exists():
            self._make(book_id, words, path, waiting=True)
        return path.read_bytes(), "audio/mp4"

    def chunk_seconds(self, book_id: int, chunk_text: str) -> float | None:
        """Length in seconds of a chunk whose sound is already made; None when
        it still has to be made. Pauses are always known."""
        samples = _SENTINEL_SILENCE_SAMPLES.get(chunk_text)
        if samples is not None:
            return samples / SAMPLE_RATE
        words = speech_text(chunk_text).strip()
        if not _HAS_WORD.search(words):
            return _SILENCE_SAMPLES / SAMPLE_RATE
        path = self._path(book_id, words)
        return _m4a_seconds(path) if path.exists() else None

    def _make(self, book_id: int, words: str, path: Path, *, waiting: bool) -> None:
        if waiting:
            with self._state:
                self._waiting += 1
        try:
            with self._make_lock:
                if path.exists():  # made while this call waited for its turn
                    return
                folder = path.parent
                with self._files_lock:
                    if not self._book_exists(book_id):
                        raise LookupError(f"book {book_id} is gone")
                    folder.mkdir(parents=True, exist_ok=True)
                part = folder / f"{path.stem}.part"
                started = time.monotonic()
                seconds = self._child(words, part)
                self._last_made = time.monotonic()
                logger.info("voice omer: %d letters, %.1f s of sound, made in %.1f s", len(words), seconds, self._last_made - started)
                with self._files_lock:
                    if self._book_exists(book_id):
                        os.replace(part, path)
                    else:  # deleted meanwhile: nothing of it comes back
                        shutil.rmtree(folder, ignore_errors=True)
                        raise LookupError(f"book {book_id} is gone")
        finally:
            if waiting:
                with self._state:
                    self._waiting -= 1

    # ---- a whole page, for Record --------------------------------------

    def page_wav(self, book_id: int, chunks: list[str]) -> bytes:
        """The page's chunks as one WAV, as TTSService.synthesize gives for the first voice."""
        gap = np.zeros(_SILENCE_SAMPLES, dtype=np.float32)
        arrays: list[np.ndarray] = []
        for i, chunk_text in enumerate(chunks):
            data, media = self.chunk(book_id, chunk_text)
            if media == "audio/wav":
                samples, _sr = sf.read(io.BytesIO(data), dtype="float32")
            else:
                samples = _m4a_samples(self._path(book_id, speech_text(chunk_text).strip()))
            arrays.append(samples)
            if i < len(chunks) - 1 and sentinel_wav(chunk_text) is None:
                arrays.append(gap)
        buf = io.BytesIO()
        sf.write(buf, np.concatenate(arrays) if arrays else np.zeros(1, dtype=np.float32), SAMPLE_RATE, format="WAV")
        return buf.getvalue()

    # ---- making ahead --------------------------------------------------

    def make_ahead(self, plan: Callable[[], list[tuple[int, str]]]) -> None:
        """Make these chunks in the background, in order: `plan()` gives (book id, chunk text).
        A newer plan replaces the one before it, so only what follows the latest request is made."""
        with self._state:
            self._plan = plan
            if not self._threads_started:
                self._threads_started = True
                threading.Thread(target=self._ahead_loop, daemon=True, name="voice-ahead").start()
                threading.Thread(target=self._idle_loop, daemon=True, name="voice-idle").start()
        self._wake.set()

    def _ahead_loop(self) -> None:
        todo: deque[tuple[int, str]] = deque()
        while True:
            if not todo:
                self._wake.wait()
            self._wake.clear()
            with self._state:
                plan, self._plan = self._plan, None
            if plan is not None:
                try:
                    todo = deque(plan())
                except Exception:
                    logger.exception("voice omer: could not plan ahead")
                    todo = deque()
            while todo and not self._wake.is_set():
                if self._waiting:  # someone waits for a chunk right now: theirs first
                    time.sleep(0.1)
                    continue
                book_id, chunk_text = todo.popleft()
                if sentinel_wav(chunk_text) is not None:
                    continue
                words = speech_text(chunk_text).strip()
                if not _HAS_WORD.search(words):
                    continue
                path = self._path(book_id, words)
                if path.exists():
                    continue
                try:
                    self._make(book_id, words, path, waiting=False)
                except Exception as exc:  # a deleted book, a voice error: stop this plan
                    logger.warning("voice omer: making ahead stopped: %s", exc)
                    todo.clear()

    def _idle_loop(self) -> None:
        while True:
            time.sleep(30)
            if self._child.loaded and time.monotonic() - self._last_made > self._idle_release:
                if self._make_lock.acquire(blocking=False):
                    try:
                        logger.info("voice omer: idle, its process is ended")
                        self._child.release()
                    finally:
                        self._make_lock.release()

    # ---- delete --------------------------------------------------------

    def forget_book(self, book_id: int) -> None:
        """Remove all this voice's audio of a book. Call after the book's row is gone."""
        with self._state:
            self._plan = lambda: []  # stop making ahead
        self._wake.set()
        with self._files_lock:
            shutil.rmtree(self.book_dir(book_id), ignore_errors=True)

    def release(self) -> None:
        """End the voice process (tests, shutdown)."""
        with self._make_lock:
            self._child.release()
