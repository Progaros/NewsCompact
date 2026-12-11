#!/usr/bin/env python3
"""Universal offline CPU TTS server (Gradium Phonon 40M Multilingual).

Endpoints:
- NewsCompact:   GET /health, POST /tts
- OpenAI / OWUI: GET /v1/models, GET /v1/audio/voices, POST /v1/audio/speech

Remaining migration TODO (NVIDIA MagpieTTS -> Gradium Phonon 40M):
- [ ] setup_phonon_server.sh anlegen (uv + ptts/fastapi/uvicorn/numpy, Voices-Download, systemd-Unit).
- [ ] Alte Magpie-Skripte nach Abschluss entfernen (magpie_server.py, setup_magpie*.sh, magpie_synth.py).
- [ ] UI-Labels & dynamische Stimmenliste ueber GET /health bzw. GET /v1/audio/voices anbinden.
"""
from __future__ import annotations
import io
import json
import os
import re
import secrets
import threading
import wave
from contextlib import asynccontextmanager
from pathlib import Path

import numpy as np
import ptts
from fastapi import FastAPI, Header, HTTPException
from fastapi.responses import Response
from pydantic import BaseModel, Field

MODEL_ID = os.environ.get("PHONON_MODEL", "hf://gradium/phonon-40m-multilingual")
HOST = os.environ.get("TTS_HOST", os.environ.get("MAGPIE_HOST", "127.0.0.1"))
PORT = int(os.environ.get("TTS_PORT", os.environ.get("MAGPIE_PORT", "8880")))
API_KEY = os.environ.get("TTS_API_KEY", os.environ.get("MAGPIE_API_KEY", "")).strip()
ALLOW_NO_AUTH = os.environ.get("TTS_ALLOW_NO_AUTH", os.environ.get("MAGPIE_ALLOW_NO_AUTH", "0")) == "1"

if HOST not in ("127.0.0.1", "::1", "localhost") and not API_KEY and not ALLOW_NO_AUTH:
    raise SystemExit(
        f"Refusing to bind to {HOST!r} without TTS_API_KEY / MAGPIE_API_KEY (or TTS_ALLOW_NO_AUTH=1)."
    )

SUPPORTED_LANGS = frozenset({"de", "en", "fr", "es", "pt"})
DEFAULT_VOICE_BY_LANG = {"de": "Henrik", "en": "Easton"}
VOICE_BY_LANG_GENDER: dict[str, dict[str, str]] = {
    "de": {
        "male": os.environ.get("PHONON_VOICE_DE_MALE", "Henrik"),
        "female": os.environ.get("PHONON_VOICE_DE_FEMALE", "Nele"),
    },
    "en": {
        "male": os.environ.get("PHONON_VOICE_EN_MALE", "Easton"),
        "female": os.environ.get("PHONON_VOICE_EN_FEMALE", ""),
    },
}
LEGACY_SPEAKER_GENDER = {0: "female", 1: "male", 2: "male", 3: "male", 4: "female"}
LEGACY_NAME_GENDER = {
    "aria": "female", "jason": "male", "john": "male", "leo": "male", "sofia": "female",
    "alloy": "male", "echo": "male", "onyx": "male",
    "nova": "female", "shimmer": "female", "fable": "male",
}
MAX_SENTENCE_CHARS = 220
SENTENCE_PAUSE_SEC = 0.25

_tts: ptts.TTS | None = None
_sample_rate = 24000
_voice_langs: dict[str, str] = {}
_infer_lock = threading.Lock()


def _check_auth(authorization: str | None) -> None:
    if not API_KEY:
        return
    expected = f"Bearer {API_KEY}".encode("utf-8")
    provided = (authorization or "").strip().encode("utf-8")
    if not authorization or not secrets.compare_digest(provided, expected):
        raise HTTPException(401, "unauthorized")


def _split_sentences(text: str, max_chars: int = MAX_SENTENCE_CHARS) -> list[str]:
    cleaned = " ".join((text or "").split()).strip()
    if not cleaned:
        return []
    raw_sents = [s.strip() for s in re.split(r"(?<!\d)(?<=[.!?])\s+", cleaned) if s.strip()]
    out: list[str] = []

    def _emit_bounded(s: str) -> None:
        if len(s) <= max_chars:
            out.append(s)
            return
        words, buf = s.split(), ""
        for w in words:
            if buf and len(buf) + 1 + len(w) > max_chars:
                out.append(buf)
                buf = w
            else:
                buf = f"{buf} {w}".strip() if buf else w
        if buf:
            out.append(buf)

    for sent in raw_sents:
        if len(sent) <= max_chars:
            out.append(sent)
            continue
        parts = re.split(r"(?<=[,;:])\s+", sent)
        cur = ""
        for p in parts:
            if cur and len(cur) + 1 + len(p) > max_chars:
                _emit_bounded(cur)
                cur = p
            else:
                cur = f"{cur} {p}".strip() if cur else p
        if cur:
            _emit_bounded(cur)
    return out


def _normalize_lang(lang: str | None, voice: str) -> str:
    if lang:
        c = lang.strip().lower().split("-")[0].split("_")[0]
        if c in SUPPORTED_LANGS:
            return c
    return _voice_langs.get(voice, "de")


