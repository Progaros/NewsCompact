"""Targeted tests for security hardening, reliability fixes, and previously uncovered modules."""
from __future__ import annotations

import sys
from types import SimpleNamespace

from fastapi.testclient import TestClient

from app import api, config, db, geoip, pipeline, ratelimit, share, sysconfig, tts, users
from app.web import client_ip


def test_sysconfig_code_defaults_match_config():
    """Every SettingSpec.code_default must match the corresponding default in app/config.py."""
    # temp_db intentionally overrides these four settings during tests.
    test_overridden = {"TAG_MERGE_ENABLED", "MEDIA_ANALYSIS_ENABLED", "TRANSLATION_ENABLED", "USER_LANGUAGE"}
    mismatches = [
        (sp.key, getattr(config, sp.key, "<MISSING>"), sp.code_default)
        for sp in sysconfig.SPECS
        if sp.key not in test_overridden and getattr(config, sp.key, "<MISSING>") != sp.code_default
    ]
    assert mismatches == []


def test_cf_connecting_ip_requires_explicit_opt_in(monkeypatch):
    req = SimpleNamespace(
        client=SimpleNamespace(host="127.0.0.1"),
        headers={"cf-connecting-ip": "203.0.113.9", "x-forwarded-for": "198.51.100.7"},
    )
    monkeypatch.setattr(config, "FORWARDED_ALLOW_IPS", "127.0.0.1")
    monkeypatch.setattr(config, "TRUST_CF_CONNECTING_IP", False)
    assert client_ip(req) == "198.51.100.7"
    monkeypatch.setattr(config, "TRUST_CF_CONNECTING_IP", True)
    assert client_ip(req) == "203.0.113.9"


def test_non_admin_cannot_enable_watch_ntfy(monkeypatch):
    from app import worker

    monkeypatch.setattr(worker, "start", lambda: None)
    monkeypatch.setattr(worker, "stop", lambda: None)
    users.create("alice", "alice-secret-pw-1234", is_admin=False)
    with TestClient(api.create_app(), base_url="http://127.0.0.1:8787") as c:
        r = c.post("/api/auth/login", json={"username": "alice", "password": "alice-secret-pw-1234"})
        assert r.status_code == 200
        # Creating a watch with notify=True is forbidden for non-admins.
        r = c.post("/api/watches", json={"kind": "entity", "entity": "Acme", "notify": True})
        assert r.status_code == 403
        # Creating without notify succeeds, then patching notify=True is forbidden.
        r = c.post("/api/watches", json={"kind": "entity", "entity": "Acme", "notify": False})
        assert r.status_code == 201
        wid = r.json()["id"]
        assert c.patch(f"/api/watches/{wid}", json={"notify": True}).status_code == 403


def test_sliding_window_limiter_ipv6_grouping_and_eviction():
    t = [100.0]
    lim = ratelimit.SlidingWindowLimiter(window_s=10.0, max_hits=2, max_keys=2, clock=lambda: t[0])
    assert lim.allow("2001:db8::1") is True
    assert lim.allow("2001:db8::2") is True  # same /64 subnet
    assert lim.allow("2001:db8::3") is False
    t[0] = 111.0
    assert lim.allow("2001:db8::3") is True


def test_geoip_mmdb_status_missing_and_private_lookup(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "IPINFO_MMDB_PATH", str(tmp_path / "missing.mmdb"))
    st = geoip.mmdb_status()
    assert st["present"] is False and st["size_bytes"] == 0
    assert geoip.classify_ip("127.0.0.1")["network_type"] == "private"
    assert geoip.classify_ip("10.1.2.3")["network_type"] == "private"


