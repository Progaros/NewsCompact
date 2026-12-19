"""LLM / embedding HTTP client (pooled connections).

Two backends, chosen per base URL:

- OpenAI-compatible (``NEWS_LLM_BASE_URL`` / ``NEWS_EMBED_BASE_URL``, ending in /v1): llama.cpp
  (``llama serve`` / ``llama-server``), vLLM, hosted APIs. /chat/completions with
  ``response_format: json_schema`` (+ ``NEWS_LLM_STRUCTURED_EXTRA``) for structured calls,
  /embeddings for embeddings, optional Bearer key.
- Ollama native (when ``NEWS_LLM_BASE_URL`` / ``NEWS_EMBED_BASE_URL`` are unset, via
  ``OLLAMA_BASE_URL``): embeddings via /api/embed, free-form chat via /v1/chat/completions,
  schema-constrained chat via /api/chat with ``format`` + ``think: false``.
"""
from __future__ import annotations

import json
import logging
import re
import secrets
import threading
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from typing import Any

import httpx

from . import config, db

log = logging.getLogger("news.llm")
_clients: dict[tuple[str, str], httpx.Client] = {}
_client_lock = threading.Lock()
_ctx_cache: dict[tuple[str, str], tuple[float, int | None]] = {}
_ctx_lock = threading.Lock()
_CTX_CACHE_TTL = 300.0
_stats = threading.local()
_STAT_KEYS = ("load_duration", "prompt_eval_count", "prompt_eval_duration", "eval_count", "eval_duration")

# Interactive GPU fast-lane: user-facing chat/brief calls preempt background pipeline steps.
_priority_cond = threading.Condition()
_interactive_inflight = 0
_lane = threading.local()
_BACKGROUND_ROLES = frozenset({"harness", "verify", "story", "analysis", "translation"})


def wrap_untrusted(prefix: str, content: str) -> tuple[str, str]:
    """Wrap untrusted text in a randomized XML-like delimiter to strengthen prompt boundaries."""
    tag = f"{prefix}_{secrets.token_hex(6)}"
    safe = (content or "").replace(tag, "")
    return tag, f"<{tag}>\n{safe}\n</{tag}>"


def interactive_active() -> bool:
    """True while at least one interactive user LLM request (chat/brief) is active."""
    with _priority_cond:
        return _interactive_inflight > 0


@contextmanager
def interactive_lane() -> Iterator[None]:
    """Mark this thread as running an interactive user LLM request (re-entrant)."""
    global _interactive_inflight
    depth = getattr(_lane, "depth", 0)
    _lane.depth = depth + 1
    if depth == 0:
        with _priority_cond:
            _interactive_inflight += 1
    try:
        yield
    finally:
        _lane.depth = depth
        if depth == 0:
            with _priority_cond:
                _interactive_inflight = max(0, _interactive_inflight - 1)
                if _interactive_inflight == 0:
                    _priority_cond.notify_all()


def yield_for_interactive(timeout: float | None = None) -> float:
    """Pause background GPU work while interactive user requests are active.

    Returns seconds waited (0.0 when no interactive work is running or this thread is
    itself on the interactive lane).
    """
    if getattr(_lane, "depth", 0) > 0:
        return 0.0
    wait_cap = config.GPU_PRIORITY_YIELD_SECONDS if timeout is None else timeout
    if wait_cap <= 0:
        return 0.0
    t0 = time.monotonic()
    with _priority_cond:
        if _interactive_inflight <= 0:
            return 0.0
        deadline = t0 + wait_cap
        while _interactive_inflight > 0:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            _priority_cond.wait(timeout=remaining)
    waited = time.monotonic() - t0
    if waited >= 0.05:
        log.debug("background LLM yielded %.2fs for interactive request", waited)
    return waited


def _client(base_url: str, api_key: str) -> httpx.Client:
    with _client_lock:
        c = _clients.get((base_url, api_key))
        if c is None:
            headers = {"Authorization": f"Bearer {api_key}"} if api_key else {}
            # trust_env=False: the model server is usually a LAN host; an http(s)_proxy env var must not reroute it.
            c = _clients[(base_url, api_key)] = httpx.Client(
                base_url=base_url, headers=headers, timeout=config.LLM_TIMEOUT, trust_env=False)
        return c


def close_clients() -> None:
    """Close all pooled LLM/embedding HTTP clients on shutdown."""
    with _client_lock:
        clients = list(_clients.values())
        _clients.clear()
    for c in clients:
        try:
            c.close()
        except Exception:
            pass


