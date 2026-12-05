"""A stand-in for the owner's voice in tests: a tone as long as the text, no model."""
import numpy as np


def make(part: str) -> tuple[np.ndarray, int]:
    if part == "FAIL":
        raise ValueError("no sound for this text")
    t = np.arange(int(24000 * max(0.2, len(part) / 100))) / 24000
    return (0.3 * np.sin(2 * np.pi * 220 * t)).astype("float32"), 24000
