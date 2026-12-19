"""NVIDIA Magpie-Multilingual 357M TTS + WAV stitching for podcasts.

Uses ``nvidia/magpie_tts_multilingual_357m`` (NeMo TTS) running in the isolated
``.venv-magpie`` (Python 3.11) via a persistent singleton worker process
(``scripts/magpie_synth.py``) so the model and NeMo text-normalization grammars
load only once and stay warm in memory across episodes.

Built-in multilingual speakers (all speak German, English, and 10 other languages):
  0 = Aria (female), 1 = Jason (male), 2 = John (male), 3 = Leo (male), 4 = Sofia (female).
"""
from __future__ import annotations

import atexit
import collections
import contextlib
import io
import json
import logging
import math
import os
import re
import secrets
import shutil
import struct
import subprocess
import tempfile
import threading
import time
import wave
from collections.abc import Callable
from pathlib import Path
from typing import Any

import httpx

from . import config

log = logging.getLogger("news.tts")

_SYNTH_SCRIPT = config.BASE_DIR / "scripts" / "tts_local_worker.py"

# Official speaker_map from nvidia/magpie_tts_multilingual_357m (v2607).
SPEAKERS: dict[str, int] = {
    "Aria": 0,
    "Jason": 1,
    "John": 2,
    "Leo": 3,
    "Sofia": 4,
}
_SPEAKER_BY_IDX: dict[int, str] = {idx: name for name, idx in SPEAKERS.items()}
_SPEAKER_BY_LOW: dict[str, tuple[str, int]] = {name.lower(): (name, idx) for name, idx in SPEAKERS.items()}


def resolve_speaker(spec: str | int | None, default_name: str = "Leo") -> tuple[str, int]:
    """Resolve a speaker name or index (0..4) to ``(voice_name, speaker_index)``."""
    if isinstance(spec, int) and spec in _SPEAKER_BY_IDX:
        return _SPEAKER_BY_IDX[spec], spec
    raw = str(spec or "").strip()
    if raw.isdigit():
        idx = int(raw)
        if idx in _SPEAKER_BY_IDX:
            return _SPEAKER_BY_IDX[idx], idx
    if raw.lower() in _SPEAKER_BY_LOW:
        return _SPEAKER_BY_LOW[raw.lower()]
    if raw:
        return raw, SPEAKERS.get(default_name, 3)
    return default_name, SPEAKERS.get(default_name, 3)


def _local_worker_python() -> Path | None:
    if config.MAGPIE_PYTHON:
        p = Path(config.MAGPIE_PYTHON).expanduser()
        return p if p.is_file() else None
    for rel in (
        ".venv-tts/bin/python", ".venv-tts/Scripts/python.exe",
        ".venv-magpie/bin/python", ".venv-magpie/Scripts/python.exe",
    ):
        p = config.BASE_DIR / rel
        if p.is_file():
            return p
    return None


def _tts_url() -> str:
    return (config.TTS_URL or config.MAGPIE_URL or "").strip().rstrip("/")


def _tts_api_key() -> str:
    return (config.TTS_API_KEY or config.MAGPIE_API_KEY or "").strip()


_VOICE_LANG_PREFIX = re.compile(r"^([a-z]{2,3})\s*:\s*(.*)$", re.IGNORECASE)


def parse_voice_map(spec: str | None) -> dict[str, str]:
    """Parse either a single voice name (``'Annika'``) or per-language pairs (``'de:Annika,en:Alfie'``)."""
    raw = (spec or "").strip()
    if not raw:
        return {}
    parts = [p.strip() for p in raw.split(",") if p.strip()]
    out: dict[str, str] = {}
    has_lang = any(_VOICE_LANG_PREFIX.match(p) for p in parts)
    if not has_lang:
        return {"": raw}
    for p in parts:
        m = _VOICE_LANG_PREFIX.match(p)
        if m:
            val = m.group(2).strip()
            if val:
                out[m.group(1).lower()] = val
        elif p:
            out[""] = p
    return out


