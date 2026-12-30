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

from .paths import data_home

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
        str(data_home() / "audio_cache"),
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

# Longer silence emitted after each heading — clearly audible ~1.1 s at 24 kHz.
# 1.1 s gives a real paragraph-break feel; 0.6 s was too subtle (Issue #15).
# Both synthesize() (record path) and synthesize_chunk() (streaming path) use
# the same constant, ensuring live narration and recording are identical (Issue #10/#15).
_HEADING_SILENCE_SAMPLES = 26400  # 1.1 s × 24 000 Hz

# Sentinel string emitted by extraction.py BEFORE and AFTER each figure/table
# caption block (Issue #15).  tts.py inserts a ~1.0 s silence for each so the
# caption stands clearly apart from the surrounding body text.
_CAPTION_PAUSE_SENTINEL = "__CAPTION_PAUSE__"
_CAPTION_SILENCE_SAMPLES = 24000  # 1.0 s × 24 000 Hz

# Sentinel emitted AFTER each "Code part I won't read." marker (Issue #55).
# Gives the listener an audible gap before narration resumes so the transition
# out of a skipped code block is clearly perceptible.
# 36000 samples = 1.5 s × 24 000 Hz (≥1.5 s as required).
_CODE_SKIP_PAUSE_SENTINEL = "__CODE_SKIP_PAUSE__"
_CODE_SKIP_SILENCE_SAMPLES = 36000  # 1.5 s × 24 000 Hz

# Per-segment voice selection (Issue #15).
# Chunks that should be spoken in an alternate voice are tagged by extraction.py
# with a leading "__VOICE:<voice_id>||" prefix.  tts.py strips the tag before
# synthesis and routes to the indicated voice.  The tag is part of the chunk
# text stored in _chunk_list_cache, so the choice is deterministic and identical
# across streaming (synthesize_chunk) and recording (synthesize).
#
# Voice assignments:
#   body text  → DEFAULT_VOICE (af_heart) — warm, natural
#   headings   → HEADING_VOICE (af_bella) — clear, authoritative
#   captions   → CAPTION_VOICE (af_sky)   — lighter, distinct
# Matches  __VOICE:<voice_id>||<text>
# voice_id uses only letters/digits/underscore (no pipe); || is the separator.
_VOICE_TAG_RE = re.compile(r"^__VOICE:([A-Za-z0-9_]+)\|\|(.+)$", re.DOTALL)

# Tokenizer for _chunks_for: splits input text into labelled tokens so that
# voice-tag boundaries are ALWAYS honoured regardless of how many tagged
# segments appear between two pause sentinels (Issue #20).
# The pattern captures three alternations in this priority order:
#   group 1 — a pause sentinel (__HEADING_PAUSE__, __CAPTION_PAUSE__, or
#              __CODE_SKIP_PAUSE__)
#   group 2+3 — a voice-tagged segment: __VOICE:<id>|| followed by text up to
#               the next special marker (sentinel or next __VOICE: tag)
#   group 4 — plain prose (everything else up to the next special marker)
# We use re.DOTALL so newlines are treated as ordinary chars within prose.
_NARR_TOKEN_RE = re.compile(
    r"(__HEADING_PAUSE__|__CAPTION_PAUSE__|__CODE_SKIP_PAUSE__)"   # group 1: silence sentinel
    r"|__VOICE:([A-Za-z0-9_]+)\|\|((?:(?!__HEADING_PAUSE__|__CAPTION_PAUSE__|__CODE_SKIP_PAUSE__|__VOICE:).)+)"  # groups 2,3: tagged
    r"|((?:(?!__HEADING_PAUSE__|__CAPTION_PAUSE__|__CODE_SKIP_PAUSE__|__VOICE:).)+)",                             # group 4: plain prose
    re.DOTALL,
)

HEADING_VOICE = "af_bella"
CAPTION_VOICE = "af_sky"
# Pseudo-voice ID for code blocks (Issue #18).  When _synth_one_chunk_wav
# encounters __VOICE:code||<text> it uses the service default voice at a
# reduced speed so code is read slowly and intelligibly.
CODE_PSEUDO_VOICE = "code"
CODE_SPEED = 1.0  # code reads at normal speed (same as prose)

