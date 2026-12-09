"""Lazy-loaded, thread-safe speech-to-text inference for Cohere transcription models.

Supports:
  * ``CohereLabs/cohere-transcribe-2.0-nano`` (default, ~933 MB)
  * ``CohereLabs/cohere-transcribe-2.0`` (~4.32 GB)

Audio is normalized to 16 kHz mono float32 PCM before inference. When the
environment variable ``TRANSCRIBE_MOCK=1`` is set, a deterministic offline
transcriber is used so tests can run without downloading model weights.
"""

from __future__ import annotations

import subprocess

import hashlib
import io
import os
import threading
import time
from typing import Dict, List, Optional

import numpy as np
import soundfile as sf

TARGET_SAMPLE_RATE = 16000

MODEL_SPECS: Dict[str, Dict] = {
    "cohere-transcribe-2.0-nano": {
        "id": "cohere-transcribe-2.0-nano",
        "name": "Cohere Transcribe 2.0 Nano",
        "repo": "CohereLabs/cohere-transcribe-2.0-nano",
        "size_mb": 933,
        "description": "Fast, lightweight model (~933 MB). Best latency for live capture.",
    },
    "cohere-transcribe-2.0": {
        "id": "cohere-transcribe-2.0",
        "name": "Cohere Transcribe 2.0",
        "repo": "CohereLabs/cohere-transcribe-2.0",
        "size_mb": 4320,
        "description": "Full-accuracy model (~4.32 GB). Best quality for uploads.",
    },
}

DEFAULT_MODEL_ID = "cohere-transcribe-2.0-nano"

MAX_AUDIO_SECONDS = 600
_lock = threading.Lock()
_gpu_lock = threading.Lock()
_transcribers: Dict[str, "BaseTranscriber"] = {}
_selected_model_id: Optional[str] = None


def mock_enabled() -> bool:
    """Return True when deterministic offline mode is requested."""
    return os.environ.get("TRANSCRIBE_MOCK", "").strip().lower() in ("1", "true", "yes")


def resolve_device() -> str:
    """Auto-select the inference device: cuda when available, else cpu."""
    try:  # pragma: no cover - exercised only when torch is installed
        import torch

        return "cuda" if torch.cuda.is_available() else "cpu"
    except Exception:
        return "cpu"


def resolve_dtype(device: str) -> str:
    """Pick a sensible dtype for the given device."""
    if device == "cuda":
        return "float16"
    return "float32"


def available_models() -> List[Dict]:
    """Return the model catalog, default model first."""
    return [MODEL_SPECS[DEFAULT_MODEL_ID], MODEL_SPECS["cohere-transcribe-2.0"]]


def get_selected_model_id() -> str:
    with _lock:
        return _selected_model_id or DEFAULT_MODEL_ID


def select_model(model_id: str) -> str:
    global _selected_model_id
    if model_id not in MODEL_SPECS:
        raise KeyError(f"Unknown model id: {model_id!r}")
    with _lock:
        _selected_model_id = model_id
    return model_id


def resample_to_16k_mono(audio: np.ndarray, sample_rate: int) -> np.ndarray:
    """Normalize arbitrary audio to 16 kHz mono float32 PCM.

    Stereo (or multi-channel) input is downmixed by averaging channels.
    Resampling uses linear interpolation over the time axis.
    """
    audio = np.asarray(audio, dtype=np.float32)
    if audio.ndim > 1:
        # Downmix multi-channel audio to mono.
        audio = audio.mean(axis=-1)
    audio = audio.ravel()

    if audio.size == 0:
        return np.zeros(0, dtype=np.float32)

    if sample_rate == TARGET_SAMPLE_RATE:
        return audio.astype(np.float32, copy=True)

    if sample_rate <= 0:
        raise ValueError("sample_rate must be positive")

    duration_sec = audio.size / float(sample_rate)
    target_len = max(1, int(round(duration_sec * TARGET_SAMPLE_RATE)))

    if audio.size == 1:
        # Single-sample input: replicate it.
        return np.full(target_len, audio[0], dtype=np.float32)

    x_old = np.arange(audio.size, dtype=np.float64)
    x_new = np.linspace(0, audio.size - 1, target_len, dtype=np.float64)
    return np.interp(x_new, x_old, audio).astype(np.float32)


def decode_audio_bytes(data: bytes) -> "tuple[np.ndarray, int]":
    """Decode uploaded audio bytes into (audio, sample_rate)."""
    if not data:
        raise ValueError("empty audio payload")
    try:
        audio, sr = sf.read(io.BytesIO(data), dtype="float32")
        return np.asarray(audio, dtype=np.float32), int(sr)
    except Exception:
        proc = subprocess.run(
            [
                "ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error",
                "-protocol_whitelist", "pipe,fd",
                "-i", "pipe:0",
                "-vn", "-sn", "-dn",
                "-f", "f32le", "-acodec", "pcm_f32le",
                "-ac", "1", "-ar", str(TARGET_SAMPLE_RATE),
                "pipe:1",
            ],
            input=data,
            capture_output=True,
            check=False,
        )
        if proc.returncode != 0 or not proc.stdout:
            err = proc.stderr.decode(errors="ignore").strip()
            raise ValueError(f"could not decode audio: {err or 'invalid stream'}")
        return np.frombuffer(proc.stdout, dtype=np.float32), TARGET_SAMPLE_RATE