def pick_voice_for_lang(spec: str | None, lang: str = "") -> str:
    """Resolve the configured voice for ``lang`` (e.g. ``'de'`` or ``'en'``), falling back to default."""
    vmap = parse_voice_map(spec)
    if not vmap:
        return ""
    code = (lang or "").strip().lower().split("-")[0].split("_")[0]
    if code and code in vmap:
        return vmap[code]
    if "" in vmap:
        return vmap[""]
    return next(iter(vmap.values()), "")


def solo_speaker(lang: str = "") -> tuple[str, int]:
    spec = (
        pick_voice_for_lang(config.TTS_VOICE_SOLO, lang)
        or pick_voice_for_lang(config.TTS_VOICE_HOST1, lang)
        or pick_voice_for_lang(config.MAGPIE_VOICE_HOST1, lang)
    )
    return resolve_speaker(spec, "default")


def host1_speaker(lang: str = "") -> tuple[str, int]:
    spec = (
        pick_voice_for_lang(config.TTS_VOICE_HOST1, lang)
        or pick_voice_for_lang(config.MAGPIE_VOICE_HOST1, lang)
        or pick_voice_for_lang(config.TTS_VOICE_SOLO, lang)
    )
    return resolve_speaker(spec, "default")


def host2_speaker(lang: str = "") -> tuple[str, int]:
    spec = (
        pick_voice_for_lang(config.TTS_VOICE_HOST2, lang)
        or pick_voice_for_lang(config.MAGPIE_VOICE_HOST2, lang)
        or pick_voice_for_lang(config.TTS_VOICE_HOST1, lang)
        or pick_voice_for_lang(config.TTS_VOICE_SOLO, lang)
    )
    return resolve_speaker(spec, "default")


def parse_voices_payload(data: Any) -> list[dict[str, str]]:
    """Defensively parse ``GET <TTS_URL>/v1/audio/voices`` (list or ``{voices: [...]}``)."""
    raw_items: list[Any]
    if isinstance(data, list):
        raw_items = data
    elif isinstance(data, dict):
        v = data.get("voices")
        raw_items = v if isinstance(v, list) else (data.get("data") if isinstance(data.get("data"), list) else [])
    else:
        raw_items = []
    out: list[dict[str, str]] = []
    seen: set[str] = set()
    for item in raw_items:
        if isinstance(item, str):
            vid = item.strip()
            name = vid
            lang = ""
        elif isinstance(item, dict):
            vid = str(item.get("id") or item.get("name") or item.get("voice") or "").strip()
            name = str(item.get("name") or item.get("label") or vid).strip()
            raw_lang = (
                item.get("language")
                or item.get("lang")
                or item.get("locale")
                or item.get("lang_code")
                or item.get("language_code")
                or ""
            )
            if not raw_lang and isinstance(item.get("languages"), list):
                raw_lang = ",".join(str(x).strip() for x in item["languages"] if str(x).strip())
            lang = str(raw_lang).strip().lower()
        else:
            continue
        if not vid or vid.lower() in seen:
            continue
        seen.add(vid.lower())
        out.append({"id": vid, "name": name or vid, "language": lang})
    return out


def list_voices() -> dict[str, Any]:
    """Fetch available voices dynamically from ``GET <TTS_URL>/v1/audio/voices``."""
    base = _tts_url()
    if not base:
        return {"voices": [], "source": "unconfigured", "error": "NEWS_TTS_URL is not configured"}
    headers = {"Authorization": f"Bearer {_tts_api_key()}"} if _tts_api_key() else {}
    try:
        resp = httpx.get(f"{base}/v1/audio/voices", headers=headers, timeout=10.0, trust_env=False)
        resp.raise_for_status()
        voices = parse_voices_payload(resp.json())
        return {"voices": voices, "source": "remote", "error": ""}
    except Exception as e:
        log.warning("could not fetch TTS voices from %s/v1/audio/voices: %s", base, e)
        return {"voices": [], "source": "error", "error": f"{type(e).__name__}: {str(e)[:160]}"}


