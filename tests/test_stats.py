"""Model usage accounting: record_usage -> ModelTokenStats, /api/stats, /stats page."""
import datetime as dt

from app import config, db, llm


def test_record_usage_aggregates(client):
    # Two calls into the same (model, role, day) bucket must fold together.
    day = llm.record_usage("qwen3-27b-IQ3", "story", in_tokens=10, out_tokens=5, calls=1)
    assert day is not None
    assert llm.record_usage("qwen3-27b-IQ3", "story", in_tokens=7, out_tokens=3, calls=1) == day
    with db.get_conn() as conn:
        row = conn.execute(
            "SELECT calls, in_tokens, out_tokens FROM ModelTokenStats "
            "WHERE model = 'qwen3-27b-IQ3' AND role = 'story' AND day = ?", (day,)
        ).fetchone()
    assert tuple(row) == (2, 17, 8)
    # A distinct role stays in its own row.
    assert llm.record_usage("qwen3-27b-IQ3", "harness", in_tokens=1, out_tokens=1) == day
    with db.get_conn() as conn:
        rows = conn.execute("SELECT role FROM ModelTokenStats WHERE day = ? ORDER BY role", (day,)).fetchall()
    assert [r[0] for r in rows] == ["harness", "story"]


def test_record_usage_rejects_bad_role(client):
    # Unknown roles and zero-token calls are dropped (return None).
    assert llm.record_usage("qwen3-27b-IQ3", "nope", in_tokens=5, out_tokens=1) is None
    assert llm.record_usage("qwen3-27b-IQ3", "chat", in_tokens=0, out_tokens=0) is None
    with db.get_conn() as conn:
        assert conn.execute("SELECT COUNT(*) FROM ModelTokenStats WHERE role = 'nope'").fetchone()[0] == 0
        assert conn.execute("SELECT COUNT(*) FROM ModelTokenStats WHERE in_tokens = 0 AND out_tokens = 0").fetchone()[0] == 0


def test_record_usage_day_buckets(client):
    # An explicit past day is kept separate from today.
    past = (dt.datetime.now(dt.UTC) - dt.timedelta(days=1)).date().isoformat()
    assert llm.record_usage("qwen3-embedding", "embedding", in_tokens=100, day=past) == past
    with db.get_conn() as conn:
        assert conn.execute(
            "SELECT in_tokens FROM ModelTokenStats WHERE role = 'embedding' AND day = ?", (past,)
        ).fetchone()[0] == 100
        assert conn.execute(
            "SELECT COALESCE(SUM(in_tokens), 0) FROM ModelTokenStats "
            "WHERE role = 'embedding' AND day = ?", (db.utcnow()[:10],)
        ).fetchone()[0] == 0


def test_api_stats_public_redacts_roles_and_models(client):
    # Anonymous visitors can view token totals + daily series (7/30/90d),
    # but roles, model names, and custom windows stay signed-in only.
    from fastapi.testclient import TestClient

    from app import api

    llm.record_usage("qwen3-27b-IQ3", "chat", in_tokens=30, out_tokens=10)
    llm.record_usage("qwen3-embedding", "embedding", in_tokens=20, out_tokens=0)

    with TestClient(api.create_app(), follow_redirects=False) as anon:
        r = anon.get("/stats")
        assert r.status_code == 303 and r.headers["location"] == "/analytics#usage"
        resp = anon.get("/api/stats?days=30")
        assert resp.status_code == 200
        pub = resp.json()
        assert set(pub) == {"days", "series", "llm", "embedding"}
        assert pub["llm"]["in_tokens"] == 30 and pub["llm"]["out_tokens"] == 10
        assert pub["embedding"]["in_tokens"] == 20
        assert len(pub["series"]) == 30
        assert anon.get("/api/stats?days=14").status_code == 422


