"""The second voice (omer) and what a deleted book leaves behind.

The voice model is replaced by tests/fake_voice.py, made in a real voice
process and encoded by the real encoder (afconvert, so macOS only).
"""

from __future__ import annotations

import sys
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.database import init_db
from app.human_voice import HumanVoice
from app.main import create_app

from .conftest import FIXTURE_PDF


@pytest.fixture()
def env(tmp_path: Path):
    conn = init_db(str(tmp_path / "library.db"))
    exists = lambda book_id: conn.execute("SELECT 1 FROM books WHERE id = ?", (book_id,)).fetchone() is not None
    voice = HumanVoice(tmp_path / "voice_omer", exists, python=sys.executable, module="tests.fake_voice", ref_audio=None)
    app = create_app(
        get_db=lambda: conn,
        audio_cache_dir=str(tmp_path / "audio"),
        books_dir=str(tmp_path / "books"),
        cover_cache_dir=str(tmp_path / "cover"),
        recordings_dir=str(tmp_path / "recordings"),
        human_voice=voice,
    )
    with TestClient(app) as c:
        yield c, tmp_path, voice
    voice.release()
    conn.close()


def _upload(client: TestClient, name: str = "three-pages.pdf") -> int:
    with open(FIXTURE_PDF, "rb") as f:
        data = f.read()
    if name != "three-pages.pdf":
        data += b"\n% another copy\n"  # other bytes, so it is another book
    res = client.post("/books/upload", files={"file": (name, data, "application/pdf")})
    assert res.status_code == 201, res.text
    return res.json()["id"]


def _speech_chunk(client: TestClient, book: int) -> int:
    """The index of a chunk of page 0 that is speech in the omer voice."""
    count = client.get(f"/books/{book}/narration/plan", params={"page": 0}).json()["chunk_count"]
    for i in range(count):
        res = client.get(f"/books/{book}/narration/chunk", params={"page": 0, "i": i, "voice": "omer"})
        assert res.status_code == 200, res.text
        if res.headers["content-type"] == "audio/mp4":
            return i
    raise AssertionError("page 0 has no speech chunk")


def test_voices_lists_both_when_the_second_is_set_up(env):
    client, _, _ = env
    assert client.get("/narration/voices").json() == [{"id": "kokoro", "name": "Kokoro"}, {"id": "omer", "name": "Omer"}]


def test_voices_lists_only_the_first_when_the_second_is_not_set_up(tmp_path: Path):
    conn = init_db(str(tmp_path / "library.db"))
    voice = HumanVoice(tmp_path / "voice_omer", lambda _id: True, python=str(tmp_path / "no-python"))
    app = create_app(get_db=lambda: conn, audio_cache_dir=str(tmp_path / "audio"), human_voice=voice)
    with TestClient(app) as client:
        assert [v["id"] for v in client.get("/narration/voices").json()] == ["kokoro"]
        book = _upload(client)
        res = client.get(f"/books/{book}/narration/chunk", params={"page": 0, "i": 0, "voice": "omer"})
        assert res.status_code == 503
    conn.close()


def test_unknown_voice_is_refused(env):
    client, _, _ = env
    book = _upload(client)
    assert client.get(f"/books/{book}/narration/chunk", params={"page": 0, "i": 0, "voice": "nobody"}).status_code == 422


def test_omer_chunk_is_m4a_kept_in_the_books_folder_and_made_once(env):
    client, tmp, _ = env
    book = _upload(client)
    i = _speech_chunk(client, book)
    files = list((tmp / "voice_omer" / f"book_{book}").glob("*.m4a"))
    assert files
    made_at = {f: f.stat().st_mtime_ns for f in files}
    res = client.get(f"/books/{book}/narration/chunk", params={"page": 0, "i": i, "voice": "omer"})
    assert res.status_code == 200 and res.content[4:8] == b"ftyp"
    assert {f: f.stat().st_mtime_ns for f in files} == made_at  # the same files, not made again