def preview_voice(voice: str, text: str, *, lang: str = "de") -> tuple[bytes, str]:
    """Synthesize a short preview clip for one voice via ``<TTS_URL>``; returns ``(bytes, media_type)``."""
    base = _tts_url()
    if not base:
        raise RuntimeError("NEWS_TTS_URL is not configured")
    clean_text = (text or "").strip()[:500]
    if not clean_text:
        raise ValueError("preview text must not be empty")
    clean_voice = (voice or "default").strip()[:120]
    headers = {"Authorization": f"Bearer {_tts_api_key()}"} if _tts_api_key() else {}
    with httpx.Client(base_url=base, headers=headers, timeout=min(120.0, config.TTS_TIMEOUT), trust_env=False) as client:
        # Try OpenAI-compatible /v1/audio/speech first, then legacy /tts.
        try:
            r = client.post(
                "/v1/audio/speech",
                json={"model": "phonon", "input": clean_text, "voice": clean_voice, "response_format": "wav"},
            )
            if r.is_success and r.content:
                ctype = (r.headers.get("content-type") or "audio/wav").split(";", 1)[0].strip()
                return r.content, ctype
        except httpx.HTTPError:
            pass
        r = client.post("/tts", json={"text": clean_text, "language": lang, "voice": clean_voice})
        r.raise_for_status()
        ctype = (r.headers.get("content-type") or "audio/wav").split(";", 1)[0].strip()
        return r.content, ctype


_remote_model_cache: dict[str, str] = {}


def _model_name(model: str) -> str:
    """Human-readable name from a model id, which may be an HF cache snapshot path."""
    if "models--" in model:  # e.g. .../models--gradium--phonon-40m-multilingual/snapshots/<hash>
        try:
            return model.split("models--", 1)[1].split("/snapshots/")[0].replace("--", "/")
        except IndexError:
            pass
    parts = [p for p in model.strip().strip("/").split("/") if p and len(p) > 8]
    return parts[-1] if parts else model


def _remote_model_label(base: str) -> str:
    """Model name reported by the remote server's /health; falls back to a generic label.

    Only a successful probe with a non-empty model is cached — a transient failure
    must not stick as "Remote TTS" until process restart.
    """
    cached = _remote_model_cache.get(base)
    if cached is not None:
        return cached
    try:
        resp = httpx.get(f"{base}/health", timeout=3.0, trust_env=False)
        model = str(resp.json().get("model") or "").strip()
        if model:
            label = _model_name(model)
            _remote_model_cache[base] = label
            return label
    except Exception:
        log.debug("remote TTS /health probe failed for %s", base)
    return "Remote TTS"


def resolve_backend(lang: str = "") -> tuple[str | None, str, str]:
    """Return ``(backend, voice_label, detail)`` for the configured TTS (remote HTTP or local worker)."""
    v1, _ = host1_speaker()
    v2, _ = host2_speaker()
    base = _tts_url()
    if base:
        return "http", v1, f"{_remote_model_label(base)} ({base}, {v1}+{v2})"
    py = _local_worker_python()
    if not py:
        return None, "", "Set NEWS_TTS_URL (remote TTS server, e.g. Phonon) or configure a local TTS worker"
    dev = (config.MAGPIE_DEVICE or "cpu").upper()
    return "local", v1, f"Local TTS ({dev}, {v1}+{v2})"


def status() -> dict[str, Any]:
    backend, voice, detail = resolve_backend()
    model = config.MAGPIE_MODEL
    base = _tts_url()
    if backend == "http":
        model = _remote_model_label(base)
    return {
        "configured": backend is not None,
        "backend": backend,
        "model": model,
        "voice": voice,
        "solo_voice": solo_speaker()[0],
        "host1_voice": host1_speaker()[0],
        "host2_voice": host2_speaker()[0],
        "voices": [v["id"] for v in list_voices()["voices"]] if base else (list(SPEAKERS.keys()) if backend == "local" else []),
        "device": config.MAGPIE_DEVICE,
        "detail": detail,
        "ffmpeg": shutil.which("ffmpeg") is not None,
    }


