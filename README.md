# Cohere Transcribe UI

A local, real-time speech-to-text web app modeled on `simonw/cohere-transcribe-ui`,
wired for `CohereLabs/cohere-transcribe-2.0` (~4.32 GB) and
`CohereLabs/cohere-transcribe-2.0-nano` (~933 MB, default).

## Features

- **File upload** — upload WAV / MP3 / OGG / FLAC / WebM audio; everything is
  normalized to 16 kHz mono float32 PCM before inference.
- **Microphone recording** — one-click recording with a live status badge.
- **Rolling-window live transcription** — posts growing utterance buffers
  every ~1.8 s while skipping overlapping in-flight requests, and renders the
  latest result as hypothesis text against committed transcript text.
- **Model selection** — switch between the nano and full models at runtime.
- **Deterministic mock mode** — set `TRANSCRIBE_MOCK=1` to run fully offline
  with no model weight downloads (used by the test suite).

## Running

```bash
pip install -r requirements.txt
uvicorn server:app --host 127.0.0.1 --port 8000
```

Then open http://127.0.0.1:8000/.

## Tests

```bash
TRANSCRIBE_MOCK=1 python3 -m pytest
```

## Layout

- `transcriber.py` — lazy-loaded, thread-safe inference wrapper (device/dtype
  auto-selection, 16 kHz mono normalization, mock mode).
- `server.py` — FastAPI app serving the UI and `/api/models`,
  `/api/models/select`, `/api/transcribe`.
- `static/` — `index.html`, `styles.css`, `app.js`.
- `tests/test_app.py` — pytest suite.