def _post_with_transient_retry(
    client: httpx.Client,
    path: str,
    *,
    json: dict[str, Any],
    timeout: float | object = httpx.USE_CLIENT_DEFAULT,
    attempts: int = 2,
) -> httpx.Response:
    """Retry brief 429/502/503/504 hiccups (e.g. model swap) without retrying long timeouts."""
    for attempt in range(attempts):
        r = client.post(path, json=json, timeout=timeout)
        if getattr(r, "status_code", 200) in (429, 502, 503, 504) and attempt + 1 < attempts:
            time.sleep(0.5 * (attempt + 1))
            continue
        _raise_for_status(r)
        return r
    raise ServerUnavailableError("LLM server unavailable after retries")


def _openai() -> bool:
    return bool(config.LLM_BASE_URL)


def _http() -> httpx.Client:
    """Client for LLM calls."""
    if _openai():
        return _client(config.LLM_BASE_URL, config.LLM_API_KEY)
    return _client(config.OLLAMA_BASE_URL, "")


def _embed_http() -> httpx.Client:
    if config.EMBED_BASE_URL:
        return _client(config.EMBED_BASE_URL, config.EMBED_API_KEY)
    return _client(config.OLLAMA_BASE_URL, "")


def _chat_path() -> str:
    return "/chat/completions" if _openai() else "/v1/chat/completions"


def endpoint() -> str:
    """Where LLM calls go (for logs)."""
    return config.LLM_BASE_URL or config.OLLAMA_BASE_URL


def _keep_alive(payload: dict[str, Any]) -> dict[str, Any]:
    if config.LLM_KEEP_ALIVE:
        payload["keep_alive"] = config.LLM_KEEP_ALIVE
    return payload


class ServerUnavailableError(httpx.ConnectError):
    """Raised when the LLM server returns 502/503/504 (e.g. llama.cpp loading/swapping a model)."""


# Errors meaning "the model server is unreachable or temporarily loading" (as opposed to a bad/slow answer).
UNAVAILABLE_ERRORS = (httpx.ConnectError, httpx.ConnectTimeout, httpx.RemoteProtocolError, ServerUnavailableError)
_UNAVAILABLE_STATUSES = (502, 503, 504)


def _raise_for_status(r: httpx.Response) -> None:
    status = getattr(r, "status_code", 200)
    if status in _UNAVAILABLE_STATUSES:
        raise ServerUnavailableError(f"LLM server unavailable (HTTP {status}) at {getattr(r, 'url', '')}")
    if status >= 400:
        try:
            body = (r.text or "").strip().replace("\n", " ")[:500]
        except Exception:
            body = ""
        url = re.sub(r"([?&](?:token|key|api_key|secret)=)[^&\s'\"]+", r"\1<redacted>",
                     str(getattr(r, "url", "")), flags=re.I)
        log.warning("LLM HTTP %s from %s: %s", status, url, body or "<empty body>")
    r.raise_for_status()


def _reachable(c: httpx.Client, openai: bool) -> bool:
    # OpenAI-compatible servers and routers may not serve /models; any non-5xx answer means "up".
    try:
        r = c.get("/models" if openai else "/api/version", timeout=5)
    except httpx.HTTPError:
        return False
    return r.status_code < 500 if openai else r.is_success


def available() -> bool:
    if not _reachable(_http(), _openai()):
        return False
    if _embed_http() is _http():
        return True
    return _reachable(_embed_http(), bool(config.EMBED_BASE_URL))


def _positive_int(val: Any) -> int | None:
    try:
        n = int(val)
    except (TypeError, ValueError):
        return None
    return n if n > 0 else None