def test_coalesced_repend_distinguishes_outage_vs_failure(feed_id):
    with db.get_conn() as conn:
        cur1 = conn.execute(
            "INSERT INTO Article (feed_id, url, title, content_raw, content_class) VALUES (?, ?, ?, ?, 'ok')",
            (feed_id, "https://example.com/a1", "A1", "body 1"),
        )
        cur2 = conn.execute(
            "INSERT INTO Article (feed_id, url, title, content_raw, content_class) VALUES (?, ?, ?, ?, 'ok')",
            (feed_id, "https://example.com/a2", "A2", "body 2"),
        )
        a1, a2 = int(cur1.lastrowid), int(cur2.lastrowid)

    # Outage re-pend does NOT increment pipeline_failures; genuine failure DOES.
    pipeline._repend_coalesced({1: {"article_ids": [a1]}}, failed_aids=[a2])
    with db.get_conn() as conn:
        f1 = conn.execute("SELECT pipeline_failures FROM Article WHERE id = ?", (a1,)).fetchone()[0]
        f2 = conn.execute("SELECT pipeline_failures FROM Article WHERE id = ?", (a2,)).fetchone()[0]
    assert (f1 or 0) == 0 and f2 == 1


def test_tts_local_worker_drains_large_stderr_without_deadlock(tmp_path, monkeypatch):
    fake_worker = tmp_path / "noisy_worker.py"
    fake_worker.write_text(
        "import json, sys\n"
        "sys.stderr.write(('W' * 1024 + '\\n') * 120)\n"
        "sys.stderr.flush()\n"
        "print(json.dumps({'event': 'ready'}), flush=True)\n"
        "for line in sys.stdin:\n"
        "    job = json.loads(line)\n"
        "    print(json.dumps({'event': 'done', 'job_id': job['job_id'], 'voice': 'Leo'}), flush=True)\n",
        encoding="utf-8",
    )
    monkeypatch.setattr(tts, "_SYNTH_SCRIPT", fake_worker)
    monkeypatch.setattr(config, "TTS_URL", "")
    monkeypatch.setattr(config, "MAGPIE_URL", "")
    monkeypatch.setattr(config, "MAGPIE_PYTHON", sys.executable)
    try:
        chapters, voice = tts.synthesize_chapters(
            [{"title": "T", "story_ids": [], "chunks": ["Hello"]}], lang="en"
        )
        assert voice == "Leo" and len(chapters) == 1
    finally:
        tts.shutdown()


def test_share_public_token_has_at_least_128_bits():
    url = share.create(1, "brief", {"text": "hi", "view": "default"}, personal=False)
    token = url.removeprefix("/p/")
    assert len(token) >= 22  # 16 random bytes base64url


def test_auth_scrypt_production_defaults(monkeypatch):
    from app import auth

    assert auth._SCRYPT_DEFAULTS == {"n": 2 ** 14, "r": 8, "p": 1}
    monkeypatch.setattr(auth, "_SCRYPT", dict(auth._SCRYPT_DEFAULTS))
    hashed = auth.hash_password("prod-strength-check-1234")
    assert auth.verify_password("prod-strength-check-1234", hashed) is True
    assert auth.verify_password("wrong-password", hashed) is False


def test_analytics_overview_exact_day_buckets_and_visitor_pii_filter():
    from app import analytics, visitor_analytics

    analytics.clear_cache()
    ov = analytics.overview(days=7)
    assert len(ov["volume_series"]) == 7

    cleaned = visitor_analytics._clean_meta({
        "Query": "secret search",
        "search_query": "private",
        "userEmail": "a@b.com",
        "Token": "xyz",
        "tab": "outlets",
        "count": 3,
    })
    assert cleaned == '{"tab": "outlets", "count": 3}'

    summary = visitor_analytics.admin_summary(days=7)
    assert len(summary["daily_series"]) == 7


def test_stats_includes_dynamic_llm_roles_and_efficiency_ratios():
    from app import llm, stats

    llm.record_usage("qwen3-27b", "translation", in_tokens=200, out_tokens=100, calls=2)
    s = stats.summary(days=7)
    assert s["llm"]["calls"] == 2 and s["llm"]["in_tokens"] == 200 and s["llm"]["out_tokens"] == 100
    assert s["roles"]["translation"]["tokens_per_call"] == 150.0
    assert s["roles"]["translation"]["out_in_ratio"] == 0.5