# --- Persistent singleton local TTS worker -----------------------------------
_worker_lock = threading.Lock()
_worker_proc: subprocess.Popen[str] | None = None
_worker_key: tuple[str, str, str, str] | None = None
_worker_stderr_tail: collections.deque[str] = collections.deque(maxlen=40)


def _drain_stderr(stream: Any, tail: collections.deque[str]) -> None:
    """Continuously drain child stderr so the OS pipe buffer can never fill and deadlock stdout."""
    try:
        for line in stream:
            s = line.rstrip()
            if s:
                tail.append(s)
    except Exception:
        pass


def _stderr_tail_text() -> str:
    return "\n".join(_worker_stderr_tail).strip()


def _kill_worker_unlocked() -> None:
    global _worker_proc, _worker_key
    proc = _worker_proc
    _worker_proc = None
    _worker_key = None
    if proc is None:
        return
    try:
        if proc.poll() is None:
            try:
                if proc.stdin and not proc.stdin.closed:
                    proc.stdin.write(json.dumps({"cmd": "quit"}) + "\n")
                    proc.stdin.flush()
                    proc.stdin.close()
            except OSError:
                pass
            try:
                proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                proc.terminate()
                try:
                    proc.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    proc.kill()
    except OSError:
        pass


def shutdown() -> None:
    """Terminate the persistent MagpieTTS worker if running."""
    with _worker_lock:
        _kill_worker_unlocked()


atexit.register(shutdown)


def _ensure_worker_unlocked(py: Path) -> subprocess.Popen[str]:
    """Start (or reuse) the persistent MagpieTTS worker process."""
    global _worker_proc, _worker_key
    key = (str(py), str(_SYNTH_SCRIPT), config.MAGPIE_MODEL, config.MAGPIE_DEVICE)
    if _worker_proc is not None and _worker_proc.poll() is None and _worker_key == key:
        return _worker_proc

    _kill_worker_unlocked()
    env = os.environ.copy()
    env["NEWS_MAGPIE_MODEL"] = config.MAGPIE_MODEL
    env["NEWS_MAGPIE_DEVICE"] = config.MAGPIE_DEVICE
    if config.MAGPIE_THREADS > 0:
        env["NEWS_MAGPIE_THREADS"] = str(config.MAGPIE_THREADS)
    if config.MAGPIE_DEVICE == "cpu":
        env["CUDA_VISIBLE_DEVICES"] = ""

    log.info("starting persistent local TTS worker (%s, device=%s)", config.MAGPIE_MODEL, config.MAGPIE_DEVICE)
    _worker_stderr_tail.clear()
    proc = subprocess.Popen(
        [str(py), str(_SYNTH_SCRIPT)],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        bufsize=1,
        env=env,
    )
    assert proc.stdout is not None and proc.stderr is not None
    threading.Thread(
        target=_drain_stderr, args=(proc.stderr, _worker_stderr_tail), name="tts-worker-stderr", daemon=True
    ).start()
    # Wait for the worker's {"event": "ready"} handshake (model + FST grammar load).
    ready_line = proc.stdout.readline()
    if not ready_line:
        proc.wait(timeout=5)
        err = _stderr_tail_text()
        raise RuntimeError(f"local TTS worker failed to start: {err[:400]}")
    try:
        ev = json.loads(ready_line)
    except json.JSONDecodeError as e:
        proc.terminate()
        err = _stderr_tail_text()
        raise RuntimeError(f"local TTS worker bad handshake ({ready_line[:120]!r}): {err[:300]}") from e
    if ev.get("event") != "ready":
        proc.terminate()
        raise RuntimeError(f"local TTS worker unexpected handshake: {ev}")

    _worker_proc = proc
    _worker_key = key
    return proc