def _probe_context_window(model: str) -> int | None:
    """Query the configured LLM server for the active model's context size in tokens."""
    if _openai():
        base = config.LLM_BASE_URL.rstrip("/")
        root = base[:-3] if base.endswith("/v1") else base
        headers = {"Authorization": f"Bearer {config.LLM_API_KEY}"} if config.LLM_API_KEY else {}
        # 1) llama.cpp /props (returns exact per-slot n_ctx in default_generation_settings)
        try:
            root_client = _client(root, config.LLM_API_KEY)
            probes = [("/props", {"model": model}), ("/props", None)] if model else [("/props", None)]
            for path, qparams in probes:
                r = root_client.get(path, params=qparams, headers=headers, timeout=5)
                if r.is_success:
                    data = r.json()
                    if isinstance(data, dict):
                        n = (_positive_int((data.get("default_generation_settings") or {}).get("n_ctx"))
                             or _positive_int(data.get("n_ctx")))
                        if n:
                            return n
                    break
        except (httpx.HTTPError, ValueError):
            pass
        # 2) OpenAI-compatible /models (llama.cpp meta.n_ctx_train, vLLM max_model_len, etc.)
        try:
            r = _http().get("/models", timeout=5)
            if r.is_success:
                items = (r.json() or {}).get("data") or []
                match = next((m for m in items if isinstance(m, dict) and m.get("id") == model), None)
                if match is None and items and isinstance(items[0], dict):
                    match = items[0]
                if isinstance(match, dict):
                    meta = match.get("meta") if isinstance(match.get("meta"), dict) else {}
                    for cand in (match.get("n_ctx"), match.get("max_model_len"),
                                 match.get("context_length"), meta.get("n_ctx_train")):
                        n = _positive_int(cand)
                        if n:
                            return n
        except (httpx.HTTPError, ValueError):
            pass
        return None

    # Ollama native: POST /api/show
    try:
        r = _http().post("/api/show", json={"name": model}, timeout=5)
        if r.is_success:
            data = r.json() or {}
            params = str(data.get("parameters") or "")
            m = re.search(r"\bnum_ctx\s+(\d+)", params)
            if m:
                n = _positive_int(m.group(1))
                if n:
                    return n
            info = data.get("model_info") or {}
            if isinstance(info, dict):
                for k, v in info.items():
                    if str(k).endswith(".context_length"):
                        n = _positive_int(v)
                        if n:
                            return n
    except (httpx.HTTPError, ValueError):
        pass
    return None


def context_window(model: str | None = None) -> int | None:
    """Cached model context window in tokens (auto-queried from llama.cpp / Ollama)."""
    m = model or config.CHAT_MODEL
    key = (endpoint(), m)
    now = time.monotonic()
    with _ctx_lock:
        hit = _ctx_cache.get(key)
        if hit and now - hit[0] < _CTX_CACHE_TTL:
            return hit[1]
    n_ctx = _probe_context_window(m)
    with _ctx_lock:
        prev = _ctx_cache.get(key)
        _ctx_cache[key] = (now, n_ctx)
    if n_ctx and (prev is None or prev[1] != n_ctx):
        log.info("detected model context window for %s: %d tokens", m, n_ctx)
    return n_ctx


def context_budget_chars(model: str | None = None, *, reserve_tokens: int = 4096) -> int:
    """Safe input character budget for Prompt 2, scaled to the live model's context window.

    Uses 2.5 chars/token after reserving ``reserve_tokens`` for system prompt + output so
    even dense German/JSON payloads stay well inside ``n_ctx``. When ``NEWS_CONTEXT_BUDGET_CHARS``
    is set (> 0), it acts as an upper cap.
    """
    cap = config.CONTEXT_BUDGET_CHARS
    n_ctx = context_window(model)
    if n_ctx is not None:
        usable = max(1024, n_ctx - max(reserve_tokens, int(n_ctx * 0.10)))
        safe_chars = max(4_000, int(usable * 2.5))
        return min(cap, safe_chars) if cap > 0 else safe_chars
    return cap if cap > 0 else config.CONTEXT_BUDGET_FALLBACK_CHARS


# --- embeddings ------------------------------------------------------------
def embed_texts(texts: list[str], *, timeout: float | None = None,
                model: str | None = None) -> list[list[float]]:
    if not texts:
        return []
    model = model or config.EMBED_MODEL
    timeout_arg = timeout if timeout is not None else httpx.USE_CLIENT_DEFAULT
    if config.EMBED_BASE_URL:
        r = _post_with_transient_retry(
            _embed_http(), "/embeddings", json={"model": model, "input": texts}, timeout=timeout_arg,
        )
        body = r.json()
        out = [d["embedding"] for d in sorted(body.get("data") or [], key=lambda d: d.get("index", 0))]
        usage = body.get("usage") or {}
        record_usage(model, "embedding",
                     in_tokens=usage.get("prompt_tokens") or usage.get("total_tokens") or 0)
    else:
        r = _post_with_transient_retry(
            _embed_http(), "/api/embed", json=_keep_alive({"model": model, "input": texts}), timeout=timeout_arg,
        )
        body = r.json()
        out = body.get("embeddings", [])
        record_usage(model, "embedding", in_tokens=body.get("prompt_eval_count") or 0)
    if len(out) != len(texts):
        raise RuntimeError(f"embed count mismatch: got {len(out)} for {len(texts)} inputs")
    return out


