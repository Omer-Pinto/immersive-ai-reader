"""Local TTS service using kokoro-onnx.

Responsibilities:
  - Convert narration text to WAV bytes via Kokoro (voice af_heart, lang en-us).
  - Cache clips on disk keyed by SHA-256(text + voice).  A repeat request
    returns cached bytes without invoking Kokoro again.
  - Paths (model, voices bin, cache dir) are configurable via constructor
    parameters; the module-level singleton uses env-variable defaults
    (KOKORO_MODEL_PATH, KOKORO_VOICES_PATH, AUDIO_CACHE_DIR).

Model default locations (git-ignored, relative to the repo root):
  /Users/omerpinto/code/home/immersive_ai_reader_companion/with_grill/kokoro-v1.0.onnx
  /Users/omerpinto/code/home/immersive_ai_reader_companion/with_grill/voices-v1.0.bin
"""

from __future__ import annotations

import hashlib
import io
import os
import re
import threading
from pathlib import Path

import numpy as np
import soundfile as sf

# ---------------------------------------------------------------------------
# Defaults — can be overridden via env vars or constructor args
# ---------------------------------------------------------------------------

_REPO_ROOT = Path(__file__).resolve().parents[2]  # …/with_grill/backend/app -> with_grill

DEFAULT_MODEL_PATH = str(
    Path(os.environ.get(
        "KOKORO_MODEL_PATH",
        str(_REPO_ROOT / "kokoro-v1.0.onnx"),
    ))
)
DEFAULT_VOICES_PATH = str(
    Path(os.environ.get(
        "KOKORO_VOICES_PATH",
        str(_REPO_ROOT / "voices-v1.0.bin"),
    ))
)
DEFAULT_CACHE_DIR = str(
    Path(os.environ.get(
        "AUDIO_CACHE_DIR",
        str(Path.home() / ".immersive_reader" / "audio_cache"),
    ))
)

DEFAULT_VOICE = "af_heart"
DEFAULT_LANG = "en-us"

# ---------------------------------------------------------------------------
# Chunking constants
# ---------------------------------------------------------------------------

# Token-aware phoneme ceiling per chunk.
# Kokoro's hard limit is 510 phoneme tokens.  We pack chunks greedily up to
# _PHONEME_CEILING (480), leaving a 30-token margin for the ±1 per-boundary
# discrepancy introduced by phoneme string concatenation.  This allows chunks
# of ~350-450 chars of prose — ~3x larger than the old 150-char cap — cutting
# chunk count substantially and reducing synthesis time.
_PHONEME_CEILING = 480  # safe headroom below Kokoro's 510 hard limit

# Legacy character-cap export.  Tests that import _CHUNK_CHAR_CAP and assert
# len(chunk) <= _CHUNK_CHAR_CAP still pass: the token-aware algorithm also
# enforces a 400-char character ceiling as a secondary safety net.
_CHUNK_CHAR_CAP = 400

# Streaming chunk sizing (issue 08).  For STREAMING playback we deliberately use
# SMALLER chunks than the whole-page _PHONEME_CEILING so the first audio starts
# fast.  Synthesis runs at ~1.6-2.6x real time (it varies), so the constraints
# pull in opposite directions:
#   - The FIRST chunk must be small so it synthesizes in < 3 s on a dense page
#     (the #1 user complaint is start latency).
#   - But a tiny first chunk can finish PLAYING before the (larger) second chunk
#     finishes synthesizing → a gap at the first transition.
# We resolve this with a gentle RAMP: the first couple of chunks are small and
# grow, so chunk 0 starts fast while later chunks stay synth-ahead of playback.
# _LEAD_PHONEME_CEILINGS[i] caps chunk i; chunks past the list use
# _STREAM_PHONEME_CEILING.  (~24 ms of audio per phoneme: 180 ph ≈ 4.3 s.)
# These apply only to _chunks_for() (streaming + whole-page assembly); the
# _split_into_chunks default stays at _PHONEME_CEILING for direct callers/tests.
_LEAD_PHONEME_CEILINGS: tuple[int, ...] = (160, 210, 260)
_STREAM_PHONEME_CEILING = 280