def _synth_remote(
    chapters: list[dict[str, Any]],
    *,
    lang: str,
    on_progress: Callable[[int, int, str], None] | None,
    stop_event: threading.Event | None,
) -> tuple[list[dict[str, Any]], str]:
    base = _tts_url()
    headers = {"Authorization": f"Bearer {_tts_api_key()}"} if _tts_api_key() else {}
    solo_name, sp_solo = solo_speaker(lang)
    v1_name, sp1 = host1_speaker(lang)
    v2_name, sp2 = host2_speaker(lang)
    is_dialogue = any(
        isinstance(item, dict) and int(item.get("host") or 1) == 2
        for ch in chapters for item in (ch.get("chunks") or [])
    )
    if not is_dialogue:
        v1_name, sp1 = solo_name, sp_solo
    total = len(chapters)
    used_host2 = False
    out: list[dict[str, Any]] = []

    total_chunks = 0
    t0 = time.monotonic()

    with httpx.Client(base_url=base, headers=headers, timeout=config.TTS_TIMEOUT, trust_env=False) as client:
        for ci, ch in enumerate(chapters):
            if stop_event and stop_event.is_set():
                raise InterruptedError("cancelled")
            wavs: list[bytes] = []
            chunk_meta: list[dict[str, str]] = []
            for item in ch.get("chunks") or []:
                if stop_event and stop_event.is_set():
                    raise InterruptedError("cancelled")
                speaker = ""
                if isinstance(item, dict):
                    text = str(item.get("text") or "").strip()
                    host = int(item.get("host") or 1)
                    speaker = f"host{host}"
                    if item.get("speaker_index") is not None:
                        sp = int(item["speaker_index"])
                        voice_name = str(item.get("voice") or _SPEAKER_BY_IDX.get(sp) or (v2_name if host == 2 else v1_name))
                    else:
                        sp = sp2 if host == 2 else sp1
                        voice_name = str(item.get("voice") or (v2_name if host == 2 else v1_name))
                    if host == 2:
                        used_host2 = True
                else:
                    text = str(item or "").strip()
                    sp = sp1
                    voice_name = v1_name
                if not text:
                    continue
                payload = {"text": text, "language": lang, "speaker_index": sp, "voice": voice_name}
                last_err: Exception | None = None
                for attempt in range(3):
                    try:
                        r = client.post("/tts", json=payload)
                        r.raise_for_status()
                        wavs.append(r.content)
                        chunk_meta.append({"text": text, "speaker": speaker})
                        total_chunks += 1
                        last_err = None
                        break
                    except (httpx.TimeoutException, httpx.TransportError, httpx.HTTPStatusError) as exc:
                        if isinstance(exc, httpx.HTTPStatusError) and exc.response.status_code < 500:
                            raise
                        last_err = exc
                        if attempt < 2:
                            log.warning("remote TTS chunk retry %d/2 after %s", attempt + 1, exc)
                            time.sleep(1.0 * (attempt + 1))
                if last_err is not None:
                    raise last_err
            out.append({
                "title": ch["title"],
                "story_ids": list(ch.get("story_ids") or []),
                "stories": list(ch.get("stories") or []),
                "chunks": chunk_meta,
                "wavs": wavs,
            })
            if on_progress:
                on_progress(ci + 1, total, ch["title"])

    log.info("remote TTS synthesized %d chunks across %d chapters in %.1fs (%s)",
             total_chunks, total, time.monotonic() - t0, base)
    voice_used = f"{v1_name}+{v2_name}" if used_host2 else v1_name
    return out, voice_used