class BaseTranscriber:
    """Interface implemented by both the real and mock transcribers."""

    def __init__(self, model_id: str):
        self.model_id = model_id

    def transcribe(
        self,
        audio: np.ndarray,
        language: Optional[str] = None,
        timestamps: bool = False,
        is_live_chunk: bool = False,
    ) -> Dict:
        raise NotImplementedError


class MockTranscriber(BaseTranscriber):
    """Deterministic offline transcriber used when TRANSCRIBE_MOCK=1."""

    def transcribe(
        self,
        audio: np.ndarray,
        language: Optional[str] = None,
        timestamps: bool = False,
        is_live_chunk: bool = False,
    ) -> Dict:
        audio = np.asarray(audio, dtype=np.float32).ravel()
        duration_sec = audio.size / float(TARGET_SAMPLE_RATE)

        digest = hashlib.sha256(audio.tobytes()).hexdigest()[:12]
        text = (
            f"[mock:{self.model_id}] deterministic transcription "
            f"of {duration_sec:.2f}s of audio (fingerprint {digest})"
        )

        chunks = []
        if timestamps and audio.size:
            step = max(1, int(round(0.5 * TARGET_SAMPLE_RATE)))
            for start in range(0, audio.size, step):
                end = min(start + step, audio.size)
                chunks.append(
                    {
                        "start": start / TARGET_SAMPLE_RATE,
                        "end": end / TARGET_SAMPLE_RATE,
                        "text": text,
                    }
                )

        return {
            "text": text,
            "chunks": chunks,
            "model_id": self.model_id,
            "duration_sec": round(duration_sec, 3),
            "inference_ms": 0,
            "language": language or "auto",
            "is_live_chunk": bool(is_live_chunk),
        }


class RealTranscriber(BaseTranscriber):
    """Real inference via AutoProcessor + AutoModelForSpeechSeq2Seq."""

    _pipeline_lock = threading.Lock()

    def __init__(self, model_id: str):
        super().__init__(model_id)
        self._processor = None
        self._model = None
        self._device = None
        self._dtype = None

    def _get_model_and_processor(self):  # pragma: no cover - requires model weights
        with self._pipeline_lock:
            if self._model is None or self._processor is None:
                from transformers import AutoModelForSpeechSeq2Seq, AutoProcessor

                spec = MODEL_SPECS[self.model_id]
                device = resolve_device()
                dtype = resolve_dtype(device)
                self._processor = AutoProcessor.from_pretrained(spec["repo"])
                self._model = AutoModelForSpeechSeq2Seq.from_pretrained(
                    spec["repo"],
                    torch_dtype=dtype,
                ).to(device)
                self._model.eval()
                self._device = device
                self._dtype = dtype
            return self._processor, self._model

    def transcribe(
        self,
        audio: np.ndarray,
        language: Optional[str] = None,
        timestamps: bool = False,
        is_live_chunk: bool = False,
    ) -> Dict:  # pragma: no cover - requires model weights
        import torch

        start = time.perf_counter()
        processor, model = self._get_model_and_processor()
        lang = (language or "en").strip().lower()
        if lang in ("", "auto"):
            lang = "en"

        inputs = processor.apply_transcription_request(
            audio=audio.astype(np.float32),
            sampling_rate=TARGET_SAMPLE_RATE,
            language=lang,
            return_tensors="pt",
        )
        inputs = {
            k: (v.to(self._device, dtype=model.dtype) if torch.is_floating_point(v) else v.to(self._device)) if isinstance(v, torch.Tensor) else v
            for k, v in inputs.items()
        }
        if len(audio) > TARGET_SAMPLE_RATE * MAX_AUDIO_SECONDS:
            raise ValueError("Audio exceeds 10-minute maximum")
        with _gpu_lock, torch.inference_mode():
            generated_ids = model.generate(**inputs, max_new_tokens=512)

        text = processor.batch_decode(generated_ids, skip_special_tokens=True)[0].strip()
        elapsed_ms = (time.perf_counter() - start) * 1000.0
        return {
            "text": text,
            "chunks": [],
            "model_id": self.model_id,
            "duration_sec": round(len(audio) / TARGET_SAMPLE_RATE, 3),
            "inference_ms": round(elapsed_ms, 2),
            "language": lang,
            "is_live_chunk": bool(is_live_chunk),
        }


def get_transcriber(model_id: Optional[str] = None) -> BaseTranscriber:
    """Return a lazily-created, thread-safe transcriber for the given model."""
    model_id = model_id or get_selected_model_id()
    if model_id not in MODEL_SPECS:
        raise KeyError(f"Unknown model id: {model_id!r}")
    with _lock:
        transcriber = _transcribers.get(model_id)
        if transcriber is None:
            if mock_enabled():
                transcriber = MockTranscriber(model_id)
            else:
                transcriber = RealTranscriber(model_id)
            _transcribers[model_id] = transcriber
        return transcriber


def transcribe_audio(
    audio: np.ndarray,
    model_id: Optional[str] = None,
    language: Optional[str] = None,
    timestamps: bool = False,
    is_live_chunk: bool = False,
    sample_rate: int = TARGET_SAMPLE_RATE,
) -> Dict:
    """Normalize audio to 16 kHz mono and run inference."""
    audio_16k = resample_to_16k_mono(audio, sample_rate)
    transcriber = get_transcriber(model_id)
    return transcriber.transcribe(
        audio_16k,
        language=language,
        timestamps=timestamps,
        is_live_chunk=is_live_chunk,
    )