"""FastAPI server for the Cohere Transcribe UI."""

from __future__ import annotations
import base64

import os

from fastapi import Request, FastAPI, File, Form, HTTPException, UploadFile
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

import transcriber
import hashlib
import subprocess


def _compute_build_info() -> dict:
    h = hashlib.sha256()
    for rel in ("server.py", "transcriber.py", "static/index.html", "static/styles.css", "static/app.js"):
        p = os.path.join(os.path.dirname(os.path.abspath(__file__)), rel)
        if os.path.isfile(p):
            with open(p, "rb") as f:
                h.update(f.read())
    note = ""
    try:
        out = subprocess.check_output(
            ["git", "log", "-1", "--pretty=%s"],
            cwd=os.path.dirname(os.path.abspath(__file__)),
            stderr=subprocess.DEVNULL,
            timeout=2,
        )
        note = out.decode("utf-8", errors="replace").strip()
    except Exception:
        pass
    return {"version": h.hexdigest()[:12], "note": note}


BUILD_INFO = _compute_build_info()

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
STATIC_DIR = os.path.join(BASE_DIR, "static")

app = FastAPI(title="Cohere Transcribe UI", version="1.0.0")

app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")


@app.get("/")
def index() -> FileResponse:
    return FileResponse(os.path.join(STATIC_DIR, "index.html"))


@app.get("/test")
def test_index() -> FileResponse:
    return FileResponse(os.path.join(STATIC_DIR, "test.html"))


@app.get("/api/version")
def get_version() -> JSONResponse:
    return JSONResponse(BUILD_INFO)


@app.get("/api/models")
def list_models() -> JSONResponse:
    return JSONResponse(
        {
            "models": transcriber.available_models(),
            "default_model_id": transcriber.get_selected_model_id(),
            "mock": transcriber.mock_enabled(),
        }
    )


MAX_UPLOAD_BYTES = 25 * 1024 * 1024

MODEL_SWITCH_PASS_B64 = "cGlja2xl"  # base64("pickle")

def _valid_model_password(payload: dict, header_b64: str | None) -> bool:
    raw_b64 = (header_b64 or (payload or {}).get("password_b64") or "").strip()
    if not raw_b64 and (payload or {}).get("password") is not None:
        raw_b64 = base64.b64encode(str(payload["password"]).encode("utf-8")).decode("ascii")
    if not raw_b64:
        return False
    try:
        decoded = base64.b64decode(raw_b64.encode("ascii"), validate=True).decode("utf-8")
    except Exception:
        return False
    return decoded == "pickle" and raw_b64 == MODEL_SWITCH_PASS_B64

@app.post("/api/models/select")
async def select_model(payload: dict, request: Request) -> JSONResponse:
    if os.environ.get("ALLOW_MODEL_SWITCH", "").strip() != "1":
        raise HTTPException(status_code=403, detail="Model switching disabled")
    hdr_b64 = request.headers.get("x-model-password-b64")
    if not _valid_model_password(payload or {}, hdr_b64):
        raise HTTPException(status_code=401, detail="Invalid model password")
    model_id = (payload or {}).get("model_id", "")
    try:
        selected = transcriber.select_model(model_id)
    except KeyError:
        raise HTTPException(status_code=400, detail=f"Unknown model id: {model_id!r}")
    return JSONResponse({"selected_model_id": selected})


@app.post("/api/transcribe")
async def transcribe(
    file: UploadFile = File(...),
    model_id: str = Form(""),
    language: str = Form(""),
    timestamps: bool = Form(False),
    is_live_chunk: bool = Form(False),
) -> JSONResponse:
    chunks, total = [], 0
    while chunk := await file.read(1024 * 1024):
        total += len(chunk)
        if total > MAX_UPLOAD_BYTES:
            raise HTTPException(status_code=413, detail="File exceeds 25 MB limit")
        chunks.append(chunk)
    data = b"".join(chunks)
    if not data:
        raise HTTPException(status_code=400, detail="empty audio payload")
    try:
        audio, sample_rate = transcriber.decode_audio_bytes(data)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    try:
        result = transcriber.transcribe_audio(
            audio,
            model_id=model_id or None,
            language=language or None,
            timestamps=timestamps,
            is_live_chunk=is_live_chunk,
            sample_rate=sample_rate,
        )
    except KeyError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return JSONResponse(result)