def synthesize_chapters(
    chapters: list[dict[str, Any]],
    *,
    lang: str = "de",
    on_progress: Callable[[int, int, str], None] | None = None,
    stop_event: threading.Event | None = None,
) -> tuple[list[dict[str, Any]], str]:
    """Synthesize all chapter chunks via remote MagpieTTS HTTP server or local persistent worker.

    Each input chapter has ``{"title": str, "story_ids": list[int], "chunks": list[str | dict]}``.
    Returns ``(chapters_with_wavs, voice_label)``.
    """
    backend, _voice, detail = resolve_backend(lang)
    if backend is None:
        raise RuntimeError(f"TTS is not configured: {detail}")
    if backend == "http":
        return _synth_remote(chapters, lang=lang, on_progress=on_progress, stop_event=stop_event)
    py = _local_worker_python()
    assert py is not None

    total = len(chapters)
    v1_name, sp1 = host1_speaker(lang)
    v2_name, sp2 = host2_speaker(lang)
    job_id = secrets.token_hex(6)

    with _worker_lock:
        if stop_event and stop_event.is_set():
            raise InterruptedError("cancelled")
        proc = _ensure_worker_unlocked(py)
        assert proc.stdin is not None and proc.stdout is not None and proc.stderr is not None

        with tempfile.TemporaryDirectory(prefix="magpie-") as tmp_dir:
            job: dict[str, Any] = {
                "job_id": job_id,
                "lang": lang,
                "speaker1": sp1,
                "speaker2": sp2,
                "voice1": v1_name,
                "voice2": v2_name,
                "out_dir": tmp_dir,
                "chapters": [{"title": c["title"], "chunks": list(c.get("chunks") or [])} for c in chapters],
            }

            done_watch = threading.Event()
            if stop_event is not None:
                def _watch() -> None:
                    while not done_watch.is_set():
                        if stop_event.is_set():
                            try:
                                proc.terminate()
                            except OSError:
                                pass
                            return
                        done_watch.wait(0.25)
                threading.Thread(target=_watch, name="tts-cancel", daemon=True).start()

            try:
                proc.stdin.write(json.dumps(job, ensure_ascii=False) + "\n")
                proc.stdin.flush()

                voice_used = v1_name
                results: dict[int, list[bytes]] = {}
                while True:
                    if stop_event and stop_event.is_set():
                        _kill_worker_unlocked()
                        raise InterruptedError("cancelled")
                    line = proc.stdout.readline()
                    if not line:
                        if stop_event and stop_event.is_set():
                            _kill_worker_unlocked()
                            raise InterruptedError("cancelled")
                        _kill_worker_unlocked()
                        err = _stderr_tail_text()
                        raise RuntimeError(f"local TTS worker exited unexpectedly: {err[:400]}")
                    line = line.strip()
                    if not line:
                        continue
                    ev = json.loads(line)
                    if ev.get("job_id") and ev["job_id"] != job_id:
                        continue
                    kind = ev.get("event")
                    if kind == "chapter":
                        ci = int(ev["index"])
                        voice_used = str(ev.get("voice") or voice_used)
                        results[ci] = [Path(f).read_bytes() for f in ev.get("files") or []]
                        if on_progress and 0 <= ci < total:
                            on_progress(ci + 1, total, chapters[ci]["title"])
                    elif kind == "done":
                        voice_used = str(ev.get("voice") or voice_used)
                        break
                    elif kind == "error":
                        raise RuntimeError(f"MagpieTTS synthesis error: {ev.get('error')}")
            except InterruptedError:
                _kill_worker_unlocked()
                raise
            except Exception:
                if proc.poll() is not None:
                    _kill_worker_unlocked()
                raise
            finally:
                done_watch.set()

            out = [
                {
                    "title": ch["title"],
                    "story_ids": list(ch.get("story_ids") or []),
                    "stories": list(ch.get("stories") or []),
                    "chunks": list(ch.get("chunks") or []),
                    "wavs": results.get(ci, []),
                }
                for ci, ch in enumerate(chapters)
            ]
            return out, voice_used


# --- WAV assembly & optional transcoding ------------------------------------
def _read_wav(data: bytes) -> tuple[tuple[int, int, int], bytes]:
    with wave.open(io.BytesIO(data), "rb") as wf:
        params = (wf.getnchannels(), wf.getsampwidth(), wf.getframerate())
        frames = wf.readframes(wf.getnframes())
    return params, frames