_SENTINEL_SILENCE_SAMPLES = {
    _HEADING_PAUSE_SENTINEL: _HEADING_SILENCE_SAMPLES,
    _CAPTION_PAUSE_SENTINEL: _CAPTION_SILENCE_SAMPLES,
    _CODE_SKIP_PAUSE_SENTINEL: _CODE_SKIP_SILENCE_SAMPLES,
}


def silence_wav(samples: int) -> bytes:
    """A WAV of *samples* zeros at 24 kHz."""
    buf = io.BytesIO()
    sf.write(buf, np.zeros(samples, dtype=np.float32), 24000, format="WAV")
    return buf.getvalue()


def sentinel_wav(chunk_text: str) -> bytes | None:
    """The pause WAV for a silence-sentinel chunk, or None for a speech chunk.

    Shared by every voice so pauses are identical whichever voice reads.
    """
    samples = _SENTINEL_SILENCE_SAMPLES.get(chunk_text)
    return None if samples is None else silence_wav(samples)


def speech_text(chunk_text: str) -> str:
    """The words of a speech chunk, without its ``__VOICE:<id>||`` tag."""
    m = _VOICE_TAG_RE.match(chunk_text)
    return m.group(2) if m else chunk_text


# Sentence-boundary split pattern: split after . ! ? when white space follows,
# or at a newline. A mark with no space after it is not a sentence end: "1.3",
# "GPT-4.5" and "5.2" stay whole (they were read "one. three", "five... two").
_SENTENCE_SPLIT_RE = re.compile(r"(?<=[.!?])\s+|(?<=\n)\s*")

# Where a sentence too long for one chunk may be cut: after a comma, semicolon,
# colon or dash. The voice keeps a "more is coming" tone there, while a cut at
# an arbitrary word sounded like a full stop in the middle of the sentence.
_CLAUSE_SPLIT_RE = re.compile(r"(?<=[,;:—–])\s+")

# A short block with no end mark that is followed by another block: a heading
# the extractor did not recognise ("1.3 Walkthrough of an RLHF Recipe"). It gets
# a full stop so the voice ends it instead of running into the next paragraph.
_BLOCK_BREAK_RE = re.compile(r"\n\s*\n")
_HEADING_LIKE_MAX_CHARS = 90


def _close_heading_like_blocks(text: str) -> str:
    blocks = _BLOCK_BREAK_RE.split(text)
    for i, block in enumerate(blocks[:-1]):  # never the last: it may run on to the next page
        b = block.rstrip()
        if b and len(b) <= _HEADING_LIKE_MAX_CHARS and b[-1].isalnum() and (b[0].isupper() or b[0].isdigit()):
            blocks[i] = b + "."
    return "\n\n".join(blocks)

# Dot-leader pattern: two or more ". " sequences (TOC page-number leaders).
# These are visual artifacts from the PDF TOC and should be stripped before TTS.
# Examples:  ". . . . . . . 47"  →  "47"   or just removed if no trailing number.
_DOT_LEADER_RE = re.compile(r"(?:\.\s){2,}\.?")

# ---------------------------------------------------------------------------
# Issue #19 — narration text normalization regexes
# ---------------------------------------------------------------------------
#
# These correct common TTS mis-reads BEFORE chunking / phonemization.
# Applied in _normalize_for_tts(), called from _preprocess_for_tts().

# (1) Numbers with thousands-separator commas: "800,000" → "800000".
# Matches a digit, an optional comma-separated triplet sequence, so
# "800,000" → "800000", "1,234,567" → "1234567", but "yes, 42" is untouched
# (no comma immediately followed by exactly three digits preceded by a digit).
_NUMBER_COMMA_RE = re.compile(r"(\d),(\d{3})")

# (2) Dotted identifiers: "transformers.pipeline" → "transformers dot pipeline".
# Matches lowercase-or-digit word, literal dot, lowercase-or-digit word, but
# only when the dot is NOT preceded/followed by a space (so "Dr. Smith" and
# sentence-terminal ". " are untouched).  We require at least one lowercase
# letter on each side to avoid matching version numbers like "3.14" (those read
# fine as decimal fractions) while still catching "module.function" patterns.
# The substitution inserts " dot " so the two parts remain one phrase and the
# dot is spoken rather than triggering a sentence pause.
_DOTTED_IDENT_RE = re.compile(
    r"(?<=[a-z\d])\.(?=[a-z])"   # lowercase/digit THEN dot THEN lowercase (no spaces)
)