def test_api_stats_shape(client):
    llm.record_usage("qwen3-27b-IQ3", "story", in_tokens=50, out_tokens=25)
    llm.record_usage("qwen3-embedding", "embedding", in_tokens=40, out_tokens=0)
    data = client.get("/api/stats").json()
    assert data["days"] == 30
    assert data["chat_model"] == config.CHAT_MODEL
    assert data["embed_model"] == config.EMBED_MODEL
    assert data["llm"]["in_tokens"] == 50 and data["llm"]["out_tokens"] == 25
    assert data["llm"]["calls"] == 1
    assert data["embedding"]["in_tokens"] == 40
    assert data["embedding"]["calls"] == 1
    assert data["roles"]["story"] == {
        "calls": 1, "in_tokens": 50, "out_tokens": 25, "tokens_per_call": 75.0, "out_in_ratio": 0.5,
    }
    assert data["roles"]["embedding"] == {
        "calls": 1, "in_tokens": 40, "out_tokens": 0, "tokens_per_call": 40.0, "out_in_ratio": 0.0,
    }
    assert data["llm_models"] == ["qwen3-27b-IQ3"]
    assert data["embed_models"] == ["qwen3-embedding"]
    assert data["models"] == [
        {"model": "qwen3-27b-IQ3", "roles": ["story"], "calls": 1, "in_tokens": 50, "out_tokens": 25},
        {"model": "qwen3-embedding", "roles": ["embedding"], "calls": 1, "in_tokens": 40, "out_tokens": 0},
    ]
    # The series covers the whole window and reconciles with the rollups.
    assert len(data["series"]) == 30
    total = sum(d["tokens"] for d in data["series"])
    grand = data["llm"]["in_tokens"] + data["llm"]["out_tokens"] \
        + data["embedding"]["in_tokens"] + data["embedding"]["out_tokens"]
    assert total == grand
    for d in data["series"]:
        assert 0 <= d["embed_tokens"] <= d["tokens"]
    allowed = {"harness", "verify", "story", "chat", "brief", "embedding"}
    assert set(data["roles"]) <= allowed


def test_api_stats_days_window(client):
    a = client.get("/api/stats?days=7").json()
    b = client.get("/api/stats?days=1").json()
    assert len(a["series"]) == 7
    assert len(b["series"]) == 1
    # A 1-day window is a subset of the 7-day window.
    assert sum(d["tokens"] for d in b["series"]) <= sum(d["tokens"] for d in a["series"])


def test_api_stats_day_boundaries(client):
    # A row pinned to a past day must surface in that day's series entry.
    day = (dt.datetime.now(dt.UTC) - dt.timedelta(days=2)).date().isoformat()
    assert llm.record_usage("qwen3-embedding", "embedding", in_tokens=111, day=day) == day
    data = client.get("/api/stats").json()
    entry = next(d for d in data["series"] if d["day"] == day)
    assert entry["in_tokens"] >= 111
    assert entry["embed_tokens"] >= 111


def test_analytics_overview_and_visitor_analytics(client, feed_id):
    from conftest import add_article
    from fastapi.testclient import TestClient

    from app import api, heads_up

    with db.get_conn() as conn:
        now = db.utcnow()
        cur = conn.execute(
            "INSERT INTO Story (headline, summary, tags, metrics, quality_score, created_at, updated_at, news_at) "
            "VALUES ('Grid breakthrough', 'Summary text', '[\"energy\"]', '{\"urgency_level\":7,\"status\":\"Ongoing\"}', 8.0, ?, ?, ?)",
            (now, now, now),
        )
        story = cur.lastrowid
        aid = add_article(feed_id, "Grid breakthrough article")
        conn.execute("UPDATE Article SET story_id = ?, quality = 8.0 WHERE id = ?", (story, aid))

    # Analytics overview returns corpus totals, volume series, top tags & top stories.
    ov = client.get("/api/analytics/overview?days=30")
    assert ov.status_code == 200
    body = ov.json()
    assert body["totals"]["stories"] >= 1
    assert len(body["top_stories"]) >= 1
    assert len(body["volume_series"]) >= 30

    # Shared story page has descriptive server-side title & OG tags; signed-in include_rank returns rank.
    html_resp = client.get(f"/s/{story}")
    assert html_resp.status_code == 200
    assert "og:title" in html_resp.text and "NewsCompact</title>" in html_resp.text
    r_story = client.get(f"/api/stories/{story}?view=personal&include_rank=1").json()
    assert r_story["rank"]["default_rank"] == 1 and r_story["rank"]["personal_rank"] == 1

    # Heads-up cleaner strips preambles and caps overly long run-on briefs.
    long_brief = "Headsup: First sentence is short. " + ("Extra detail word " * 40) + "Final sentence."
    cleaned = heads_up._clean_brief(long_brief, max_chars=200)
    assert not cleaned.lower().startswith("headsup:")
    assert len(cleaned) <= 201

    # Visitor events: public POST works, bots are filtered, raw query stripped, admin dashboard requires admin.
    with TestClient(api.create_app()) as anon:
        ev = anon.post(
            "/api/visitor-events",
            json={"sid": "sess-1", "events": [
                {"type": "page_view", "page": "/"},
                {"type": "story_expand", "page": "/", "target": str(story), "meta": {"query": "secret", "view": "default"}},
            ]},
            headers={"user-agent": "Mozilla/5.0"},
        )
        assert ev.status_code == 200 and ev.json()["stored"] == 2
        bot = anon.post(
            "/api/visitor-events",
            json={"sid": "bot-1", "events": [{"type": "page_view", "page": "/"}]},
            headers={"user-agent": "Googlebot/2.1"},
        )
        assert bot.status_code == 200 and bot.json()["stored"] == 0
        assert anon.get("/api/admin/visitors").status_code == 401

    vis = client.get("/api/admin/visitors?days=7")
    assert vis.status_code == 200
    vdata = vis.json()
    assert vdata["totals"]["page_views"] == 1
    assert vdata["totals"]["interactions"] == 1
    assert vdata["totals"]["unique_sessions"] == 1
    assert vdata["top_stories"][0]["story_id"] == story
    # Verify raw search query was never stored in VisitorEvent.meta.
    with db.get_conn() as conn:
        metas = [r[0] for r in conn.execute("SELECT meta FROM VisitorEvent")]
    assert all("secret" not in (m or "") for m in metas)