# ---------------------------------------------------------------------------
# Concurrency control (issue 09 — re-applied WITHOUT the espeak race)
# ---------------------------------------------------------------------------
#
# Two distinct locks, two distinct jobs:
#
#   _ESPEAK_LOCK — the text→phoneme step (phonemizer/espeak) is NOT thread-safe.
#     Two threads inside espeak at the same time corrupt each other's state and
#     produce gibberish that sounds like a foreign language (the exact bug that
#     got the previous attempt reverted).  EVERY call into the tokenizer's
#     phonemize() — request phonemization, chunk-sizing phoneme counts, AND the
#     startup warm-up — goes through this lock, so espeak is structurally
#     single-threaded no matter who calls it.
#
#   _SYNTH_LOCK — serializes the onnxruntime inference so at most ONE synthesis
#     job runs at a time.  Concurrent on-demand + prefetch requests would
#     otherwise each spin up _TTS_THREADS cores and thrash the machine.
#
# Inference (kokoro.create with is_phonemes=True) does NOT touch espeak, so it
# is safe to run under _SYNTH_LOCK without holding _ESPEAK_LOCK.
_ESPEAK_LOCK = threading.Lock()
_SYNTH_LOCK = threading.Lock()

# onnxruntime intra-op thread cap for a single synthesis.  onnxruntime already
# parallelizes one inference across these N threads; using ALL cores while the
# ASGI server, cover rendering and DB also need CPU causes oversubscription and
# UI hangs.  Default leaves 4 cores free.  Override via the TTS_THREADS env var.
_TTS_THREADS: int = max(1, int(os.environ.get("TTS_THREADS", str(max(2, (os.cpu_count() or 4) - 4)))))

# Silence inserted between synthesized chunks (150 ms at 24 kHz = 3600 samples).
_SILENCE_SAMPLES = 3600  # 0.15 s × 24 000 Hz

# Sentinel string emitted by extraction.py after each heading block (Issue #10).
# tts.py treats a chunk equal to this string as "insert heading-pause silence"
# rather than synthesizing speech.  The sentinel must never appear in real text.
_HEADING_PAUSE_SENTINEL = "__HEADING_PAUSE__"

# Longer silence emitted after each heading — clearly audible (0.6 s at 24 kHz).
# This is 4× the normal inter-chunk silence so the boundary is unmistakable.
# Both synthesize() (record path) and synthesize_chunk() (streaming path) use
# the same constant, ensuring live narration and recording are identical (Issue #10).
_HEADING_SILENCE_SAMPLES = 14400  # 0.6 s × 24 000 Hz

# Sentence-boundary split pattern: split after . ! ? or a newline.
_SENTENCE_SPLIT_RE = re.compile(r"(?<=[.!?\n])\s*")

# Dot-leader pattern: two or more ". " sequences (TOC page-number leaders).
# These are visual artifacts from the PDF TOC and should be stripped before TTS.
# Examples:  ". . . . . . . 47"  →  "47"   or just removed if no trailing number.
_DOT_LEADER_RE = re.compile(r"(?:\.\s){2,}\.?")


# ---------------------------------------------------------------------------
# Lazy-loaded tokenizer singleton (for phoneme counting during chunking)
# ---------------------------------------------------------------------------

_tokenizer: "object | None" = None  # kokoro_onnx.Tokenizer, loaded once per process
_tokenizer_ready: bool = False


def _get_tokenizer():
    """Return a shared Tokenizer instance (loaded once per process).

    Returns None if initialization fails (falls back to char-based estimates).
    Initialization (including the warm-up phonemize) runs under _ESPEAK_LOCK so
    a concurrent request cannot enter espeak while the backend is still being
    set up.  Callers acquire _ESPEAK_LOCK separately for their own phonemize
    call AFTER this returns — no nested acquisition (plain Lock is safe).
    """
    global _tokenizer, _tokenizer_ready
    if _tokenizer_ready:
        return _tokenizer  # may be None if init failed
    with _ESPEAK_LOCK:
        if _tokenizer_ready:
            return _tokenizer
        try:
            from kokoro_onnx import Tokenizer  # type: ignore[import]
            tok = _tokenizer = Tokenizer()
            # Warm up espeak backend (first phonemize call has ~800 ms overhead).
            tok.phonemize("warmup", DEFAULT_LANG)
        except Exception:
            _tokenizer = None  # fall back to char-based estimation
        _tokenizer_ready = True
    return _tokenizer