def _silence_frames(seconds: float, nchannels: int, sampwidth: int, framerate: int) -> bytes:
    count = max(0, int(round(seconds * framerate)))
    return b"\x00" * (count * nchannels * sampwidth)


def _chime_frames(nchannels: int, sampwidth: int, framerate: int) -> bytes:
    """Gentle two-note transition chime (G4 -> C5, 0.32s) for 16-bit PCM."""
    if sampwidth != 2:
        return b""
    out = bytearray()
    for freq, dur in ((392.0, 0.14), (523.25, 0.20)):
        n = int(framerate * dur)
        amp = 2600  # subtle (~8% of full scale)
        for i in range(n):
            t = i / framerate
            # Smooth attack/decay envelope to avoid clicks.
            env = math.sin(math.pi * i / max(1, n - 1)) ** 1.4
            sample = int(amp * env * math.sin(2.0 * math.pi * freq * t))
            packed = struct.pack("<h", max(-32767, min(32767, sample)))
            out.extend(packed * nchannels)
    return bytes(out)


def stitch_wav_segments(
    chapters: list[dict[str, Any]],
    out_wav: Path,
    *,
    paragraph_pause_s: float = 0.45,
    chapter_pause_s: float = 1.0,
    chime: bool = True,
) -> tuple[float, list[dict[str, Any]]]:
    """Stream synthesized chapter WAV chunks with pauses to ``out_wav`` and return ``(duration_sec, chapter_marks)``.

    Streaming frames directly avoids buffering full-episode PCM in RAM on long shows.
    Each item in ``chapters`` has ``{"title": str, "story_ids": list[int], "wavs": list[bytes]}``.
    """
    params: tuple[int, int, int] | None = None
    frame_bytes = 0
    framerate = 0
    para_gap = b""
    chapter_sep = b""
    marks: list[dict[str, Any]] = []
    cursor_frames = 0
    written_chapters = 0
    wf: wave.Wave_write | None = None

    try:
        with contextlib.ExitStack() as stack:
            for ch in chapters:
                raw_wavs = list(ch.get("wavs") or [])
                if not any(raw_wavs):
                    continue
                ch_chunks = list(ch.get("chunks") or [])
                ch_started = False
                start_sec = 0.0
                segments: list[dict[str, Any]] = []
                for idx, raw in enumerate(raw_wavs):
                    if not raw:
                        continue
                    p, frames = _read_wav(raw)
                    if params is None:
                        params = p
                        nchannels, sampwidth, framerate = params
                        frame_bytes = nchannels * sampwidth
                        para_gap = _silence_frames(paragraph_pause_s, nchannels, sampwidth, framerate)
                        pre_chime = _silence_frames(chapter_pause_s * 0.45, nchannels, sampwidth, framerate)
                        post_chime = _silence_frames(chapter_pause_s * 0.55, nchannels, sampwidth, framerate)
                        chime_pcm = _chime_frames(nchannels, sampwidth, framerate) if chime else b""
                        chapter_sep = pre_chime + chime_pcm + post_chime
                        out_wav.parent.mkdir(parents=True, exist_ok=True)
                        wf = stack.enter_context(wave.open(str(out_wav), "wb"))
                        wf.setnchannels(nchannels)
                        wf.setsampwidth(sampwidth)
                        wf.setframerate(framerate)
                    elif p != params:
                        raise RuntimeError(f"inconsistent TTS WAV format: {p} != {params}")

                    assert wf is not None
                    if not ch_started:
                        if written_chapters > 0 and chapter_sep:
                            wf.writeframes(chapter_sep)
                            cursor_frames += len(chapter_sep) // frame_bytes
                        start_sec = round(cursor_frames / framerate, 1)
                        ch_started = True
                    elif para_gap:
                        wf.writeframes(para_gap)
                        cursor_frames += len(para_gap) // frame_bytes

                    seg_start = round(cursor_frames / framerate, 2)
                    wf.writeframes(frames)
                    cursor_frames += len(frames) // frame_bytes
                    seg_end = round(cursor_frames / framerate, 2)

                    meta = ch_chunks[idx] if idx < len(ch_chunks) else None
                    if isinstance(meta, dict):
                        seg_text = str(meta.get("text") or "").strip()
                        raw_sp = meta.get("speaker")
                        if raw_sp:
                            seg_speaker = str(raw_sp)
                        elif meta.get("host") in (1, 2):
                            seg_speaker = f"host{int(meta['host'])}"
                        else:
                            seg_speaker = ""
                    else:
                        seg_text = str(meta or "").strip()
                        seg_speaker = ""
                    segments.append({
                        "start_sec": seg_start,
                        "end_sec": seg_end,
                        "speaker": seg_speaker,
                        "text": seg_text,
                    })

                if ch_started:
                    written_chapters += 1
                    marks.append({
                        "title": ch["title"],
                        "start_sec": start_sec,
                        "end_sec": round(cursor_frames / framerate, 1),
                        "story_ids": list(ch.get("story_ids") or []),
                        "stories": list(ch.get("stories") or []),
                        "segments": segments,
                    })
    except Exception:
        out_wav.unlink(missing_ok=True)
        raise

    if params is None:
        raise RuntimeError("TTS produced no audio frames")

    return round(cursor_frames / framerate, 1), marks


