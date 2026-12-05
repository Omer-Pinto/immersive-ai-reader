# Immersive Reader — Backend

FastAPI + SQLite backend for the local-first PDF reading companion.

## Prerequisites

- Python 3.11+
- `~/Documents/Books/aas.pdf` present (used by tests as the fixture PDF)
- **espeak-ng** installed via Homebrew (required by kokoro-onnx phonemizer):
  ```bash
  brew install espeak-ng
  ```
- **Kokoro model files** at the repo root (git-ignored — download separately):
  - `kokoro-v1.0.onnx`
  - `voices-v1.0.bin`

  Download with:
  ```bash
  cd /path/to/with_grill
  wget https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/kokoro-v1.0.onnx
  wget https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/voices-v1.0.bin
  ```

  Model paths are configurable via env vars `KOKORO_MODEL_PATH` and
  `KOKORO_VOICES_PATH` if you store them elsewhere.  Audio cache dir defaults
  to `~/.immersive_reader/audio_cache/` and is overridable via `AUDIO_CACHE_DIR`.

## Setup

```bash
cd backend

# Create the virtual environment
python3 -m venv .venv

# Activate it
source .venv/bin/activate

# Install dependencies
pip install -r requirements.txt
```

## Run tests

```bash
cd backend
source .venv/bin/activate
pytest -v
```

All 29 tests should pass.  Tests use a `tmp_path`-scoped SQLite file and
FastAPI's `TestClient` — no network, no cloud calls.  The two Kokoro TTS tests
(cycle 7 + 8) use a short section and take a few seconds each.

## Run the server

```bash
cd backend
source .venv/bin/activate
uvicorn app.server:app --host 127.0.0.1 --port 8200 --reload
```

The frontend expects the API at `http://127.0.0.1:8200`.

The SQLite database is stored at `~/.immersive_reader/library.db` (created
automatically on first run).

## API

### Slice 01 — Read

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/books` | List all imported books |
| `POST` | `/books` | Import a PDF by local file path |
| `GET` | `/books/{id}/file` | Stream the raw PDF bytes |
| `GET` | `/books/{id}/position` | Get current reading position (page index) |
| `PUT` | `/books/{id}/position` | Set reading position |

### Slice 02 — Listen

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/books/{id}/sections` | Section tree derived from embedded PDF TOC (falls back to 10-page chunks if no TOC) |
| `GET` | `/books/{id}/current-section?page=N` | Deepest section whose `[start_page, end_page]` contains page N |
| `GET` | `/books/{id}/sections/{sec_id}/narration-text` | Cleaned author text for a section (no headers/footers/code/captions, hyphens rejoined) |
| `GET` | `/books/{id}/sections/{sec_id}/audio` | WAV bytes via local Kokoro TTS (cached on disk) |

Full OpenAPI docs available at `http://127.0.0.1:8200/docs` when the server is running.

---

### POST /books

Request body:
```json
{ "path": "/absolute/path/to/book.pdf" }
```

Response `201`:
```json
{ "id": 1, "title": "Hands-On Large Language Models", "page_count": 428 }
```

Errors: `422` if the path does not exist or is not a `.pdf`.

### PUT /books/{id}/position

Request body:
```json
{ "page": 57 }
```

`page` is a zero-based integer page index.

### GET /books/{id}/sections

Response — array of section objects (ordered by start_page, level):

```json
[
  { "sec_id": "1-0", "title": "Copyright", "level": 1, "start_page": 5, "end_page": 5 },
  { "sec_id": "1-2", "title": "Preface",   "level": 1, "start_page": 12, "end_page": 21 },
  ...
]
```

Page values are **0-based** document indices.  `end_page` is computed as
`next_sibling_start - 1`; the last section uses the book's last page.

**TOC fallback**: if the PDF has no embedded TOC the endpoint returns synthetic
10-page-chunk sections (`Pages 1–10`, `Pages 11–20`, …) rather than returning
empty or raising an error.

### GET /books/{id}/current-section?page=N

Returns the **deepest** (highest `level`) section whose range `[start_page,
end_page]` contains `N`.  If `N` is beyond the last section it clamps to the
last section.

### GET /books/{id}/sections/{sec_id}/narration-text

Returns `{ "text": "..." }` — the author's prose cleaned for speech:

- Running headers/footers stripped (detected by `MyriadPro-SemiboldCond` font
  at ≤9 pt, the O'Reilly style for `aas.pdf`).
- Page-number lines stripped (bare digits or `Section | N` pattern).
- Footnotes stripped (body font at ≤8.5 pt).
- Figure/Table caption blocks stripped (italic body font starting with
  `Figure N` or `Table N`).
- Code blocks stripped (monospace fonts: UbuntuMono, Courier, Consolas, …).
- Hyphenated line-breaks rejoined: `adopt‐\ning` → `adopting` (handles both
  ASCII hyphen and Unicode U+2010).

The author's actual prose is otherwise untouched — no paraphrasing.

### GET /books/{id}/sections/{sec_id}/audio

Returns `audio/wav` bytes.  First call generates via Kokoro TTS (voice
`af_heart`, lang `en-us`) and caches the clip to disk keyed by
`SHA-256(text || voice || lang)`.  Subsequent calls for the same section
(or any section that produces the same cleaned text) return the cached file
instantly with no re-generation.

## Second voice: Omer (optional)

The owner's own voice (Chatterbox copying a recording of him, as in Car Buddy). The toggle
appears in the narration bar only when both of these are on the Mac:

- its own Python environment (its packages clash with the reader's):
  `uv venv --python 3.12 backend/.venv-voice && uv pip install --python backend/.venv-voice/bin/python -r backend/requirements-voice.txt`
- the recording, read from Car Buddy's folder (`~/Library/Application Support/CarBuddy/ref-omer.wav`)
  or from `OMER_VOICE_REF_AUDIO`.

Code: `app/human_voice*.py`. Its audio is kept per book in `voice_omer/book_<id>/` (AAC .m4a),
is never evicted, and is deleted with the book. `IMMERSIVE_READER_HOME` moves the whole data folder.