def test_visitor_analytics_user_breakdown_and_ip_exclusion(client):
    from app import visitor_analytics

    assert visitor_analytics.mask_ip("203.0.113.42") == "203.0.113.0/24"
    assert visitor_analytics.mask_ip("2001:db8:abcd:1234::5") == "2001:db8:abcd::/48"
    assert visitor_analytics.mask_ip("::ffff:198.51.100.7") == "198.51.100.0/24"

    visitor_analytics._rate_buckets.clear()
    ev = [{"type": "page_view", "page": "/"}]
    # Admin (user 1) from home IP, another anon visitor from a second subnet, and a third subnet.
    assert visitor_analytics.record_events(ev, sid="a1", ip="198.51.100.12", ua="Mozilla/5.0", user_id=1) == 1
    assert visitor_analytics.record_events(ev, sid="b1", ip="203.0.113.9", ua="Mozilla/5.0", user_id=None) == 1
    assert visitor_analytics.record_events(ev, sid="b2", ip="203.0.113.88", ua="Mozilla/5.0", user_id=None) == 1
    assert visitor_analytics.record_events(ev, sid="c1", ip="192.0.2.5", ua="Mozilla/5.0", user_id=None) == 1

    # Unfiltered summary distinguishes admin user from anonymous /24 subnets.
    full = visitor_analytics.admin_summary(days=7, current_ip="198.51.100.12")
    assert full["your_ip_prefix"] == "198.51.100.0/24"
    assert full["totals"]["unique_visitors"] == 3
    by_v = {v["visitor"]: v for v in full["by_visitor"]}
    assert by_v["203.0.113.0/24"]["kind"] == "anon" and by_v["203.0.113.0/24"]["page_views"] == 2
    assert any(v["kind"] == "admin" and v["ip_prefix"] == "198.51.100.0/24" for v in full["by_visitor"])

    # exclude_me (exclude_user_id=1 + exclude_current_ip=True) drops admin + admin's subnet.
    no_me = visitor_analytics.admin_summary(
        days=7, exclude_user_id=1, exclude_current_ip=True, current_ip="198.51.100.12"
    )
    assert no_me["totals"]["page_views"] == 3
    assert all(v["kind"] != "admin" for v in no_me["by_visitor"])

    # exclude_ip via HTTP endpoint filters out a specific /24 subnet.
    r = client.get("/api/admin/visitors", params={"days": 7, "exclude_me": "1", "exclude_ip": "203.0.113.0/24"})
    assert r.status_code == 200
    data = r.json()
    assert data["totals"]["page_views"] == 1
    assert [v["visitor"] for v in data["by_visitor"]] == ["192.0.2.0/24"]