def embed_one(text: str) -> list[float]:
    return embed_texts([text])[0]


def record_usage(model: str, role: str, *, in_tokens: int = 0, out_tokens: int = 0,
                 calls: int = 1, day: str | None = None) -> str | None:
    """Fold one model call's tokens into ModelTokenStats (role: harness | verify | story | chat | brief | embedding).

    The model name is snapshotted at call time, so later config changes don't re-bucket
    history. Never raises: token accounting must not break the pipeline. Returns the
    day bucket used (``None`` when the call was dropped).
    """
    if not model or role not in ("harness", "verify", "story", "chat", "brief", "podcast", "analysis", "translation", "embedding"):
        return None
    in_tokens = max(0, int(in_tokens or 0))
    out_tokens = max(0, int(out_tokens or 0))
    calls = max(0, int(calls or 0))
    if not in_tokens and not out_tokens:
        return None
    day = day or db.utcnow()[:10]
    try:
        with db.get_conn() as conn:
            conn.execute(
                "INSERT INTO ModelTokenStats (model, role, day, calls, in_tokens, out_tokens) VALUES (?, ?, ?, ?, ?, ?) "
                "ON CONFLICT (model, role, day) DO UPDATE SET calls = calls + excluded.calls, "
                "in_tokens = in_tokens + excluded.in_tokens, out_tokens = out_tokens + excluded.out_tokens",
                (model, role, day, calls, in_tokens, out_tokens))
        return day
    except Exception:
        log.exception("recording model usage for %s (%s) failed", model, role)
        return None


def strip_thinking(text: str) -> str:
    """Remove inline ``<think>…</think>`` blocks (and any truncated trailing ``<think>``)."""
    if not text:
        return ""
    s = re.sub(r"<think>.*?</think>", "", text, flags=re.DOTALL)
    s = re.sub(r"<think>.*$", "", s, flags=re.DOTALL)
    return s.strip()


# --- free-form chat --------------------------------------------------------
def chat(messages: list[dict[str, Any]], *, temperature: float = 0.2,
         max_tokens: int | None = None, model: str | None = None, role: str = "chat",
         think: bool = True) -> str:
    payload: dict[str, Any] = {
        "model": model or config.CHAT_MODEL,
        "messages": messages,
        "stream": False,
        "temperature": temperature,
    }
    if max_tokens:
        payload["max_tokens"] = max_tokens
    if not think:
        if _openai():
            payload.update(config.LLM_STRUCTURED_EXTRA)
        else:
            payload["think"] = False
    is_interactive = role in ("chat", "brief")
    ctx = interactive_lane() if is_interactive else None
    if ctx is not None:
        ctx.__enter__()
    elif role in _BACKGROUND_ROLES:
        yield_for_interactive()
    try:
        for attempt in range(3):
            try:
                r = _http().post(_chat_path(), json=payload)
                _raise_for_status(r)
                body = r.json()
                usage = body.get("usage") or {}
                record_usage(model or config.CHAT_MODEL, role,
                             in_tokens=usage.get("prompt_tokens") or body.get("prompt_eval_count") or 0,
                             out_tokens=usage.get("completion_tokens") or body.get("eval_count") or 0)
                return body["choices"][0]["message"].get("content") or ""
            except httpx.HTTPStatusError as e:
                # Fail fast on non-transient 4xx errors; retry 5xx / 429 only.
                if attempt == 2 or (400 <= e.response.status_code < 500 and e.response.status_code != 429):
                    raise
                time.sleep(2 * (attempt + 1))
            except httpx.HTTPError:
                if attempt == 2:
                    raise
                time.sleep(2 * (attempt + 1))
        raise AssertionError("unreachable")
    finally:
        if ctx is not None:
            ctx.__exit__(None, None, None)


