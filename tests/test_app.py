"""Tests for the Cohere Transcribe UI.

Run with TRANSCRIBE_MOCK=1 to exercise deterministic offline inference.
"""

import io
import os
import threading

import numpy as np
import pytest
from fastapi.testclient import TestClient

import transcriber
from server import app

client = TestClient(app)

MOCK_ENV = {"TRANSCRIBE_MOCK": "1"}

REQUIRED_DOM_IDS = [
    "uploadBtn",
    "recordBtn",
    "liveToggle",
    "modelSelect",
    "languageSelect",
    "timestampsToggle",
    "clearBtn",
    "copyBtn",
    "statusBadge",
    "transcriptOutput",
]


def make_wav_bytes(sample_rate=16000, duration_sec=1.0, channels=1):
    """Generate a deterministic WAV payload for upload tests."""
    n = int(sample_rate * duration_sec)
    t = np.linspace(0, duration_sec, n, endpoint=False)
    audio = (0.1 * np.sin(2 * np.pi * 440 * t)).astype(np.float32)
    if channels == 2:
        audio = np.stack([audio, audio], axis=-1)
    buf = io.BytesIO()
    import soundfile as sf

    sf.write(buf, audio, sample_rate, format="WAV", subtype="PCM_16")
    return buf.getvalue()


@pytest.fixture(autouse=True)
def mock_env(monkeypatch):
    monkeypatch.setenv("TRANSCRIBE_MOCK", "1")
    yield


# --- Frontend DOM ---------------------------------------------------------


def test_index_serves_html_with_all_dom_ids():
    res = client.get("/")
    assert res.status_code == 200
    assert "text/html" in res.headers["content-type"]
    body = res.text
    for dom_id in REQUIRED_DOM_IDS:
        assert f'id="{dom_id}"' in body


def test_index_html_loads_app_script_before_body_close():
    res = client.get("/")
    assert res.status_code == 200
    assert '<script src="/static/app.js' in res.text


# --- Model API ----------------------------------------------------------------


def test_models_endpoint_lists_both_cohere_models():
    res = client.get("/api/models")
    assert res.status_code == 200
    data = res.json()
    ids = [m["id"] for m in data["models"]]
    assert "cohere-transcribe-2.0-nano" in ids
    assert "cohere-transcribe-2.0" in ids
    assert data["default_model_id"] == "cohere-transcribe-2.0-nano"
    assert data["mock"] is True


def test_model_select_changes_default(monkeypatch):
    monkeypatch.setattr(transcriber, "_selected_model_id", None)
    res = client.post("/api/models/select", json={"model_id": "cohere-transcribe-2.0"})
    assert res.status_code == 200
    assert res.json()["selected_model_id"] == "cohere-transcribe-2.0"
    assert transcriber.get_selected_model_id() == "cohere-transcribe-2.0"
    monkeypatch.setattr(transcriber, "_selected_model_id", None)


def test_model_select_rejects_unknown_model():
    res = client.post("/api/models/select", json={"model_id": "does-not-exist"})
    assert res.status_code == 400


# --- Transcription API ---------------------------------------------------------


def test_transcribe_accepts_16khz_wav_under_mock():
    wav = make_wav_bytes(sample_rate=16000, duration_sec=1.0)
    res = client.post(
        "/api/transcribe",
        files={"file": ("test.wav", wav, "audio/wav")},
        data={"model_id": "cohere-transcribe-2.0-nano"},
    )
    assert res.status_code == 200
    data = res.json()
    assert data["model_id"] == "cohere-transcribe-2.0-nano"
    assert isinstance(data["text"], str) and data["text"]
    assert data["duration_sec"] == pytest.approx(1.0, abs=0.05)
    assert "inference_ms" in data
    assert isinstance(data["chunks"], list)


def test_transcribe_resamples_44100hz_input_to_16khz():
    wav = make_wav_bytes(sample_rate=44100, duration_sec=2.0)
    res = client.post(
        "/api/transcribe",
        files={"file": ("test44k.wav", wav, "audio/wav")},
    )
    assert res.status_code == 200
    data = res.json()
    # duration_sec is computed after normalization to 16 kHz mono
    assert data["duration_sec"] == pytest.approx(2.0, abs=0.05)