def test_init_db_migrates_legacy_visitor_event_without_ip_prefix(tmp_path, monkeypatch):
    legacy_db = tmp_path / "legacy.db"
    monkeypatch.setattr(db.config, "DB_PATH", legacy_db)
    with db.get_conn() as conn:
        conn.execute(
            "CREATE TABLE VisitorEvent ("
            "  id INTEGER PRIMARY KEY AUTOINCREMENT, event_at TEXT NOT NULL DEFAULT (datetime('now')), "
            "  session_hash TEXT NOT NULL, user_id INTEGER, is_signed_in INTEGER NOT NULL DEFAULT 0, "
            "  event_type TEXT NOT NULL, page TEXT NOT NULL DEFAULT '/', target TEXT DEFAULT '', meta TEXT DEFAULT '{}'"
            ")"
        )
    db.init_db()
    with db.get_conn() as conn:
        cols = {r[1] for r in conn.execute("PRAGMA table_info(VisitorEvent)").fetchall()}
        idxs = {r[1] for r in conn.execute("PRAGMA index_list(VisitorEvent)").fetchall()}
    assert "ip_prefix" in cols and "client_info" in cols and "idx_visitorevent_ip" in idxs


def test_visitor_parse_client_and_same_proxy_separation(client):
    from app import visitor_analytics

    ua_win = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36"
    ua_ios = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1"
    ua_edge = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0"

    assert visitor_analytics.parse_client(ua_win) == "Desktop · Chrome · Windows"
    assert visitor_analytics.parse_client(ua_ios) == "Mobile · Safari · iOS"
    assert visitor_analytics.parse_client(ua_edge) == "Desktop · Edge · Windows"
    assert visitor_analytics.is_bot("UptimeKuma/1.23")

    visitor_analytics._rate_buckets.clear()
    ev = [{"type": "page_view", "page": "/"}]
    # Two different devices behind the exact same proxy subnet must show as 2 distinct visitors.
    assert visitor_analytics.record_events(ev, sid="p1", ip="10.0.0.5", ua=ua_win, user_id=None) == 1
    assert visitor_analytics.record_events(ev, sid="p2", ip="10.0.0.5", ua=ua_ios, user_id=None) == 1
    summary = visitor_analytics.admin_summary(days=7)
    assert summary["totals"]["unique_visitors"] == 2
    clients = {v["client_info"] for v in summary["by_visitor"]}
    assert clients == {"Desktop · Chrome · Windows", "Mobile · Safari · iOS"}



def test_stats_page_served(client):
    r = client.get("/stats", follow_redirects=False)
    assert r.status_code == 303 and r.headers["location"] == "/analytics#usage"
    page = client.get("/analytics")
    assert page.status_code == 200
    assert "stat-chart" in page.text
    assert "analytics.js" in page.text


def test_chat_stream_synthesizes_usage_from_timings(monkeypatch):
    # llama.cpp sends ``timings`` (not OpenAI ``usage``) in the final chunk, so
    # chat_stream must derive prompt/completion tokens from prompt_n/predicted_n.
    lines = [
        'data: {"choices":[{"delta":{"content":"A "}}]}',
        'data: {"choices":[{"delta":{"content":"B"}}]}',
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"timings":{"prompt_n":11,"predicted_n":4}}',
    ]

    class _Stream:
        def iter_lines(self):
            return iter(lines)

        def raise_for_status(self):
            return None

        def __enter__(self):
            return self

        def __exit__(self, *_a):
            return False

    class _Client:
        def stream(self, *_a, **_k):
            return _Stream()

    monkeypatch.setattr(llm, "_http", lambda: _Client())

    captured: dict = {}

    def on_usage(usage):
        captured.update(usage)

    chunks = list(llm.chat_stream([{"role": "user", "content": "hi"}], on_usage=on_usage))
    assert "".join(text for _kind, text in chunks) == "A B"
    assert captured == {"prompt_tokens": 11, "completion_tokens": 4}


