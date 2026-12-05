"""Omer's own voice: Chatterbox copying a recording of him. Taken from Car Buddy
(carbuddy/voices/mine.py), where he approved this voice by ear: the model, the
recording and EXAGGERATION are not to change.

Runs only in the voice process (app.human_voice_child), in the voice's own
Python environment (backend/requirements-voice.txt). A model must be loaded and
used in the same thread. Never send text with no words (IndexError).
"""
import os
from functools import cache
from pathlib import Path

import numpy as np

# The recording of his voice. It stays where Car Buddy keeps it; it is not copied into this repo.
REF_AUDIO = os.environ.get("OMER_VOICE_REF_AUDIO") or str(Path("~/Library/Application Support/CarBuddy/ref-omer.wav").expanduser())

EXAGGERATION = 0.1  # the library's own default in generate, used since the owner approved this voice by ear: not to change


@cache
def _model():
    if not os.environ.get("READER_VOICE_PROCESS"):  # never in the main program: it would bring 3-5 GB into it for good
        raise RuntimeError("the voice model is loaded only in its own process (app.human_voice_child)")
    from mlx_audio.tts.utils import load_model

    return load_model("mlx-community/chatterbox-multilingual-v3")


@cache
def _conds():
    """The recording studied once per loaded voice: given the recording, generate would study it again for every part.
    Exactly what generate did with ref_audio: the file path (the library reads it at 24 kHz, the recording's own rate), the model's sample rate, the same exaggeration."""
    model = _model()
    return model.prepare_conditionals(REF_AUDIO, model.sample_rate, EXAGGERATION)


def make(part: str) -> tuple[np.ndarray, int]:
    """One chunk of text in, (samples, sample rate) out, in the owner's voice."""
    rs = list(_model().generate(text=part, conds=_conds(), exaggeration=EXAGGERATION, lang_code="en"))
    return np.concatenate([np.asarray(r.audio, dtype="float32").reshape(-1) for r in rs]), rs[0].sample_rate