def test_deleting_a_book_removes_all_its_data_and_only_its(env):
    client, tmp, voice = env
    book, other = _upload(client), _upload(client, "other.pdf")
    assert book != other
    for b in (book, other):
        _speech_chunk(client, b)  # omer audio
        kokoro = tmp / "audio" / f"book_{b}"  # first-voice audio, as the chunk endpoint keeps it
        kokoro.mkdir(parents=True, exist_ok=True)
        (kokoro / "abc.wav").write_bytes(b"RIFF")
        assert client.get(f"/books/{b}/cover").status_code == 200
        (tmp / "recordings").mkdir(exist_ok=True)
        (tmp / "recordings" / f"narration-book{b}-p1-2.mp3").write_bytes(b"mp3")

    assert client.delete(f"/books/{book}").status_code == 204

    deadline = time.time() + 10  # audio being made ahead for the book may still be finishing
    while time.time() < deadline and (tmp / "voice_omer" / f"book_{book}").exists():
        time.sleep(0.1)
    assert not (tmp / "voice_omer" / f"book_{book}").exists()
    assert not (tmp / "audio" / f"book_{book}").exists()
    assert not (tmp / "cover" / f"cover_{book}.png").exists()
    assert not (tmp / "recordings" / f"narration-book{book}-p1-2.mp3").exists()

    assert list((tmp / "voice_omer" / f"book_{other}").glob("*.m4a"))
    assert (tmp / "audio" / f"book_{other}" / "abc.wav").exists()
    assert (tmp / "cover" / f"cover_{other}.png").exists()
    assert (tmp / "recordings" / f"narration-book{other}-p1-2.mp3").exists()


def test_audio_that_finishes_after_its_book_was_deleted_is_not_kept(tmp_path: Path):
    alive = {"yes": True}
    voice = HumanVoice(tmp_path / "v", lambda _id: alive["yes"], python=sys.executable, module="tests.fake_voice", ref_audio=None)
    try:
        voice.chunk(7, "Some words.")  # the process is up, the folder is there
        alive["yes"] = False
        voice.forget_book(7)
        with pytest.raises(LookupError):
            voice.chunk(7, "Other words.")
        assert not (tmp_path / "v" / "book_7").exists()
    finally:
        voice.release()


def test_a_voice_error_fails_one_chunk_and_leaves_nothing_behind(tmp_path: Path):
    voice = HumanVoice(tmp_path / "v", lambda _id: True, python=sys.executable, module="tests.fake_voice", ref_audio=None)
    try:
        with pytest.raises(RuntimeError):
            voice.chunk(1, "FAIL")
        assert not list((tmp_path / "v" / "book_1").glob("*.m4a"))
        data, media = voice.chunk(1, "Fine words.")  # the same process serves the next chunk
        assert media == "audio/mp4" and data
    finally:
        voice.release()


def test_text_with_no_words_is_silence_not_sent_to_the_voice(tmp_path: Path):
    voice = HumanVoice(tmp_path / "v", lambda _id: True, python=str(tmp_path / "no-python"), ref_audio=None)
    data, media = voice.chunk(1, "— … —")
    assert media == "audio/wav" and data[:4] == b"RIFF"


def test_record_in_the_omer_voice_gives_a_file(env):
    client, tmp, _ = env
    book = _upload(client)
    job = client.post(f"/books/{book}/narration/record", params={"start_page": 0, "end_page": 0, "voice": "omer"}).json()["job_id"]
    deadline = time.time() + 30
    while time.time() < deadline:
        progress = client.get(f"/books/{book}/narration/record/{job}").json()
        if progress["status"] != "running":
            break
        time.sleep(0.2)
    assert progress["status"] == "done", progress
    assert client.get(f"/books/{book}/narration/record/{job}/download").content
    assert list((tmp / "voice_omer" / f"book_{book}").glob("*.m4a"))