class _ThinkSplitter:
    """Routes inline ``<think>…</think>`` spans of a streamed answer to "thinking"."""

    def __init__(self) -> None:
        self.buf = ""
        self.inside = False

    def _kind(self) -> str:
        return "thinking" if self.inside else "content"

    def feed(self, text: str) -> Iterator[tuple[str, str]]:
        self.buf += text
        while True:
            tag = "</think>" if self.inside else "<think>"
            i = self.buf.find(tag)
            if i >= 0:
                if i:
                    yield self._kind(), self.buf[:i]
                self.buf = self.buf[i + len(tag):]
                self.inside = not self.inside
                continue
            # Hold back a tag that may be split across chunks.
            keep = next((k for k in range(min(len(tag) - 1, len(self.buf)), 0, -1)
                         if tag.startswith(self.buf[-k:])), 0)
            out, self.buf = self.buf[:len(self.buf) - keep], self.buf[len(self.buf) - keep:]
            if out:
                yield self._kind(), out
            return

    def flush(self) -> Iterator[tuple[str, str]]:
        if self.buf:
            yield self._kind(), self.buf
        self.buf = ""


def chat_stream(messages: list[dict[str, Any]], *, temperature: float = 0.2,
                max_tokens: int | None = None, model: str | None = None,
                on_usage: Callable[[dict[str, int]], None] | None = None) -> Iterator[tuple[str, str]]:
    """Like :func:`chat`, but yields ``("thinking" | "content", text)`` chunks as they arrive.

    Thinking comes from ``delta.reasoning`` (Ollama's OpenAI layer) or inline ``<think>`` tags.
    ``on_usage`` gets the OpenAI ``usage`` dict of the final chunk, when the server sends one.
    """
    payload: dict[str, Any] = {
        "model": model or config.CHAT_MODEL,
        "messages": messages,
        "stream": True,
        "stream_options": {"include_usage": True},
        "temperature": temperature,
    }
    if max_tokens:
        payload["max_tokens"] = max_tokens
    split = _ThinkSplitter()
    stream_usage: dict[str, int] | None = None
    timings_usage: dict[str, int] | None = None
    with interactive_lane(), _http().stream("POST", _chat_path(), json=payload) as r:
        _raise_for_status(r)
        for line in r.iter_lines():
            if not line.startswith("data:"):
                continue
            data = line[5:].strip()
            if data == "[DONE]":
                break
            chunk = json.loads(data)
            usage = chunk.get("usage")
            if isinstance(usage, dict) and (usage.get("prompt_tokens") or usage.get("completion_tokens")):
                stream_usage = {
                    "prompt_tokens": usage.get("prompt_tokens") or 0,
                    "completion_tokens": usage.get("completion_tokens") or 0,
                }
            elif isinstance(chunk.get("timings"), dict):
                timings = chunk["timings"]
                if timings.get("prompt_n") is not None or timings.get("predicted_n") is not None:
                    timings_usage = {
                        "prompt_tokens": timings.get("prompt_n") or 0,
                        "completion_tokens": timings.get("predicted_n") or 0,
                    }
            choices = chunk.get("choices") or []
            delta = (choices[0].get("delta") or {}) if choices else {}
            reasoning = delta.get("reasoning") or delta.get("reasoning_content")
            if reasoning:
                yield "thinking", reasoning
            text = delta.get("content")
            if text:
                yield from split.feed(text)
    if on_usage is not None and (stream_usage or timings_usage):
        on_usage(stream_usage or timings_usage)
    yield from split.flush()


def extract_json(text: str) -> Any:
    """Lenient JSON extraction: strip code fences, else take the outermost object/array."""
    text = text.strip()
    fence = re.search(r"```(?:json)?\s*(.*?)```", text, re.DOTALL)
    if fence:
        text = fence.group(1).strip()
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        pass
    obj_i, arr_i = text.find("{"), text.find("[")
    pairs = [("[", "]"), ("{", "}")] if 0 <= arr_i < (obj_i if obj_i >= 0 else len(text)) else [("{", "}")]
    for start, end in pairs:
        i, j = text.find(start), text.rfind(end)
        if i != -1 and j > i:
            try:
                return json.loads(text[i : j + 1])
            except json.JSONDecodeError:
                pass
    raise ValueError(f"could not parse JSON from model output: {text[:300]!r}")


def chat_json(messages: list[dict[str, Any]], **kwargs: Any) -> Any:
    return extract_json(chat(messages, **kwargs))


# --- schema-constrained chat ----------------------------------------------
def _record(body: dict[str, Any], model: str) -> None:
    """Add Ollama's own timings (ns) of one /api/chat reply to this thread's totals."""
    acc = getattr(_stats, "acc", None)
    if acc is None:
        acc = _stats.acc = dict.fromkeys(("calls", *_STAT_KEYS), 0)
    acc["calls"] += 1
    for k in _STAT_KEYS:
        acc[k] += body.get(k) or 0
    if (body.get("load_duration") or 0) > 1e9:
        log.info("ollama loaded %s in %.1fs (evicted by another model or keep_alive expiry)",
                 model, body["load_duration"] / 1e9)


