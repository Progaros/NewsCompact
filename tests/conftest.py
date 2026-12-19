"""Shared fixtures: a fresh temp database per test and a fake (deterministic) LLM."""
from __future__ import annotations

import hashlib
import math
import sys
from pathlib import Path

import httpx
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app import config, db
from app import llm as llm_mod

TEST_PASSWORD = "test env password 0123456789"


@pytest.fixture(autouse=True)
def temp_db(tmp_path, monkeypatch):
    from app import auth, heads_up, scoring, search, semantic_profile

    # Fast scrypt in tests (64x faster logins); production _SCRYPT defaults are verified in test_improvements.py.
    monkeypatch.setattr(auth, "_SCRYPT", {"n": 2 ** 8, "r": 8, "p": 1})
    monkeypatch.setattr(auth, "_DUMMY_HASH", auth.hash_password("timing"))
    for state in (auth._failures, auth._accounts, auth._known_ips):
        state.clear()
    heads_up._cache.clear()
    heads_up._last_failure.clear()
    heads_up._last_scheduled_attempt.clear()
    search.clear_cache()
    scoring.invalidate_ranking_cache()
    semantic_profile.clear_cache()
    monkeypatch.setattr(config, "DB_PATH", tmp_path / "test.db")
    monkeypatch.setattr(config, "PODCAST_DIR", tmp_path / "podcasts")
    monkeypatch.setattr(config, "BACKUP_DIR", tmp_path / "backups")
    monkeypatch.setattr(config, "HEADS_UP_NTFY_TIMES", [])
    monkeypatch.setattr(config, "HEADS_UP_NTFY_URL", "")
    monkeypatch.setattr(config, "AUTH_PASSWORD", TEST_PASSWORD)
    monkeypatch.setattr(config, "TAG_MERGE_ENABLED", False)
    monkeypatch.setattr(config, "MEDIA_ANALYSIS_ENABLED", False)
    monkeypatch.setattr(config, "SEARCHNGX_BASE_URL", "https://searx.example/")
    monkeypatch.setattr(config, "USER_CITY", "Munich")
    monkeypatch.setattr(config, "USER_COUNTRY", "Germany")
    db.init_db()
    monkeypatch.setattr(config, "TAG_MERGE_ENABLED", False)
    monkeypatch.setattr(config, "MEDIA_ANALYSIS_ENABLED", False)
    monkeypatch.setattr(config, "TRANSLATION_ENABLED", False)
    monkeypatch.setattr(config, "USER_LANGUAGE", "de")
    return config.DB_PATH


def topic_vector(text: str) -> list[float]:
    """Unit vector determined by the first word: same first word -> same direction."""
    topic = (text.split() or ["news"])[0].lower()
    seed = hashlib.sha256(topic.encode()).digest()
    v = [((seed[i % 32] + i * 7) % 97) - 48.0 for i in range(config.EMBED_DIM)]
    n = math.sqrt(sum(x * x for x in v))
    return [x / n for x in v]


class FakeLLM:
    def __init__(self):
        self.calls: list[str] = []
        self.verdict = "EXACT_MATCH"
        self.significance = 1
        self.urgency = 4
        self.fail = False
        self.down = False
        self.malformed = 0  # next N Prompt 2 replies are unparseable
        self.embed_batches: list[int] = []
        self.queries: list[str] = []  # search queries the chat agent plans before setting done=True

    def available(self):
        return not self.down

    def embed_one(self, text):
        if self.down:
            raise httpx.ConnectError("refused")
        return topic_vector(text)

    def embed_texts(self, texts, **_kw):
        if self.down:
            raise httpx.ConnectError("refused")
        self.embed_batches.append(len(texts))
        return [topic_vector(t) for t in texts]

    def structured(self, schema, messages, **_kw):
        if self.fail:
            raise RuntimeError("ollama down")
        props = schema["properties"]
        if "query" in props:
            self.calls.append("query")
            if self.queries:
                return {"query": self.queries.pop(0), "done": False}
            return {"query": "", "done": True}
        if "breaking" in props:
            self.calls.append("harness")
            return {"quality": 7, "breaking": False, "satire": False}
        if "classifications" in props:
            self.calls.append("verify")
            return {"classifications": [self.verdict] * 3}
        self.calls.append("story")
        if self.malformed:
            self.malformed -= 1
            raise ValueError("could not parse JSON from model output: 'oops'")
        user = messages[-1]["content"]
        return {
            "new_facts": ["New detail"] * self.significance,
            "headline": "Headline " + user[:30].replace("\n", " "),
            "summary": f"First sentence. Second sentence {len(self.calls)}.",
            "tags": ["AI", "Machine-Learning"],
            "quality": 6,
            "location": "Munich, Germany",
            "language": "de",
            "update_significance": self.significance,
            "metrics": {"urgency_level": self.urgency, "impact_scale": "Local", "status": "Ongoing"},
        }

    def chat(self, messages, **_kw):
        self.calls.append("chat")
        return "brief"

    def chat_stream(self, messages, **_kw):
        self.calls.append("chat")
        yield from (("thinking", "Hmm. "), ("content", "Short "), ("content", "answer."))


@pytest.fixture
def llm(monkeypatch):
    fake = FakeLLM()
    monkeypatch.setattr(llm_mod, "embed_one", fake.embed_one)
    monkeypatch.setattr(llm_mod, "embed_texts", fake.embed_texts)
    monkeypatch.setattr(llm_mod, "structured", fake.structured)
    monkeypatch.setattr(llm_mod, "chat", fake.chat)
    monkeypatch.setattr(llm_mod, "chat_stream", fake.chat_stream)
    monkeypatch.setattr(llm_mod, "available", fake.available)
    return fake


@pytest.fixture
def client(monkeypatch, llm):
    """API client signed in as the owner (user 1, admin)."""
    from fastapi.testclient import TestClient

    from app import api, auth, worker

    monkeypatch.setattr(worker, "start", lambda: None)
    auth._failures.clear()
    with TestClient(api.create_app()) as c:
        assert c.post("/api/auth/login", json={"password": TEST_PASSWORD}).status_code == 200
        yield c


@pytest.fixture
def feed_id():
    with db.get_conn() as conn:
        return conn.execute(
            "INSERT INTO Feed (title, xml_url, category) VALUES ('Feed', 'https://example.org/rss', 'News')"
        ).lastrowid


def add_article(feed_id: int, title: str, body: str = "", url: str | None = None, **extra) -> int:
    from app.content_quality import classify

    body = body or f"{title} " + "word " * 300
    with db.get_conn() as conn:
        return conn.execute(
            "INSERT INTO Article (feed_id, title, url, content_raw, content_class, created_at, published_date) "
            "VALUES (?, ?, ?, ?, ?, datetime('now', ?), datetime('now'))",
            (feed_id, title, url or f"https://example.org/{title.replace(' ', '-')}",
             body, extra.get("content_class", classify(body)), extra.get("age", "-1 minutes")),
        ).lastrowid
