"""Experimental media / outlet analysis: SQL quality metrics, budgeted LLM sampling, /outlets API."""
from __future__ import annotations

from app import api, config, db, media_analysis, ollama, pipeline
from conftest import add_article


def test_media_analysis_sampling_budget_and_detail(client, feed_id, llm, monkeypatch):
    # Seed 4 feeds (3 others + feed_id) to test multi-outlet stories and blind spots.
    with db.get_conn() as conn:
        f2 = conn.execute("INSERT INTO Feed (title, xml_url, site_url) VALUES ('Beta', 'https://beta.example/rss', 'https://beta.example')").lastrowid
        f3 = conn.execute("INSERT INTO Feed (title, xml_url, site_url) VALUES ('Gamma', 'https://gamma.example/rss', 'https://gamma.example')").lastrowid
        f4 = conn.execute("INSERT INTO Feed (title, xml_url, site_url) VALUES ('Delta', 'https://delta.example/rss', 'https://delta.example')").lastrowid
        f5 = conn.execute("INSERT INTO Feed (title, xml_url, site_url) VALUES ('Eps', 'https://eps.example/rss', 'https://eps.example')").lastrowid

    body = "Parliament debated the new energy subsidy package in detail today. " * 25
    a1 = add_article(feed_id, "Energy bill sparks debate", content=body)
    pipeline.process_pending()

    # Create a major story covered by 4 other outlets (blind spot for feed_id's outlet).
    with db.get_conn() as conn:
        s_blind = conn.execute(
            "INSERT INTO Story (headline, summary, tags, metrics, quality_score, news_at) "
            "VALUES ('Major summit missed', 'Summary', '[\"politics\"]', '{\"urgency_level\": 8}', 8.0, datetime('now'))"
        ).lastrowid
        for fid in (f2, f3, f4, f5):
            aid = add_article(fid, f"Summit report {fid}", content=body)
            conn.execute("UPDATE Article SET story_id = ?, content_class = 'ok', quality = 8.0 WHERE id = ?", (s_blind, aid))
        # Ensure a1 is marked ok + has a story_id.
        conn.execute("UPDATE Article SET content_class = 'ok', quality = 7.5 WHERE id = ?", (a1,))

    # Mock anonymized LLM bias response and verify outlet name is NOT sent in prompt.
    seen_prompts: list[str] = []

    def fake_structured(schema, messages, **kw):
        assert kw.get("role") == "analysis"
        seen_prompts.append(messages[1]["content"])
        return {
            "political": True,
            "economic_axis": -0.4,
            "social_axis": 0.2,
            "tone": "opinionated",
            "clickbait": 3,
            "favored": ["Green Party", "Renewables"],
            "criticized": ["Coal Lobby"],
        }

    monkeypatch.setattr(ollama, "structured", fake_structured)
    monkeypatch.setattr(config, "MEDIA_ANALYSIS_ENABLED", True)

    res = media_analysis.run(max_articles=2, respect_budget=True)
    assert res["analyzed"] >= 1
    assert all("example.com" not in p and "beta.example" not in p for p in seen_prompts)

    # When an explicit cap is configured (e.g. 8%), exceeding it pauses background sampling.
    monkeypatch.setattr(config, "MEDIA_ANALYSIS_MAX_LLM_SHARE", 0.08)
    ollama.record_usage("qwen3-27b-IQ3", "story", in_tokens=900, out_tokens=100)
    ollama.record_usage("qwen3-27b-IQ3", "analysis", in_tokens=150, out_tokens=50)  # 200/1200 = 16.7% > 8%
    capped = media_analysis.run(max_articles=5, respect_budget=True)
    assert capped["analyzed"] == 0 and capped["skipped_budget"] is True

    # Overview & detail endpoints return compass coords, entities, and blind spots.
    ov = client.get("/api/outlets?days=30").json()
    assert ov["outlets"]
    assert ov["budget"]["share"] > 0.08
    first_outlet = next(o["outlet"] for o in ov["outlets"] if o["analyzed"] > 0)

    detail = client.get(f"/api/outlets/{first_outlet}?days=30").json()
    assert detail["summary"]["economic_axis"] == -0.4
    assert detail["summary"]["social_axis"] == 0.2
    assert detail["summary"]["favored"][0]["name"] == "Green Party"
    assert detail["summary"]["criticized"][0]["name"] == "Coal Lobby"
    assert len(detail["samples"]) >= 1

    # /feeds includes per-feed outlet + analysis summary.
    feeds_data = client.get("/api/feeds").json()["feeds"]
    assert any(f.get("outlet") == first_outlet and f.get("analysis") for f in feeds_data)