def _phoneme_len(text: str, lang: str = DEFAULT_LANG) -> int:
    """Return the phoneme-token count for *text*, or a char-based upper estimate.

    The espeak call is serialized by _ESPEAK_LOCK (espeak is not thread-safe).
    Phoneme lengths are nearly additive (join-boundary error <= 1 per sentence),
    so callers can accumulate them without re-phonemizing the whole candidate.

    Falls back to 1.3 × len(text) when the tokenizer is unavailable.
    """
    tok = _get_tokenizer()
    if tok is not None:
        with _ESPEAK_LOCK:
            try:
                return len(tok.phonemize(text, lang))
            except Exception:
                pass
    return int(len(text) * 1.3)


def _phonemize(text: str, lang: str = DEFAULT_LANG) -> str:
    """Return the phoneme string for *text*.

    The espeak call is serialized by _ESPEAK_LOCK (espeak is not thread-safe);
    this is what keeps narration intelligible when a warm-up or another request
    overlaps.  Returns the original text as a fallback if the tokenizer is
    unavailable (Kokoro will re-phonemize it internally).
    """
    tok = _get_tokenizer()
    if tok is not None:
        with _ESPEAK_LOCK:
            try:
                return tok.phonemize(text, lang)
            except Exception:
                pass
    return text  # fallback: pass raw text, Kokoro will phonemize internally


# ---------------------------------------------------------------------------
# Pre-processing helper
# ---------------------------------------------------------------------------


def _preprocess_for_tts(text: str) -> str:
    """Strip visual artifacts that expand to pathologically many phonemes.

    Specifically removes PDF TOC dot-leaders (".. . . . . .") which Kokoro
    phonemizes as a long stream of stop consonants, blowing through the 509-
    phoneme limit even for short chunks.  The resulting space is collapsed so
    surrounding words still read naturally.

    Examples
    --------
    >>> _preprocess_for_tts("Chapter 1. . . . . . . 3")
    'Chapter 1. 3'
    >>> _preprocess_for_tts("No leaders here.")
    'No leaders here.'
    """
    # Replace each dot-leader run with a single space so surrounding words
    # don't concatenate.
    cleaned = _DOT_LEADER_RE.sub(" ", text)
    # Collapse runs of whitespace (but preserve single newlines between blocks).
    cleaned = re.sub(r"[ \t]{2,}", " ", cleaned)
    # Strip leading/trailing whitespace
    cleaned = cleaned.strip()
    return cleaned


# ---------------------------------------------------------------------------
# Token-aware chunking helper
# ---------------------------------------------------------------------------


def _split_into_chunks(
    text: str,
    cap: int = _CHUNK_CHAR_CAP,
    phoneme_ceiling: int = _PHONEME_CEILING,
    lang: str = DEFAULT_LANG,
    lead_phoneme_ceilings: tuple[int, ...] = (),
) -> list[str]:
    """Split *text* into chunks safe for Kokoro's phoneme token limit.

    If *lead_phoneme_ceilings* is given, the first len(...) chunks are packed
    only up to those (smaller) phoneme budgets — chunk *i* uses
    ``lead_phoneme_ceilings[i]`` — so streaming playback can start fast and ramp
    up; every later chunk uses the full *phoneme_ceiling*.  Default (empty)
    packs every chunk to *phoneme_ceiling* — unchanged for direct callers/tests.

    Strategy (in priority order):
    1. Split on sentence boundaries (.  !  ?  newline) and greedily pack
       sentences into a chunk until the *accumulated* phoneme count would
       reach *phoneme_ceiling*.  Each sentence is phonemized exactly once;
       phoneme lengths are accumulated incrementally (additive to ±1/boundary).
    2. If a single sentence already exceeds *phoneme_ceiling*, flush the
       current accumulator and word-split that sentence with the same
       greedy-pack approach.
    3. If a single word exceeds *phoneme_ceiling* (pathological: a URL or
       garbage text), hard-split it into *cap*-character slices.

    The function guarantees:
    - Every returned chunk has phoneme_len <= phoneme_ceiling.
    - Every returned chunk has len(chunk) <= cap (char safety net).
    - No empty chunks are returned.
    - Joining all chunks with spaces reconstructs the original word sequence
      (modulo normalisation of whitespace between sentences).

    Must be called from the main thread only (phonemization uses espeak,
    which is not thread-safe).
    """
    if not text.strip():
        return []

    # Step 1: split on sentence terminators
    sentence_parts = _SENTENCE_SPLIT_RE.split(text)

    chunks: list[str] = []
    current: str = ""
    current_ph: int = 0  # accumulated phoneme count for current chunk

    def _flush() -> None:
        nonlocal current, current_ph
        if current:
            chunks.append(current)
        current = ""
        current_ph = 0

    def _try_pack(piece: str, piece_ph: int) -> bool:
        """Attempt to merge *piece* into *current*.  Return True on success."""
        nonlocal current, current_ph
        # The chunk currently being built has index len(chunks) (number flushed
        # so far).  Early chunks use the smaller ramped ceilings when provided,
        # so audio starts sooner and grows without gapping.
        i = len(chunks)
        ceil = lead_phoneme_ceilings[i] if i < len(lead_phoneme_ceilings) else phoneme_ceiling
        # +1 accounts for the boundary phoneme at the join point.
        projected_ph = current_ph + piece_ph + (1 if current else 0)
        projected_chars = len(current) + len(piece) + (1 if current else 0)
        if projected_ph < ceil and projected_chars <= cap:
            current = (current + " " + piece).strip() if current else piece
            current_ph = projected_ph
            return True
        return False

    for part in sentence_parts:
        part = part.strip()
        if not part:
            continue

        part_ph = _phoneme_len(part, lang)

        if part_ph < phoneme_ceiling and len(part) <= cap:
            # Part fits within limits — try to append to current accumulator.
            if not _try_pack(part, part_ph):
                _flush()
                current = part
                current_ph = part_ph
        else:
            # Part itself exceeds a limit — flush, then word-split.
            _flush()

            # Step 2: word-level greedy packing
            words = part.split()
            for word in words:
                word_ph = _phoneme_len(word, lang)
                if word_ph < phoneme_ceiling and len(word) <= cap:
                    if not _try_pack(word, word_ph):
                        _flush()
                        current = word
                        current_ph = word_ph
                else:
                    # Step 3: hard char-split for a pathologically long token
                    _flush()
                    for i in range(0, len(word), cap):
                        chunks.append(word[i: i + cap])

    _flush()
    return chunks