def test_chat_stream_reads_separate_openai_usage_chunk(monkeypatch):
    # OpenAI / Ollama with stream_options.include_usage send a trailing chunk with
    # choices=[] and usage={...}; it must be captured once and sent with stream_options.
    sent_payload: dict = {}
    lines = [
        'data: {"choices":[{"delta":{"content":"Hi"}}]}',
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}',
        'data: {"choices":[],"usage":{"prompt_tokens":20,"completion_tokens":7}}',
        'data: [DONE]',
    ]

    class _Stream:
        def iter_lines(self):
            return iter(lines)

        def raise_for_status(self):
            return None

        def __enter__(self):
            return self

        def __exit__(self, *_a):
            return False

    class _Client:
        def stream(self, _method, _path, *, json, **_k):
            sent_payload.update(json)
            return _Stream()

    monkeypatch.setattr(llm, "_http", lambda: _Client())

    calls: list[dict] = []
    chunks = list(llm.chat_stream([{"role": "user", "content": "hi"}], on_usage=calls.append))
    assert "".join(text for _kind, text in chunks) == "Hi"
    assert sent_payload["stream_options"] == {"include_usage": True}
    assert calls == [{"prompt_tokens": 20, "completion_tokens": 7}]


def test_chat_and_embed_record_usage_on_native_ollama(monkeypatch):
    from app import stats

    class _Resp:
        def __init__(self, body):
            self._body = body

        def raise_for_status(self):
            return None

        def json(self):
            return self._body

    class _Client:
        def post(self, path, *, json, **_k):
            if path == "/api/embed":
                return _Resp({"embeddings": [[0.1, 0.2]], "prompt_eval_count": 33})
            if path == "/v1/chat/completions":
                return _Resp({
                    "choices": [{"message": {"content": "ok"}}],
                    "usage": {"prompt_tokens": 15, "completion_tokens": 6},
                })
            raise AssertionError(path)

    monkeypatch.setattr(config, "LLM_BASE_URL", "")
    monkeypatch.setattr(config, "EMBED_BASE_URL", "")
    monkeypatch.setattr(llm, "_http", lambda: _Client())
    monkeypatch.setattr(llm, "_embed_http", lambda: _Client())

    assert llm.embed_texts(["hello"]) == [[0.1, 0.2]]
    assert llm.chat([{"role": "user", "content": "hi"}], role="brief") == "ok"

    data = stats.summary()
    assert data["roles"]["embedding"]["in_tokens"] == 33
    assert data["roles"]["brief"] == {
        "calls": 1, "in_tokens": 15, "out_tokens": 6, "tokens_per_call": 21.0, "out_in_ratio": 0.4,
    }


def test_embed_openai_handles_null_usage(monkeypatch):
    class _Resp:
        def raise_for_status(self):
            return None

        def json(self):
            return {"data": [{"index": 0, "embedding": [0.5]}], "usage": None}

    class _Client:
        def post(self, *_a, **_k):
            return _Resp()

    monkeypatch.setattr(config, "EMBED_BASE_URL", "http://embed.test/v1")
    monkeypatch.setattr(llm, "_embed_http", lambda: _Client())
    assert llm.embed_texts(["x"]) == [[0.5]]


def test_structured_prose_fallback_preserves_role(monkeypatch):
    recorded_roles: list[str] = []

    class _Resp:
        def raise_for_status(self):
            return None

        def json(self):
            return {"choices": [{"message": {"content": ""}}], "usage": {"prompt_tokens": 10, "completion_tokens": 0}}

    class _Client:
        def post(self, *_a, **_k):
            return _Resp()

    def fake_chat_json(messages, **kwargs):
        recorded_roles.append(kwargs.get("role"))
        return {"ok": True}

    monkeypatch.setattr(config, "LLM_BASE_URL", "http://llm.test/v1")
    monkeypatch.setattr(llm, "_http", lambda: _Client())
    monkeypatch.setattr(llm, "chat_json", fake_chat_json)

    assert llm.structured({}, [{"role": "user", "content": "x"}], prose_fallback=True, role="story") == {"ok": True}
    assert recorded_roles == ["story"]


def test_api_stats_models_respect_days_window(client):
    old_day = (dt.datetime.now(dt.UTC) - dt.timedelta(days=20)).date().isoformat()
    llm.record_usage("old-model", "story", in_tokens=100, out_tokens=50, day=old_day)
    llm.record_usage("new-model", "verify", in_tokens=20, out_tokens=10)

    week = client.get("/api/stats?days=7").json()
    month = client.get("/api/stats?days=30").json()
    assert week["llm_models"] == ["new-model"]
    assert set(month["llm_models"]) == {"old-model", "new-model"}