def test_outlets_auth_and_page(client, feed_id):
    from fastapi.testclient import TestClient

    with db.get_conn() as conn:
        conn.execute(
            "UPDATE Feed SET xml_url = 'https://example.com/rss?token=secret123', "
            "last_error = 'HTTP 500 internal proxy' WHERE id = ?",
            (feed_id,),
        )
        conn.execute(
            "INSERT INTO Feed (title, xml_url, site_url, enabled) "
            "VALUES ('Hidden Feed', 'https://example.com/private?key=xyz', 'https://example.com', 0)"
        )
    add_article(feed_id, "Public story", content="x" * 300)
    media_analysis.invalidate_cache()

    r = client.get("/outlets", follow_redirects=False)
    assert r.status_code == 303 and r.headers["location"] == "/analytics#outlets"
    page = client.get("/analytics")
    assert page.status_code == 200
    assert "compass-box" in page.text

    # Signed-in users get full feed details (xml_url, last_error, disabled feeds).
    authed_detail = client.get("/api/outlets/example.com?days=30").json()
    assert len(authed_detail["feeds"]) == 2
    assert any(f.get("xml_url") == "https://example.com/rss?token=secret123" for f in authed_detail["feeds"])
    assert any(f.get("last_error") for f in authed_detail["feeds"])

    with TestClient(api.create_app(), follow_redirects=False) as anon:
        assert anon.get("/analytics").status_code == 200
        assert anon.get("/outlets").status_code == 303
        assert anon.get("/api/outlets").status_code == 200
        # Only fixed windows (7, 30, 90) are accepted to prevent cache-key DoS.
        assert anon.get("/api/outlets?days=14").status_code == 422
        assert anon.get("/api/outlets/example.com?days=14").status_code == 422
        # Sampling remains admin-only.
        assert anon.post("/api/outlets/sample?count=5").status_code == 401
        # Anonymous detail hides xml_url, last_error, and disabled feeds.
        pub_detail = anon.get("/api/outlets/example.com?days=30").json()
        assert len(pub_detail["feeds"]) == 1
        assert "xml_url" not in pub_detail["feeds"][0]
        assert "last_error" not in pub_detail["feeds"][0]