def take_stats() -> dict[str, float]:
    """Totals of this thread's structured calls since the last take (seconds / tokens)."""
    acc = getattr(_stats, "acc", None) or dict.fromkeys(("calls", *_STAT_KEYS), 0)
    _stats.acc = None
    return {"calls": acc["calls"], "load_s": acc["load_duration"] / 1e9,
            "in_tok": acc["prompt_eval_count"], "in_s": acc["prompt_eval_duration"] / 1e9,
            "out_tok": acc["eval_count"], "out_s": acc["eval_duration"] / 1e9}


def _openai_stats(body: dict[str, Any]) -> dict[str, Any]:
    """OpenAI ``usage`` (+ llama.cpp ``timings`` in ms) in Ollama's stat keys."""
    usage, timings = body.get("usage") or {}, body.get("timings") or {}
    return {"prompt_eval_count": usage.get("prompt_tokens"), "eval_count": usage.get("completion_tokens"),
            "prompt_eval_duration": (timings.get("prompt_ms") or 0) * 1e6,
            "eval_duration": (timings.get("predicted_ms") or 0) * 1e6}


def structured(schema: dict[str, Any], messages: list[dict[str, Any]], *,
               temperature: float = 0.0, num_predict: int = 1024,
               timeout: float | None = None, prose_fallback: bool = False,
               model: str | None = None, role: str = "story") -> Any:
    """Return the parsed JSON the model emitted under ``schema``.

    With ``prose_fallback`` an empty constrained reply is retried as a plain
    chat and parsed leniently (the known ``think`` interaction). ``role`` tags
    this call in ModelTokenStats (harness | verify | story).
    """
    is_interactive = role in ("chat", "brief")
    ctx = interactive_lane() if is_interactive else None
    if ctx is not None:
        ctx.__enter__()
    elif role in _BACKGROUND_ROLES:
        yield_for_interactive()
    try:
        return _structured_inner(
            schema, messages, temperature=temperature, num_predict=num_predict,
            timeout=timeout, prose_fallback=prose_fallback, model=model, role=role,
        )
    finally:
        if ctx is not None:
            ctx.__exit__(None, None, None)


def _structured_inner(schema: dict[str, Any], messages: list[dict[str, Any]], *,
                      temperature: float = 0.0, num_predict: int = 1024,
                      timeout: float | None = None, prose_fallback: bool = False,
                      model: str | None = None, role: str = "story") -> Any:
    model = model or config.CHAT_MODEL
    timeout_arg = timeout or httpx.USE_CLIENT_DEFAULT
    if _openai():
        r = _post_with_transient_retry(_http(), "/chat/completions", timeout=timeout_arg, json={
            "model": model,
            "messages": messages,
            "response_format": {"type": "json_schema", "json_schema": {"name": "reply", "schema": schema}},
            "stream": False,
            "temperature": temperature,
            "max_tokens": num_predict,
            **config.LLM_STRUCTURED_EXTRA,
        })
        body = r.json()
        _record(_openai_stats(body), model)
        usage = body.get("usage") or {}
        timings = body.get("timings") or {}
        record_usage(model, role,
                     in_tokens=usage.get("prompt_tokens") or timings.get("prompt_n") or 0,
                     out_tokens=usage.get("completion_tokens") or timings.get("predicted_n") or 0)
        content = (((body.get("choices") or [{}])[0]).get("message") or {}).get("content") or ""
    else:
        r = _post_with_transient_retry(_http(), "/api/chat", timeout=timeout_arg, json=_keep_alive({
            "model": model,
            "messages": messages,
            "format": schema,
            "stream": False,
            "think": False,
            "options": {"temperature": temperature, "num_predict": num_predict},
        }))
        body = r.json()
        _record(body, model)
        record_usage(model, role, in_tokens=body.get("prompt_eval_count") or 0,
                     out_tokens=body.get("eval_count") or 0)
        content = (body.get("message") or {}).get("content") or ""
    if not content.strip():
        if prose_fallback:
            return chat_json(messages, temperature=temperature, max_tokens=num_predict, model=model, role=role)
        raise ValueError("constrained chat returned empty content")
    return extract_json(content)