def encode_audio(
    wav_path: Path,
    fmt: str | None = None,
    *,
    cover_path: Path | None = None,
    title: str | None = None,
    artist: str = "NewsCompact",
) -> tuple[Path, str]:
    """Optionally transcode ``wav_path`` to mp3/opus via ffmpeg (with optional ID3 cover art); falls back to wav."""
    target = (fmt or config.PODCAST_FORMAT or "auto").lower()
    ffmpeg = shutil.which("ffmpeg")
    if target == "wav" or not ffmpeg:
        return wav_path, "audio/wav"

    if target == "opus":
        out = wav_path.with_suffix(".ogg")
        cmd = [ffmpeg, "-y", "-loglevel", "error", "-i", str(wav_path), "-c:a", "libopus", "-b:a", "64k"]
        if title:
            cmd += ["-metadata", f"title={title}"]
        if artist:
            cmd += ["-metadata", f"artist={artist}", "-metadata", "album=NewsCompact Podcast"]
        cmd.append(str(out))
        mime = "audio/ogg"
    else:
        out = wav_path.with_suffix(".mp3")
        has_cover = bool(cover_path and cover_path.is_file())
        cmd = [ffmpeg, "-y", "-loglevel", "error", "-i", str(wav_path)]
        if has_cover:
            cmd += ["-i", str(cover_path), "-map", "0:a", "-map", "1:v"]
        cmd += ["-c:a", "libmp3lame", "-q:a", "4"]
        if has_cover:
            cmd += [
                "-c:v", "mjpeg", "-q:v", "3",
                "-disposition:v", "attached_pic",
                "-metadata:s:v", "title=Album cover",
                "-metadata:s:v", "comment=Cover (front)",
            ]
        cmd += ["-id3v2_version", "3"]
        if title:
            cmd += ["-metadata", f"title={title}"]
        if artist:
            cmd += ["-metadata", f"artist={artist}", "-metadata", "album=NewsCompact Podcast"]
        cmd.append(str(out))
        mime = "audio/mpeg"

    proc = subprocess.run(cmd, capture_output=True, timeout=300, check=False)
    if proc.returncode != 0 or not out.is_file():
        log.warning("ffmpeg transcode failed (%s), keeping WAV: %s",
                    proc.returncode, proc.stderr.decode("utf-8", errors="replace").strip()[:200])
        out.unlink(missing_ok=True)
        return wav_path, "audio/wav"

    wav_path.unlink(missing_ok=True)
    return out, mime