# ---------------------------------------------------------------------------
# TTSService class
# ---------------------------------------------------------------------------


class TTSService:
    """Kokoro TTS with a disk cache.

    Parameters
    ----------
    model_path:
        Path to the kokoro-v1.0.onnx model file.
    voices_path:
        Path to the voices-v1.0.bin file.
    cache_dir:
        Directory where WAV clips are cached.
    voice:
        Kokoro voice name (default: ``af_heart``).
    lang:
        Language code (default: ``en-us``).
    """

    def __init__(
        self,
        model_path: str = DEFAULT_MODEL_PATH,
        voices_path: str = DEFAULT_VOICES_PATH,
        cache_dir: str = DEFAULT_CACHE_DIR,
        voice: str = DEFAULT_VOICE,
        lang: str = DEFAULT_LANG,
    ) -> None:
        self._model_path = model_path
        self._voices_path = voices_path
        self._cache_dir = Path(cache_dir)
        self._cache_dir.mkdir(parents=True, exist_ok=True)
        self._voice = voice
        self._lang = lang
        self._kokoro: "Kokoro | None" = None  # lazy-loaded
        # In-memory cache of the deterministic chunk split for a page's cleaned
        # text, keyed by sha256(cleaned text).  Avoids re-running the espeak
        # phoneme-counting pass on every per-chunk streaming request.
        self._chunk_list_cache: dict[str, list[str]] = {}

    # ------------------------------------------------------------------
    # Internal helpers
    # ------------------------------------------------------------------

    def _get_kokoro(self):
        """Lazy-load the Kokoro model (first call only).

        After construction the onnxruntime InferenceSession is rebuilt with a
        bounded intra-op thread count (_TTS_THREADS) so a single synthesis can
        never peg all CPU cores and starve the ASGI server / cover rendering /
        DB.  This rebuild only changes scheduling, not the math — it does NOT
        alter the audio (verified by listening).  (issue 09)
        """
        if self._kokoro is None:
            import onnxruntime as ort  # type: ignore[import]
            from kokoro_onnx import Kokoro  # type: ignore[import]

            kokoro = Kokoro(self._model_path, self._voices_path)

            opts = ort.SessionOptions()
            opts.intra_op_num_threads = _TTS_THREADS  # parallelism within one op
            opts.inter_op_num_threads = 1             # sequential op scheduling
            kokoro.sess = ort.InferenceSession(
                kokoro.config.model_path,
                sess_options=opts,
                providers=["CPUExecutionProvider"],
            )
            self._kokoro = kokoro
        return self._kokoro

    def _cache_key(self, text: str) -> str:
        """Compute a stable cache key for (text, voice, lang)."""
        h = hashlib.sha256(
            f"{text}||{self._voice}||{self._lang}".encode("utf-8")
        ).hexdigest()
        return h

    def _cache_path(self, key: str) -> Path:
        return self._cache_dir / f"{key}.wav"

    def _synth_chunk(
        self,
        phonemes: str,
        voice_array: np.ndarray,
        is_phonemes: bool = True,
    ) -> np.ndarray:
        """Synthesize one chunk and return the sample array.

        Parameters
        ----------
        phonemes:
            Pre-phonemized string (when is_phonemes=True) or raw text
            (when is_phonemes=False, for the monkeypatch test path).
        voice_array:
            Pre-resolved numpy ndarray — MUST be an ndarray, not a voice name
            string, to avoid concurrent access to the lazy NpzFile.
        is_phonemes:
            If True (default), skip Kokoro's internal phonemize() call so this
            method never touches espeak — it only runs the onnxruntime
            inference, which is the part serialized by _SYNTH_LOCK.
        """
        kokoro = self._get_kokoro()
        samples, _sr = kokoro.create(
            phonemes,
            voice=voice_array,
            speed=1.0,
            lang=self._lang,
            is_phonemes=is_phonemes,
        )
        return samples

    # ------------------------------------------------------------------
    # Chunking + per-chunk synthesis (shared by streaming and whole-page)
    # ------------------------------------------------------------------

    def _chunks_for(self, text: str) -> list[str]:
        """Return the deterministic chunk split for *text* (memoized).

        The page text is cleaned (TOC dot-leaders stripped) then split into
        token-aware chunks.  The split is deterministic, so the streaming
        endpoints can ask for "chunk K of this page" repeatedly and always get
        the same chunk text — and therefore the same per-chunk cache entry.

        The espeak phoneme-counting inside _split_into_chunks is serialized by
        _ESPEAK_LOCK; memoizing avoids re-running it on every chunk request.

        Heading-pause sentinels (``__HEADING_PAUSE__``) emitted by extraction.py
        are preserved verbatim as their own chunk entries so that both
        ``synthesize()`` (record) and ``synthesize_chunk()`` (streaming) can
        emit the longer audible silence gap at heading boundaries — keeping the
        two paths identical (Issue #10).
        """
        ckey = hashlib.sha256(text.encode("utf-8")).hexdigest()
        chunks = self._chunk_list_cache.get(ckey)
        if chunks is None:
            # Split on heading-pause sentinels first, preserving them as
            # explicit entries.  Each non-sentinel segment is then cleaned and
            # split into phoneme-aware sub-chunks independently.
            segments = text.split(_HEADING_PAUSE_SENTINEL)
            chunks = []
            for seg_idx, segment in enumerate(segments):
                cleaned = _preprocess_for_tts(segment)
                if cleaned.strip():
                    sub = _split_into_chunks(
                        cleaned,
                        phoneme_ceiling=_STREAM_PHONEME_CEILING,
                        lead_phoneme_ceilings=_LEAD_PHONEME_CEILINGS,
                    )
                    chunks.extend(sub)
                # Re-insert the sentinel between segments (not after the last).
                if seg_idx < len(segments) - 1:
                    chunks.append(_HEADING_PAUSE_SENTINEL)
            if not chunks:
                cleaned = _preprocess_for_tts(text)
                chunks = ["Page." if not cleaned.strip() else cleaned]
            self._chunk_list_cache[ckey] = chunks
        return chunks

    def _synth_one_chunk_wav(self, chunk_text: str) -> bytes:
        """Synthesize a single chunk to WAV bytes, cached on disk by chunk text.

        This is the atomic unit of work for both the streaming per-chunk
        endpoint and the whole-page endpoint, so they share the cache: once a
        page has been streamed chunk-by-chunk, re-requesting the whole page (or
        the same chunk) is free.

        When ``chunk_text`` is the heading-pause sentinel (``__HEADING_PAUSE__``),
        returns a WAV of ``_HEADING_SILENCE_SAMPLES`` zeros — the audible gap
        after a heading.  This makes streaming and recording identical (Issue #10).

        Phonemization (espeak) is serialized by _ESPEAK_LOCK; the inference is
        serialized by _SYNTH_LOCK so only one synthesis runs at a time.
        """
        # Heading-pause sentinel: return a fixed-length silent WAV (not cached
        # to disk — it is trivially cheap to regenerate and has no voice/lang
        # dependency).
        if chunk_text == _HEADING_PAUSE_SENTINEL:
            buf = io.BytesIO()
            silence = np.zeros(_HEADING_SILENCE_SAMPLES, dtype=np.float32)
            sf.write(buf, silence, 24000, format="WAV")
            return buf.getvalue()

        key = self._cache_key(chunk_text)
        path = self._cache_path(key)
        if path.exists():
            return path.read_bytes()

        # Phonemize OUTSIDE _SYNTH_LOCK but INSIDE _ESPEAK_LOCK (done by
        # _phonemize itself).  is_phonemes=True then keeps espeak out of the
        # inference path entirely.
        phonemes = _phonemize(chunk_text, self._lang)

        with _SYNTH_LOCK:
            # Another request may have synthesized this exact chunk while we
            # were queued on the lock.
            if path.exists():
                return path.read_bytes()
            kokoro = self._get_kokoro()
            voice_array: np.ndarray = kokoro.get_voice_style(self._voice)
            samples = self._synth_chunk(phonemes, voice_array)

        buf = io.BytesIO()
        sf.write(buf, samples, 24000, format="WAV")  # Kokoro's fixed 24 kHz
        wav_bytes = buf.getvalue()
        path.write_bytes(wav_bytes)
        return wav_bytes

    # ------------------------------------------------------------------
    # Public API
    # ------------------------------------------------------------------

    def warm(self) -> None:
        """Load the model + initialize espeak by synthesizing a tiny phrase.

        Safe to call from a background thread at startup: the espeak warm-up
        goes through _ESPEAK_LOCK (so it can never race a real request's
        phonemization — the exact failure that produced gibberish before) and
        the inference goes through _SYNTH_LOCK.  Idempotent.
        """
        self.synthesize("Ready.")

    def plan(self, text: str) -> int:
        """Return how many chunks *text* splits into (for streaming clients)."""
        return len(self._chunks_for(text))

    def synthesize_chunk(self, text: str, index: int) -> bytes:
        """Return WAV bytes for chunk *index* of *text*'s page.

        Raises ``ValueError`` for empty text and ``IndexError`` for an
        out-of-range chunk index.
        """
        if not text.strip():
            raise ValueError("synthesize_chunk() called with empty text")
        chunks = self._chunks_for(text)
        if index < 0 or index >= len(chunks):
            raise IndexError(f"chunk index {index} out of range (0–{len(chunks) - 1})")
        return self._synth_one_chunk_wav(chunks[index])

    def synthesize(self, text: str) -> bytes:
        """Convert a whole page of *text* to WAV bytes (cached).

        Used for instant replay of a fully-generated page and for tests.  The
        page is split into deterministic chunks and synthesized SEQUENTIALLY
        (one synthesis at a time via _SYNTH_LOCK — no nested thread pool, which
        only oversubscribed the CPU).  Chunk results are reused from / written
        to the same per-chunk cache as the streaming endpoint, then concatenated
        in order with a little inter-chunk silence.

        Empty / whitespace-only text raises ``ValueError``.
        Returns raw WAV bytes (RIFF header + PCM data).
        """
        if not text.strip():
            raise ValueError("synthesize() called with empty or whitespace-only text")

        key = self._cache_key(text)
        cached = self._cache_path(key)
        if cached.exists():
            return cached.read_bytes()

        chunks = self._chunks_for(text)
        silence = np.zeros(_SILENCE_SAMPLES, dtype=np.float32)

        sample_arrays: list[np.ndarray] = []
        for i, chunk_text in enumerate(chunks):
            wav = self._synth_one_chunk_wav(chunk_text)
            samples, _sr = sf.read(io.BytesIO(wav), dtype="float32")
            sample_arrays.append(samples)
            # Sentinel chunks already contain the full heading-pause silence;
            # skip the normal inter-chunk gap so we don't double-pad.
            is_sentinel = chunk_text == _HEADING_PAUSE_SENTINEL
            if i < len(chunks) - 1 and not is_sentinel:
                sample_arrays.append(silence)

        combined = (
            np.concatenate(sample_arrays)
            if sample_arrays
            else np.zeros(1, dtype=np.float32)
        )

        buf = io.BytesIO()
        sf.write(buf, combined, 24000, format="WAV")
        wav_bytes = buf.getvalue()
        cached.write_bytes(wav_bytes)
        return wav_bytes
