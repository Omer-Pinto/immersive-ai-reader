"""The voice process: one voice model in its own process. Taken from Car Buddy
(carbuddy/voices/child.py and encode.py).

The main program never imports a model or MLX; ending this process is the only
way its memory (about 6.5 GB at peak) surely goes back to the system. The text
and where to write the sound come in over a socket pair; the process makes the
sound, encodes it to that .m4a and sends back only its length in seconds.

Imports only the standard library, numpy and soundfile at the top: it runs in
the voice's own Python environment, which has none of the reader's packages.
"""
import importlib
import os
import subprocess
import sys
import tempfile
import threading
import time
from multiprocessing.connection import Connection
from pathlib import Path

import numpy as np
import soundfile as sf

QUIET = 0.01  # of full scale
MARGIN = 0.05  # seconds of the edge silence that is kept
BREATH = 0.3  # seconds of silence at the end of every chunk


def to_m4a(audio: np.ndarray, sr: int, out: Path) -> float:
    """Trim the silence at both edges, add BREATH seconds of silence at the end, write AAC 64 kbit/s mono .m4a at out; return its length in seconds."""
    loud = np.flatnonzero(np.abs(audio) >= QUIET)
    if len(loud):
        margin = round(MARGIN * sr)
        audio = audio[max(0, loud[0] - margin) : loud[-1] + 1 + margin]
    audio = np.concatenate([audio, np.zeros(round(BREATH * sr), dtype=audio.dtype)])
    with tempfile.TemporaryDirectory(dir=out.parent, prefix="encode-") as d:  # beside `out`: what a killed process leaves here is found and removed (human_voice.Child)
        wav = Path(d) / "in.wav"
        sf.write(wav, audio, sr)
        subprocess.run(["afconvert", "-f", "m4af", "-d", "aac", "-b", "64000", "-c", "1", str(wav), str(out)], check=True)
    return len(audio) / sr


def _serve(module: str, fd: int):
    parent = os.getppid()

    def watch():  # the parent killed hard while a chunk is being made: do not finish it, go
        while os.getppid() == parent:
            time.sleep(1)
        os._exit(1)

    threading.Thread(target=watch, daemon=True).start()
    conn = Connection(fd)
    os.environ["READER_VOICE_PROCESS"] = "1"  # the voice loads its model only here
    try:
        import mlx.core as mx

        # MLX keeps freed buffers for reuse with no limit (measured in Car Buddy: 10-11 GB held while making); keeping none: peak about 6.5 GB, same speed
        mx.set_cache_limit(0)
    except ImportError:  # the tests' stand-in voice needs no MLX
        pass
    make = importlib.import_module(module).make
    while True:
        try:
            text, out = conn.recv()
        except EOFError:  # the parent closed its end or died
            return
        try:
            result = (True, to_m4a(*make(text), Path(out)))
        except Exception as e:  # a voice error is a failed try; the process stays
            result = (False, f"{type(e).__name__}: {e}")
        conn.send(result)


if __name__ == "__main__":
    _serve(sys.argv[1], int(sys.argv[2]))
