"""Where the app keeps its data on this Mac."""

from __future__ import annotations

import os
from pathlib import Path


def data_home() -> Path:
    """The data folder: ``IMMERSIVE_READER_HOME`` or ``~/.immersive_reader``.

    The env var lets a second instance (another branch on another port) keep
    its own library and audio, apart from the one in daily use.
    """
    return Path(os.environ.get("IMMERSIVE_READER_HOME") or Path.home() / ".immersive_reader").expanduser()