# (3) Parenthetical plural: "GPU(s)" → "GPUs", "token(s)" → "tokens".
# Matches a word boundary-adjacent "(s)" or "(S)" suffix and drops the parens.
_PAREN_PLURAL_RE = re.compile(r"\(([sS])\)")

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


def _normalize_for_tts(text: str) -> str:
    """Normalize text so kokoro reads it naturally (Issue #19).

    Applied BEFORE chunking and phonemization so every code path (streaming
    and recording) benefits from the same corrections.

    Transformations (in order):
    1. Thousands-separator commas in numbers: ``800,000`` → ``800000``.
       Kokoro reads ``800,000`` as "eight hundred, comma, zero zero zero";
       stripping the comma gives "eight hundred thousand".
    2. Dotted identifiers: ``transformers.pipeline`` → ``transformers dot pipeline``.
       A bare dot between two lowercase words is treated as a sentence boundary
       by the sentence splitter, inserting a long pause.  Replacing it with
       " dot " keeps it as one phrase and names the dot explicitly.
    3. Parenthetical plural: ``GPU(s)`` → ``GPUs``.
       Kokoro reads the parens literally as "GEE PEE YOU … S"; stripping them
       gives the natural plural form.

    This function intentionally does NOT handle version numbers like "3.14"
    (a digit.digit pattern is left alone — kokoro reads them as decimals).

    Examples
    --------
    >>> _normalize_for_tts("800,000 parameters")
    '800000 parameters'
    >>> _normalize_for_tts("transformers.pipeline('text')")
    'transformers dot pipeline(\\'text\\')'
    >>> _normalize_for_tts("GPU(s) are fast")
    'GPUs are fast'
    """
    # (1) Thousands-separator commas.  Apply repeatedly for multi-group numbers
    #     like "1,234,567" (each pass removes one comma).
    prev = None
    while prev != text:
        prev = text
        text = _NUMBER_COMMA_RE.sub(r"\1\2", text)

    # (2) Dotted identifiers — replace the dot with " dot ".
    text = _DOTTED_IDENT_RE.sub(" dot ", text)

    # (3) Parenthetical plural suffix — drop the parens, keep the letter.
    text = _PAREN_PLURAL_RE.sub(r"\1", text)

    return text


