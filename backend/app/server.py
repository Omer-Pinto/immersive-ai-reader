"""Production entry point — creates the app with the default SQLite path."""

from .main import create_app

# warm=True: load the TTS model + initialize espeak at startup (in a daemon
# thread) so the first "Listen" doesn't pay model-load latency.  Safe because
# espeak access is serialized by _ESPEAK_LOCK (see tts.py).
app = create_app(warm=True)