def test_transcribe_rejects_empty_payload():
    res = client.post("/api/transcribe", files={"file": ("empty.wav", b"", "audio/wav")})
    assert res.status_code == 400


def test_transcribe_rejects_unknown_model_id():
    wav = make_wav_bytes()
    res = client.post(
        "/api/transcribe",
        files={"file": ("test.wav", wav, "audio/wav")},
        data={"model_id": "nope"},
    )
    assert res.status_code == 400


def test_transcribe_timestamps_flag_produces_chunks():
    wav = make_wav_bytes(sample_rate=16000, duration_sec=1.0)
    res = client.post(
        "/api/transcribe",
        files={"file": ("test.wav", wav, "audio/wav")},
        data={"timestamps": "true"},
    )
    assert res.status_code == 200
    data = res.json()
    assert len(data["chunks"]) >= 2
    assert data["chunks"][0]["start"] == pytest.approx(0.0, abs=1e-6)


# --- Resampling logic ---------------------------------------------------------


def test_resample_downmixes_stereo_to_mono():
    sr = 44100
    n = sr  # 1 second
    left = np.full(n, 1.0, dtype=np.float32)
    right = np.full(n, -1.0, dtype=np.float32)
    stereo = np.stack([left, right], axis=-1)
    mono = transcriber.resample_to_16k_mono(stereo, sr)
    assert mono.ndim == 1
    assert mono.dtype == np.float32
    assert np.allclose(mono, 0.0)


def test_resample_changes_length_for_non_16k_input():
    sr = 48000
    audio = np.linspace(-1, 1, sr, dtype=np.float32)  # 1 second at 48 kHz
    resampled = transcriber.resample_to_16k_mono(audio, sr)
    assert len(resampled) == 16000
    assert resampled.dtype == np.float32


def test_resample_handles_empty_and_single_sample():
    empty = transcriber.resample_to_16k_mono(np.zeros(0, dtype=np.float32), 16000)
    assert empty.shape == (0,)
    single = transcriber.resample_to_16k_mono(np.array([0.5], dtype=np.float32), 44100)
    assert single.shape[0] >= 1
    assert np.allclose(single, 0.5)


# --- Transcriber internals -----------------------------------------------------


def test_get_transcriber_is_thread_safe_singleton():
    monkey_env_backup = os.environ.get("TRANSCRIBE_MOCK")
    os.environ["TRANSCRIBE_MOCK"] = "1"
    transcriber._transcribers.pop("cohere-transcribe-2.0-nano", None)
    try:
        results = []
        barrier = threading.Barrier(4)

        def grab():
            barrier.wait()
            results.append(transcriber.get_transcriber("cohere-transcribe-2.0-nano"))

        threads = [threading.Thread(target=grab) for _ in range(4)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        assert len(results) == 4
        assert all(r is results[0] for r in results)
    finally:
        transcriber._transcribers.pop("cohere-transcribe-2.0-nano", None)
        if monkey_env_backup is None:
            os.environ.pop("TRANSCRIBE_MOCK", None)
        else:
            os.environ["TRANSCRIBE_MOCK"] = monkey_env_backup


def test_mock_transcription_is_deterministic():
    t = transcriber.MockTranscriber("cohere-transcribe-2.0-nano")
    audio = np.full(16000, 0.25, dtype=np.float32)
    r1 = t.transcribe(audio)
    r2 = t.transcribe(audio.copy())
    assert r1["text"] == r2["text"]
    assert r1["model_id"] == "cohere-transcribe-2.0-nano"
    assert r1["duration_sec"] == pytest.approx(1.0)


def test_decode_audio_bytes_rejects_garbage():
    with pytest.raises(ValueError):
        transcriber.decode_audio_bytes(b"not audio at all")

def test_version_endpoint():
    res = client.get("/api/version")
    assert res.status_code == 200
    body = res.json()
    assert isinstance(body.get("version"), str) and len(body["version"]) == 12