def _pick_voice_for_lang(lang: str, gender: str) -> str:
    """Pick a native-accent voice for ``(lang, gender)`` so English never falls back to German Nele."""
    code = (lang or "de").strip().lower().split("-")[0].split("_")[0]
    by_gender = VOICE_BY_LANG_GENDER.get(code)
    if by_gender:
        preferred = (by_gender.get(gender) or "").strip()
        if preferred:
            return preferred
        loaded = list(_tts.voices) if _tts else list(_voice_langs.keys())
        male_default = by_gender.get("male") or DEFAULT_VOICE_BY_LANG.get(code, "")
        for v in loaded:
            if _voice_langs.get(v) == code and v.lower() != male_default.lower():
                return v
        if male_default:
            return male_default
    return DEFAULT_VOICE_BY_LANG.get(code, "Henrik")


def _resolve_voice(speaker_index: int | None, voice: str | None, lang: str | None) -> str:
    code = (lang or "").strip().lower().split("-")[0].split("_")[0]
    if voice:
        v = voice.strip()
        if v.isdigit() and int(v) in LEGACY_SPEAKER_GENDER:
            return _pick_voice_for_lang(code or "de", LEGACY_SPEAKER_GENDER[int(v)])
        if v.lower() in LEGACY_NAME_GENDER:
            target_lang = code or ("en" if v.lower() == "fable" else "de")
            return _pick_voice_for_lang(target_lang, LEGACY_NAME_GENDER[v.lower()])
        if _tts:
            for loaded in _tts.voices:
                if loaded.lower() == v.lower():
                    return loaded
        return v
    if speaker_index is not None and speaker_index in LEGACY_SPEAKER_GENDER:
        return _pick_voice_for_lang(code or "de", LEGACY_SPEAKER_GENDER[speaker_index])
    return _pick_voice_for_lang(code or "de", "male")


def _pcm_bytes(samples: np.ndarray) -> bytes:
    arr = np.clip(np.asarray(samples, dtype=np.float32), -1.0, 1.0)
    return (arr * 32767.0).astype("<i2").tobytes()


def _wav_bytes(samples: np.ndarray, sample_rate: int) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(int(sample_rate))
        wf.writeframes(_pcm_bytes(samples))
    return buf.getvalue()


def _synth(text: str, lang: str, voice: str) -> np.ndarray:
    if _tts is None:
        raise HTTPException(503, "model not loaded yet")
    pieces = _split_sentences(text)
    if not pieces:
        raise HTTPException(422, "empty text")
    gap = np.zeros(int(_sample_rate * SENTENCE_PAUSE_SEC), dtype=np.float32)
    wavs: list[np.ndarray] = []
    with _infer_lock:
        for piece in pieces:
            normalized = ptts.normalize(piece, lang=lang)
            wav = np.asarray(_tts.synth(normalized, voice=voice), dtype=np.float32).squeeze()
            if wav.size:
                if wavs:
                    wavs.append(gap)
                wavs.append(wav)
    if not wavs:
        raise HTTPException(500, "model produced no audio")
    return np.concatenate(wavs)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    global _tts, _sample_rate, _voice_langs
    print(f"Loading {MODEL_ID}…", flush=True)
    _tts = ptts.TTS(MODEL_ID, lang="none")
    voices_dir = Path(__file__).resolve().parent / "voices"
    meta_file = voices_dir / "voices_meta.json"
    if meta_file.is_file():
        _voice_langs = json.loads(meta_file.read_text())
    if voices_dir.is_dir():
        for vf in sorted(voices_dir.glob("*.safetensors")):
            _tts.add_voice(vf.stem, str(vf))
    _sample_rate = int(_tts.sample_rate)
    print(f"Phonon TTS ready on http://{HOST}:{PORT} (sr={_sample_rate}, voices={len(_tts.voices)})", flush=True)
    yield


app = FastAPI(title="Phonon 40M Universal TTS Service", lifespan=lifespan)


class TTSRequest(BaseModel):
    text: str = Field(min_length=1, max_length=8000)
    language: str | None = None
    speaker_index: int | None = Field(None, ge=0, le=4)
    voice: str | None = None


class OpenAISpeechRequest(BaseModel):
    model: str = "phonon-40m-multilingual"
    input: str = Field(min_length=1, max_length=8000)
    voice: str = "Henrik"
    response_format: str = "wav"
    language: str | None = None


@app.get("/health")
def health():
    return {
        "ok": _tts is not None,
        "model": MODEL_ID,
        "device": "cpu",
        "sample_rate": _sample_rate,
        "voices": list(_tts.voices) if _tts else [],
    }


@app.get("/v1/models")
def list_models():
    return {
        "object": "list",
        "data": [{"id": "phonon-40m-multilingual", "object": "model", "owned_by": "gradium"}],
    }


@app.get("/v1/audio/voices")
def list_voices():
    return {"voices": list(_tts.voices) if _tts else [], "languages": _voice_langs}


@app.post("/tts")
def synthesize_legacy(req: TTSRequest, authorization: str | None = Header(default=None)):
    _check_auth(authorization)
    voice = _resolve_voice(req.speaker_index, req.voice, req.language)
    lang = _normalize_lang(req.language, voice)
    audio = _synth(req.text, lang, voice)
    return Response(content=_wav_bytes(audio, _sample_rate), media_type="audio/wav")


@app.post("/v1/audio/speech")
def synthesize_openai(req: OpenAISpeechRequest, authorization: str | None = Header(default=None)):
    _check_auth(authorization)
    voice = _resolve_voice(None, req.voice, req.language)
    lang = _normalize_lang(req.language, voice)
    audio = _synth(req.input, lang, voice)
    fmt = req.response_format.lower()
    if fmt == "pcm":
        return Response(content=_pcm_bytes(audio), media_type="audio/pcm")
    return Response(content=_wav_bytes(audio, _sample_rate), media_type="audio/wav")


if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host=HOST, port=PORT)