def _preprocess_for_tts(text: str) -> str:
    """Strip visual artifacts and normalize text for natural TTS reading.

    Applies two passes:
    1. ``_normalize_for_tts`` — corrects mis-read patterns (Issue #19):
       thousands-separator commas, dotted identifiers, parenthetical plurals.
    2. Dot-leader removal — strips PDF TOC artifacts (".. . . . . .") that
       expand to pathologically many phonemes.

    Code block text is pre-processed by ``_expand_code_symbols`` in
    ``extraction.py`` before it is voice-tagged; this function does not need
    to know it is handling code.

    Examples
    --------
    >>> _preprocess_for_tts("Chapter 1. . . . . . . 3")
    'Chapter 1. 3'
    >>> _preprocess_for_tts("800,000 tokens")
    '800000 tokens'
    >>> _preprocess_for_tts("transformers.pipeline")
    'transformers dot pipeline'
    >>> _preprocess_for_tts("GPU(s)")
    'GPUs'
    """
    # Normalizations first (before dot-leader removal so the leader regex
    # doesn't accidentally match dotted identifiers).
    cleaned = _normalize_for_tts(text)
    # Replace each dot-leader run with a single space so surrounding words
    # don't concatenate.
    cleaned = _DOT_LEADER_RE.sub(" ", cleaned)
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
    sentence_ceiling: int | None = None,
) -> list[str]:
    """Split *text* into chunks safe for Kokoro's phoneme token limit.

    If *lead_phoneme_ceilings* is given, the first len(...) chunks are packed
    only up to those (smaller) phoneme budgets — chunk *i* uses
    ``lead_phoneme_ceilings[i]`` — so streaming playback can start fast and ramp
    up; every later chunk uses the full *phoneme_ceiling*.  Default (empty)
    packs every chunk to *phoneme_ceiling* — unchanged for direct callers/tests.

    *sentence_ceiling* (default: *phoneme_ceiling*) is how long ONE sentence may
    be and still stay whole, as a chunk of its own. Streaming packs several
    sentences only up to a small *phoneme_ceiling* (fast start), but lets a
    single long sentence use the model's full room, so it is not cut in two.
    A sentence longer even than that is cut at a comma / semicolon / colon /
    dash where one exists, and only as a last resort at an arbitrary word.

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
        elif part_ph < (sentence_ceiling or phoneme_ceiling) and len(part) <= cap:
            # One long sentence: too big to share a chunk, small enough for the
            # model. It stays whole, as a chunk of its own.
            _flush()
            chunks.append(part)
        else:
            # Part itself exceeds a limit — flush, then split it: at clause
            # marks first (the voice sounds unfinished there, as it should),
            # and inside a clause that is still too long, at words.
            _flush()

            for clause in _CLAUSE_SPLIT_RE.split(part):
                clause = clause.strip()
                if not clause:
                    continue
                clause_ph = _phoneme_len(clause, lang)
                if clause_ph < phoneme_ceiling and len(clause) <= cap:
                    if not _try_pack(clause, clause_ph):
                        _flush()
                        current = clause
                        current_ph = clause_ph
                    continue

                # Step 2: word-level greedy packing
                for word in clause.split():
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
            # The next sentence starts its own chunk: the cut sentence's last
            # piece is not padded with the start of another.
            _flush()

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

    def _cache_path(self, key: str, cache_dir: Path | None = None) -> Path:
        return (cache_dir or self._cache_dir) / f"{key}.wav"

    @staticmethod
    def _store(path: Path, data: bytes) -> None:
        """Write a cache file.  A folder that is gone (its book was deleted
        while this audio was being made) is not brought back."""
        try:
            path.write_bytes(data)
        except FileNotFoundError:
            pass

    def _synth_chunk(
        self,
        phonemes: str,
        voice_array: np.ndarray,
        is_phonemes: bool = True,
        speed: float = 1.0,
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
        speed:
            Kokoro speed multiplier (1.0 = normal, <1.0 = slower).  Code chunks
            use CODE_SPEED (~0.72) so they are read slowly and intelligibly
            (Issue #18).
        """
        kokoro = self._get_kokoro()
        samples, _sr = kokoro.create(
            phonemes,
            voice=voice_array,
            speed=speed,
            lang=self._lang,
            is_phonemes=is_phonemes,
        )
        return samples

    # ------------------------------------------------------------------
    # Chunking + per-chunk synthesis (shared by streaming and whole-page)
    # ------------------------------------------------------------------

    # Set of all sentinel strings that represent silence gaps (not speech).
    _SILENCE_SENTINELS: frozenset[str] = frozenset(
        [_HEADING_PAUSE_SENTINEL, _CAPTION_PAUSE_SENTINEL, _CODE_SKIP_PAUSE_SENTINEL]
    )

    def _chunks_for(self, text: str) -> list[str]:
        """Return the deterministic chunk split for *text* (memoized).

        The page text is cleaned (TOC dot-leaders stripped) then split into
        token-aware chunks.  The split is deterministic, so the streaming
        endpoints can ask for "chunk K of this page" repeatedly and always get
        the same chunk text — and therefore the same per-chunk cache entry.

        The espeak phoneme-counting inside _split_into_chunks is serialized by
        _ESPEAK_LOCK; memoizing avoids re-running it on every chunk request.

        Sentence-pause sentinels (``__HEADING_PAUSE__``, ``__CAPTION_PAUSE__``)
        emitted by extraction.py are preserved verbatim as their own chunk
        entries so that both ``synthesize()`` (record) and
        ``synthesize_chunk()`` (streaming) can emit the longer audible silence
        gaps at heading and caption boundaries — keeping the two paths identical
        (Issue #10/#15).

        Voice-tagged chunks (``__VOICE:<voice>||<text>``) emitted by
        extraction.py for headings and captions are split into phoneme-aware
        sub-chunks, each retaining its voice tag prefix so that
        ``_synth_one_chunk_wav`` can route to the correct kokoro voice (Issue #15).

        Fix for Issue #20: the tokenizer (_NARR_TOKEN_RE) splits on BOTH
        sentinels AND ``__VOICE:`` tag boundaries in a single pass.  Previously
        the loop only split on sentinels, so a "before" segment between two
        sentinels could contain multiple ``__VOICE:`` tags — the regex would
        only strip the outermost tag and the inner tag text was passed verbatim
        to synthesis, causing the literal string "voice af_bella …" to be spoken.
        """
        ckey = hashlib.sha256(text.encode("utf-8")).hexdigest()
        chunks = self._chunk_list_cache.get(ckey)
        if chunks is None:
            chunks = []

            # Single-pass tokenisation via _NARR_TOKEN_RE.
            # Each match is one of:
            #   group 1 non-None → silence sentinel
            #   group 2+3 non-None → voice-tagged segment (voice_id=g2, prose=g3)
            #   group 4 non-None → plain prose
            for tok in _NARR_TOKEN_RE.finditer(text):
                g1, g2, g3, g4 = tok.group(1), tok.group(2), tok.group(3), tok.group(4)

                if g1:
                    # Silence sentinel — emit verbatim, no synthesis.
                    chunks.append(g1)

                elif g2 is not None:
                    # Voice-tagged segment.  g3 is the prose AFTER the || .
                    # Strip any surrounding whitespace (newlines from "\n\n" joins).
                    prose = g3.strip()
                    cleaned = _preprocess_for_tts(prose)
                    if cleaned.strip():
                        sub = _split_into_chunks(
                            cleaned,
                            phoneme_ceiling=_STREAM_PHONEME_CEILING,
                            lead_phoneme_ceilings=_LEAD_PHONEME_CEILINGS,
                        )
                        # Re-attach voice tag to every sub-chunk so the voice
                        # choice is deterministic per cache entry.
                        for sc in sub:
                            chunks.append(f"__VOICE:{g2}||{sc}")

                elif g4:
                    # Plain prose.
                    cleaned = _preprocess_for_tts(_close_heading_like_blocks(g4))
                    if cleaned.strip():
                        sub = _split_into_chunks(
                            cleaned,
                            phoneme_ceiling=_STREAM_PHONEME_CEILING,
                            lead_phoneme_ceilings=_LEAD_PHONEME_CEILINGS,
                            sentence_ceiling=_PHONEME_CEILING,
                        )
                        chunks.extend(sub)

            if not chunks:
                cleaned = _preprocess_for_tts(text)
                chunks = ["Page." if not cleaned.strip() else cleaned]
            self._chunk_list_cache[ckey] = chunks
        return chunks

    def _synth_one_chunk_wav(self, chunk_text: str, cache_dir: Path | None = None) -> bytes:
        """Synthesize a single chunk to WAV bytes, cached on disk by chunk text.

        This is the atomic unit of work for both the streaming per-chunk
        endpoint and the whole-page endpoint, so they share the cache: once a
        page has been streamed chunk-by-chunk, re-requesting the whole page (or
        the same chunk) is free.

        Sentinel handling (Issue #10/#15):
        - ``__HEADING_PAUSE__`` → ``_HEADING_SILENCE_SAMPLES`` zeros (1.1 s)
        - ``__CAPTION_PAUSE__`` → ``_CAPTION_SILENCE_SAMPLES`` zeros (1.0 s)
        Sentinels are not cached to disk (trivially cheap to regenerate).

        Voice-tagged chunks (``__VOICE:<voice>||<text>``) are synthesized with
        the specified voice instead of the service default.  The full chunk_text
        (including the tag) is used as the cache key so heading/caption chunks
        always get their own cache entries distinct from body chunks with the
        same prose (Issue #15).

        Phonemization (espeak) is serialized by _ESPEAK_LOCK; the inference is
        serialized by _SYNTH_LOCK so only one synthesis runs at a time.
        """
        # Silence sentinels — return WAV of zeros, not cached to disk.
        silence = sentinel_wav(chunk_text)
        if silence is not None:
            return silence

        # Resolve per-segment voice, speed, and actual prose text.
        # chunk_text may be "__VOICE:<voice_id>||<prose>" or plain prose.
        # Special case: CODE_PSEUDO_VOICE ("code") → default voice at CODE_SPEED
        # so code blocks are synthesized slowly and intelligibly (Issue #18).
        m = _VOICE_TAG_RE.match(chunk_text)
        if m:
            voice_id = m.group(1)
            prose = m.group(2)
            if voice_id == CODE_PSEUDO_VOICE:
                # Code blocks: use the service default voice at reduced speed.
                voice_id = self._voice
                speed = CODE_SPEED
            else:
                speed = 1.0
        else:
            voice_id = self._voice
            prose = chunk_text
            speed = 1.0

        # Cache key includes the full chunk_text (with voice tag if present) so
        # heading/caption/code chunks are cached separately from body chunks.
        key = hashlib.sha256(
            f"{chunk_text}||{self._lang}".encode("utf-8")
        ).hexdigest()
        path = self._cache_path(key, cache_dir)
        if path.exists():
            return path.read_bytes()

        # Phonemize OUTSIDE _SYNTH_LOCK but INSIDE _ESPEAK_LOCK (done by
        # _phonemize itself).  is_phonemes=True then keeps espeak out of the
        # inference path entirely.
        phonemes = _phonemize(prose, self._lang)

        with _SYNTH_LOCK:
            # Another request may have synthesized this exact chunk while we
            # were queued on the lock.
            if path.exists():
                return path.read_bytes()
            kokoro = self._get_kokoro()
            voice_array: np.ndarray = kokoro.get_voice_style(voice_id)
            samples = self._synth_chunk(phonemes, voice_array, speed=speed)

        buf = io.BytesIO()
        sf.write(buf, samples, 24000, format="WAV")  # Kokoro's fixed 24 kHz
        wav_bytes = buf.getvalue()
        self._store(path, wav_bytes)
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

    def chunk_seconds(self, chunk_text: str, cache_dir: Path | None = None) -> float | None:
        """Length in seconds of a chunk whose sound is already made; None when
        it still has to be made. A pause chunk's length is always known."""
        pause = _SENTINEL_SILENCE_SAMPLES.get(chunk_text)
        if pause is not None:
            return pause / 24000
        key = hashlib.sha256(f"{chunk_text}||{self._lang}".encode("utf-8")).hexdigest()
        path = self._cache_path(key, cache_dir)
        try:
            return float(sf.info(str(path)).duration) if path.exists() else None
        except Exception:
            return None

    def plan(self, text: str) -> int:
        """Return how many chunks *text* splits into (for streaming clients)."""
        return len(self._chunks_for(text))

    def chunks(self, text: str) -> list[str]:
        """The page's chunk texts (pause sentinels and voice tags included)."""
        return list(self._chunks_for(text))

    def synthesize_chunk(self, text: str, index: int, cache_dir: Path | None = None) -> bytes:
        """Return WAV bytes for chunk *index* of *text*'s page.

        *cache_dir* is where the audio is kept (a book's own folder, so it
        can be deleted with the book); default: the service's cache folder.

        Raises ``ValueError`` for empty text and ``IndexError`` for an
        out-of-range chunk index.
        """
        if not text.strip():
            raise ValueError("synthesize_chunk() called with empty text")
        chunks = self._chunks_for(text)
        if index < 0 or index >= len(chunks):
            raise IndexError(f"chunk index {index} out of range (0–{len(chunks) - 1})")
        return self._synth_one_chunk_wav(chunks[index], cache_dir)

    def synthesize(self, text: str, cache_dir: Path | None = None) -> bytes:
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
        cached = self._cache_path(key, cache_dir)
        if cached.exists():
            return cached.read_bytes()

        chunks = self._chunks_for(text)
        silence = np.zeros(_SILENCE_SAMPLES, dtype=np.float32)

        sample_arrays: list[np.ndarray] = []
        for i, chunk_text in enumerate(chunks):
            wav = self._synth_one_chunk_wav(chunk_text, cache_dir) if cache_dir else self._synth_one_chunk_wav(chunk_text)
            samples, _sr = sf.read(io.BytesIO(wav), dtype="float32")
            sample_arrays.append(samples)
            # Sentinel chunks already contain the full pause silence;
            # skip the normal inter-chunk gap so we don't double-pad.
            is_sentinel = chunk_text in (
                _HEADING_PAUSE_SENTINEL,
                _CAPTION_PAUSE_SENTINEL,
                _CODE_SKIP_PAUSE_SENTINEL,
            )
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
        self._store(cached, wav_bytes)
        return wav_bytes