def test_net_entities_self_filter_framing_delta_and_cap(temp_db, monkeypatch):
    media_analysis.invalidate_cache()
    with db.get_conn() as conn:
        f1 = conn.execute("INSERT INTO Feed (title, xml_url, site_url, category) VALUES ('ProPublica', 'https://propublica.org/rss', 'https://propublica.org', 'News')").lastrowid
        f2 = conn.execute("INSERT INTO Feed (title, xml_url, site_url, category) VALUES ('FAZ', 'https://faz.net/rss', 'https://faz.net', 'News')").lastrowid
        f_agg = conn.execute("INSERT INTO Feed (title, xml_url, site_url, category) VALUES ('Upvoter', 'https://upvoterss.olli.info/rss', 'https://upvoterss.olli.info', 'News')").lastrowid

        # 3 shared stories so framing_delta (n>=3) and similar_outlets trigger.
        for i in range(3):
            sid = conn.execute(
                "INSERT INTO Story (headline, summary, tags, metrics, quality_score, news_at) "
                "VALUES (?, 'S', '[\"politics\"]', '{\"urgency_level\": 7}', 8.0, datetime('now'))",
                (f"Shared Story {i}",),
            ).lastrowid
            a1 = conn.execute(
                "INSERT INTO Article (feed_id, story_id, url, title, content_raw, content_class, quality) "
                "VALUES (?, ?, ?, ?, ?, 'ok', 8.5)",
                (f1, sid, f"https://propublica.org/{i}", f"PP {i}", "x" * 300),
            ).lastrowid
            a2 = conn.execute(
                "INSERT INTO Article (feed_id, story_id, url, title, content_raw, content_class, quality) "
                "VALUES (?, ?, ?, ?, ?, 'ok', 7.5)",
                (f2, sid, f"https://faz.net/{i}", f"FAZ {i}", "x" * 300),
            ).lastrowid
            # ProPublica: self-mention ("ProPublica"), mixed Trump (2 pos, 1 neg -> 67% -> net favored),
            # clear criticized ("Coal", 3 neg), clickbait=5 on 1/3 -> 33%, opinionated on 2/3 -> 67%.
            conn.execute(
                "INSERT INTO ArticleBias (article_id, outlet, political, economic_axis, social_axis, tone, clickbait, favored, criticized) "
                "VALUES (?, 'propublica.org', 1, ?, -0.2, ?, ?, ?, ?)",
                (
                    a1,
                    -0.3 - 0.1 * i,
                    "opinionated" if i < 2 else "factual",
                    5 if i == 0 else 1,
                    '["ProPublica", "Trump"]' if i < 2 else '["ProPublica"]',
                    '["Coal"]' if i < 2 else '["Donald Trump", "Coal"]',
                ),
            )
            conn.execute(
                "INSERT INTO ArticleBias (article_id, outlet, political, economic_axis, social_axis, tone, clickbait, favored, criticized) "
                "VALUES (?, 'faz.net', 1, 0.1, 0.1, 'factual', 1, '[]', '[]')",
                (a2,),
            )

        # Aggregator article should be skipped by _pick_candidates even when category='News'.
        s_agg = conn.execute(
            "INSERT INTO Story (headline, summary, tags, metrics, quality_score, news_at) "
            "VALUES ('Agg Story', 'S', '[]', '{}', 5.0, datetime('now'))"
        ).lastrowid
        conn.execute(
            "INSERT INTO Article (feed_id, story_id, url, title, content_raw, content_class, quality) "
            "VALUES (?, ?, 'https://upvoterss.olli.info/1', 'Post', ?, 'ok', 5.0)",
            (f_agg, s_agg, "y" * 300),
        )
        # Extra unanalyzed ProPublica article to test 30d per-outlet cap.
        conn.execute(
            "INSERT INTO Article (feed_id, story_id, url, title, content_raw, content_class, quality) "
            "VALUES (?, ?, 'https://propublica.org/extra', 'Extra', ?, 'ok', 8.0)",
            (f1, s_agg, "z" * 300),
        )

        monkeypatch.setattr(config, "MEDIA_ANALYSIS_MAX_PER_OUTLET_30D", 3)
        cands = media_analysis._pick_candidates(conn, 5, respect_budget=True)
        # propublica.org already has 3 samples (at cap), upvoterss.olli.info is non-publisher -> 0 picked!
        assert cands == []

    ov = media_analysis.outlets_overview(days=30)
    assert ov["fleet_median"]["econ"] is not None
    pp = next(o for o in ov["outlets"] if o["outlet"] == "propublica.org")
    # Self-mention filtered out; Trump (2 pos, 1 neg) is net favored (never also in criticized); Coal is criticized.
    fav_names = [e["name"] for e in pp["favored"]]
    crit_names = [e["name"] for e in pp["criticized"]]
    assert "ProPublica" not in fav_names
    assert "Donald Trump" in fav_names and "Donald Trump" not in crit_names
    assert "Coal" in crit_names
    assert pp["clickbait_pct"] == 33
    assert pp["non_factual_pct"] == 67
    assert pp["econ_std"] is not None and pp["econ_std"] > 0
    assert pp["framing_delta"] is not None and pp["framing_delta"]["econ"] < 0

    det = media_analysis.outlet_detail("propublica.org", days=30)
    assert det["similar_outlets"][0]["outlet"] == "faz.net"
    assert det["feeds"][0]["fulltext_pct"] == 100