@app.post("/api/ask")
async def ask_ai(payload: dict) -> JSONResponse:
    import datetime as _dt
    import json as _json
    import re as _re
    import socket
    import urllib.parse as _parse
    import urllib.request

    prompt = str((payload or {}).get("prompt", "")).strip()
    if not prompt:
        raise HTTPException(status_code=400, detail="Empty prompt")
    if len(prompt) > 2000:
        raise HTTPException(status_code=413, detail="Prompt exceeds 2000 characters")

    # Fast real-time weather lookup for Lakeway, TX (30.364, -97.977)
    if _re.search(r"\b(weather|forecast|temperature|temp|rain|raining|humidity|wind)\b", prompt, _re.I):
        try:
            w_url = (
                "https://api.open-meteo.com/v1/forecast"
                "?latitude=30.364&longitude=-97.977"
                "&current=temperature_2m,relative_humidity_2m,apparent_temperature,wind_speed_10m,weather_code"
                "&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max"
                "&temperature_unit=fahrenheit&wind_speed_unit=mph&timezone=America%2FChicago"
            )
            with urllib.request.urlopen(w_url, timeout=6) as resp:
                w_data = _json.loads(resp.read().decode("utf-8", errors="replace"))
            cur = w_data.get("current") or {}
            daily = w_data.get("daily") or {}
            temp = cur.get("temperature_2m")
            feels = cur.get("apparent_temperature")
            wind = cur.get("wind_speed_10m")
            hum = cur.get("relative_humidity_2m")
            hi = (daily.get("temperature_2m_max") or [None])[0]
            lo = (daily.get("temperature_2m_min") or [None])[0]
            rain = (daily.get("precipitation_probability_max") or [None])[0]
            if temp is not None:
                msg = (
                    f"Right now in Lakeway, Texas, it is {round(float(temp))} degrees, "
                    f"feeling like {round(float(feels))} degrees, "
                    f"with {round(float(hum))}% humidity and winds around {round(float(wind))} miles per hour."
                )
                if hi is not None and lo is not None:
                    msg += f" Today's high is {round(float(hi))} and low is {round(float(lo))}"
                    msg += f", with a {int(rain)}% chance of rain." if rain is not None else "."
                return JSONResponse({"configured": True, "source": "open-meteo-lakeway", "reply": msg})
        except Exception as exc:
            return JSONResponse({"configured": True, "source": "weather-error", "reply": f"Weather lookup failed: {exc}"})

    now_str = _dt.datetime.now().strftime("%A, %B %d, %Y")
    system_hint = (
        f"Today is {now_str}. User location: Lakeway, Texas. "
        "Answer concisely in 2 to 4 clear, natural spoken sentences. "
        "Do not use markdown formatting, asterisks, bullet symbols, or URLs."
    )

    gemini_key = os.environ.get("GEMINI_API_KEY", "").strip()
    if gemini_key:
        gemini_model = os.environ.get("GEMINI_MODEL", "gemini-2.5-flash").strip()
        url = (
            f"https://generativelanguage.googleapis.com/v1beta/models/{gemini_model}:generateContent"
            f"?key={_parse.quote(gemini_key)}"
        )
        body = {
            "systemInstruction": {"parts": [{"text": system_hint}]},
            "contents": [{"parts": [{"text": prompt}]}],
            "tools": [{"google_search": {}}],
        }
        req = urllib.request.Request(
            url,
            data=_json.dumps(body).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=22) as resp:
                data = _json.loads(resp.read().decode("utf-8", errors="replace"))
                parts = data.get("candidates", [{}])[0].get("content", {}).get("parts", [])
                reply = "".join(p.get("text", "") for p in parts).strip()
                if reply:
                    return JSONResponse({"configured": True, "source": gemini_model + "+search", "reply": reply})
        except Exception:
            pass

    ollama_url = os.environ.get("OLLAMA_URL", "http://192.168.137.1:11434").strip()
    if ollama_url:
        parsed = _parse.urlparse(ollama_url)
        try:
            with socket.create_connection((parsed.hostname, parsed.port or 11434), timeout=1.5):
                pass
            model = os.environ.get("OLLAMA_MODEL", "qwen3.5:27b").strip()
            body = {
                "model": model,
                "prompt": f"{system_hint}\n\nQuestion: {prompt}",
                "stream": False,
                "think": False,
            }
            req = urllib.request.Request(
                ollama_url.rstrip("/") + "/api/generate",
                data=_json.dumps(body).encode("utf-8"),
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=25) as resp:
                data = _json.loads(resp.read().decode("utf-8", errors="replace"))
                reply = (data.get("response") or "").strip()
                if reply:
                    return JSONResponse({"configured": True, "source": model, "reply": reply})
        except Exception:
            pass

    return JSONResponse({"configured": False, "source": "clipboard", "reply": ""})
@app.post("/api/tts")
async def tts_speak(payload: dict):
    import json as _json
    import socket
    import urllib.request
    from urllib.parse import urlparse
    from fastapi.responses import Response

    text = str((payload or {}).get("text", "")).strip()
    if not text or len(text) > 1500:
        raise HTTPException(status_code=400, detail="Invalid TTS text")

    bluetts_url = os.environ.get("BLUETTS_URL", "http://192.168.137.1:8000").strip()
    if not bluetts_url:
        return Response(status_code=204)

    parsed = urlparse(bluetts_url)
    try:
        with socket.create_connection((parsed.hostname, parsed.port or 8000), timeout=1.0):
            pass
        req = urllib.request.Request(
            bluetts_url.rstrip("/") + "/v1/audio/speech",
            data=_json.dumps({"input": text, "voice": os.environ.get("BLUETTS_VOICE", "maya"), "response_format": "mp3"}).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=15) as resp:
            return Response(content=resp.read(), media_type="audio/mpeg")
    except Exception as exc:
        print("TTS_ERR:", repr(exc), flush=True)
        return Response(status_code=204)


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host="127.0.0.1", port=8000)