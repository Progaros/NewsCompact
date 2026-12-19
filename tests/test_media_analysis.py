"""Experimental media / outlet analysis: SQL quality metrics, budgeted LLM sampling, /outlets API."""
from __future__ import annotations

from conftest import add_article

from app import api, config, db, media_analysis, pipeline
from app import llm as llm_mod


def test_media_analysis_sampling_budget_and_detail(client, feed_id, llm, monkeypatch):
    # Seed 4 feeds (3 others + feed_id) to test multi-outlet stories and blind spots.
    with db.get_conn() as conn:
        f2 = conn.execute("INSERT INTO Feed (title, xml_url, site_url) VALUES ('Beta', 'https://beta.example/rss', 'https://beta.example')").lastrowid
        f3 = conn.execute("INSERT INTO Feed (title, xml_url, site_url) VALUES ('Gamma', 'https://gamma.example/rss', 'https://gamma.example')").lastrowid
        f4 = conn.execute("INSERT INTO Feed (title, xml_url, site_url) VALUES ('Delta', 'https://delta.example/rss', 'https://delta.example')").lastrowid
        f5 = conn.execute("INSERT INTO Feed (title, xml_url, site_url) VALUES ('Eps', 'https://eps.example/rss', 'https://eps.example')").lastrowid

    body = "Parliament debated the new energy subsidy package in detail today. " * 25
    a1 = add_article(feed_id, "Energy bill sparks debate", content=body)
    a2 = add_article(feed_id, "Energy bill vote scheduled for Friday", content=body + " Lawmakers expect a tight margin.")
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
        # Ensure a1 & a2 are marked ok + have a story_id so min_total >= 2 triggers cleanly.
        conn.execute("UPDATE Article SET content_class = 'ok', quality = 7.5 WHERE id IN (?, ?)", (a1, a2))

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

    monkeypatch.setattr(llm_mod, "structured", fake_structured)
    monkeypatch.setattr(config, "MEDIA_ANALYSIS_ENABLED", True)

    res = media_analysis.run(max_articles=6, respect_budget=True)
    assert res["analyzed"] >= 1
    assert all("example.com" not in p and "beta.example" not in p for p in seen_prompts)

    # When an explicit cap is configured (e.g. 8%), exceeding it pauses background sampling.
    monkeypatch.setattr(config, "MEDIA_ANALYSIS_MAX_LLM_SHARE", 0.08)
    llm_mod.record_usage("qwen3-27b-IQ3", "story", in_tokens=900, out_tokens=100)
    llm_mod.record_usage("qwen3-27b-IQ3", "analysis", in_tokens=150, out_tokens=50)  # 200/1200 = 16.7% > 8%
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

        # 5 shared stories so framing_delta (n>=5) and similar_outlets trigger.
        for i in range(5):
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
            # ProPublica: self-mention ("ProPublica"), mixed Trump (4 pos, 1 neg -> 80% -> net favored),
            # clear criticized ("Coal", 5 neg), clickbait=5 on 2/5 -> 40%, opinionated on 3/5 -> 60%.
            conn.execute(
                "INSERT INTO ArticleBias (article_id, outlet, political, economic_axis, social_axis, tone, clickbait, favored, criticized) "
                "VALUES (?, 'propublica.org', 1, ?, -0.2, ?, ?, ?, ?)",
                (
                    a1,
                    -0.3 - 0.05 * i,
                    "opinionated" if i < 3 else "factual",
                    5 if i < 2 else 1,
                    '["ProPublica", "Trump"]' if i < 4 else '["ProPublica"]',
                    '["Coal"]' if i < 4 else '["Donald Trump", "Coal"]',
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

        monkeypatch.setattr(config, "MEDIA_ANALYSIS_MAX_PER_OUTLET_30D", 5)
        cands = media_analysis._pick_candidates(conn, 5, respect_budget=True)
        # propublica.org already has 5 samples (at cap), upvoterss.olli.info is non-publisher -> 0 picked!
        assert cands == []

    ov = media_analysis.outlets_overview(days=30)
    assert ov["fleet_median"]["econ"] is not None
    pp = next(o for o in ov["outlets"] if o["outlet"] == "propublica.org")
    # Self-mention filtered out; Trump (4 pos, 1 neg) is net favored (never also in criticized); Coal is criticized.
    fav_names = [e["name"] for e in pp["favored"]]
    crit_names = [e["name"] for e in pp["criticized"]]
    assert "ProPublica" not in fav_names
    assert "Donald Trump" in fav_names and "Donald Trump" not in crit_names
    assert "Coal" in crit_names
    assert pp["clickbait_pct"] == 40
    assert pp["non_factual_pct"] == 60
    assert pp["econ_std"] is not None and pp["econ_std"] > 0
    assert pp["framing_delta"] is not None and pp["framing_delta"]["econ"] < 0
    assert pp["framing_delta"]["low_confidence"] is True

    det = media_analysis.outlet_detail("propublica.org", days=30)
    assert det["similar_outlets"][0]["outlet"] == "faz.net"
    assert det["feeds"][0]["fulltext_pct"] == 100


def test_analytics_consistency_shrinkage_clock_skew_and_compass_n(temp_db):
    from app import analytics

    analytics.clear_cache()
    media_analysis.invalidate_cache()

    # effective_pub_dt guards midnight-rounded, future-skewed, and >7d backdated timestamps.
    c = "2026-12-14 12:00:00"
    assert media_analysis.effective_pub_dt("2026-12-14 00:00:00", c) == db.parse_ts(c)
    assert media_analysis.effective_pub_dt("2026-12-14 15:00:00", c) == db.parse_ts(c)
    assert media_analysis.effective_pub_dt("2026-12-01 10:00:00", c) == db.parse_ts(c)
    # Timezone-aware ISO string is converted to naive UTC before comparison.
    assert media_analysis.effective_pub_dt("2026-12-14T13:30:00+02:00", c) == db.parse_ts("2026-12-14 11:30:00")

    with db.get_conn() as conn:
        f_fast = conn.execute("INSERT INTO Feed (title, xml_url, site_url, category) VALUES ('Fast', 'https://fast.example/rss', 'https://fast.example', 'News')").lastrowid
        f_slow = conn.execute("INSERT INTO Feed (title, xml_url, site_url, category) VALUES ('Slow', 'https://slow.example/rss', 'https://slow.example', 'News')").lastrowid
        f_tiny = conn.execute("INSERT INTO Feed (title, xml_url, site_url, category) VALUES ('Tiny', 'https://tiny.example/rss', 'https://tiny.example', 'News')").lastrowid

        now = db.utcnow()
        # 3 corroborated stories: Fast is always first (0m lag), Slow is 30m later.
        # Add a thin paywall teaser (quality 2.0) and a duplicate (quality 1.0) to Fast — both must be ignored for avg_quality.
        for i in range(3):
            sid = conn.execute(
                "INSERT INTO Story (headline, summary, tags, metrics, quality_score, news_at) "
                "VALUES (?, 'S', '[\"news\"]', '{}', 8.0, ?)",
                (f"Story {i}", now),
            ).lastrowid
            t_fast = f"2026-12-14 10:0{i}:00"
            t_slow = f"2026-12-14 10:3{i}:00"
            t_created = f"2026-12-14 11:0{i}:00"
            a_fast = conn.execute(
                "INSERT INTO Article (feed_id, story_id, url, title, content_raw, content_class, quality, published_date, created_at) "
                "VALUES (?, ?, ?, ?, ?, 'ok', 8.0, ?, ?)",
                (f_fast, sid, f"https://fast.example/{i}", f"F{i}", "x" * 300, t_fast, t_created),
            ).lastrowid
            conn.execute(
                "INSERT INTO Article (feed_id, story_id, url, title, content_raw, content_class, quality, duplicate_of, published_date, created_at) "
                "VALUES (?, ?, ?, ?, ?, 'ok', 1.0, ?, ?, ?)",
                (f_fast, sid, f"https://fast.example/dup/{i}", f"FD{i}", "x" * 300, a_fast, t_fast, t_created),
            )
            conn.execute(
                "INSERT INTO Article (feed_id, story_id, url, title, content_raw, content_class, quality, published_date, created_at) "
                "VALUES (?, ?, ?, ?, ?, 'thin', 2.0, ?, ?)",
                (f_fast, sid, f"https://fast.example/thin/{i}", f"FT{i}", "short", t_fast, t_created),
            )
            conn.execute(
                "INSERT INTO Article (feed_id, story_id, url, title, content_raw, content_class, quality, published_date, created_at) "
                "VALUES (?, ?, ?, ?, ?, 'ok', 6.0, ?, ?)",
                (f_slow, sid, f"https://slow.example/{i}", f"S{i}", "x" * 300, t_slow, t_created),
            )
            # Political bias where social_axis is NULL on 2 of 3 samples -> political_n=3, econ_n=3, soc_n=1, compass_n=1.
            conn.execute(
                "INSERT INTO ArticleBias (article_id, outlet, political, economic_axis, social_axis, tone, clickbait, favored, criticized) "
                "VALUES (?, 'fast.example', 1, 0.2, ?, 'factual', 1, '[]', '[]')",
                (a_fast, 0.4 if i == 0 else None),
            )

        # Tiny outlet with 1 article of quality 10.0: raw avg=10.0, but shrunk must be damped toward corpus prior (< 8.5).
        s_tiny = conn.execute(
            "INSERT INTO Story (headline, summary, tags, metrics, quality_score, news_at) "
            "VALUES ('Tiny Story', 'S', '[]', '{}', NULL, ?)",
            (now,),
        ).lastrowid
        conn.execute(
            "INSERT INTO Article (feed_id, story_id, url, title, content_raw, content_class, quality) "
            "VALUES (?, ?, 'https://tiny.example/1', 'T1', ?, 'ok', 10.0)",
            (f_tiny, s_tiny, "x" * 300),
        )

    ov = analytics.overview(days=30)
    mo = media_analysis.outlets_overview(days=30)
    qs_by = {x["outlet"]: x for x in ov["quality_speed"]}
    mo_by = {x["outlet"]: x for x in mo["outlets"]}

    # Quality & median lag match identically between both tabs (thin & duplicate excluded).
    assert qs_by["fast.example"]["avg_quality"] == 8.0 == mo_by["fast.example"]["avg_quality"]
    assert qs_by["fast.example"]["median_lag_min"] == 0.0 == mo_by["fast.example"]["median_lag_min"]
    assert qs_by["slow.example"]["median_lag_min"] == 30.0 == mo_by["slow.example"]["median_lag_min"]

    # NULL story quality_score was NOT fabricated as 5.0 into corpus avg_quality (3 stories @ 8.0 -> 8.0).
    assert ov["totals"]["avg_quality"] == 8.0

    # Bayesian shrinkage dampens the 1-article 10.0 outlet.
    assert mo_by["tiny.example"]["avg_quality"] == 10.0
    assert mo_by["tiny.example"]["quality_shrunk"] < 8.5

    # compass_n reflects min(econ_n, soc_n), not inflated political_n.
    assert mo_by["fast.example"]["political_n"] == 3
    assert mo_by["fast.example"]["econ_n"] == 3
    assert mo_by["fast.example"]["soc_n"] == 1
    assert mo_by["fast.example"]["compass_n"] == 1

    # Outlet overlap includes Jaccard overlap_pct (fast & slow share all 3 of their 3 stories -> 100%).
    pair = next(p for p in ov["outlet_overlap"] if {p["a"], p["b"]} == {"fast.example", "slow.example"})
    assert pair["shared"] == 3 and pair["overlap_pct"] == 100.0


def test_tone_breakdown_and_sample_window_filtering(temp_db):
    media_analysis.invalidate_cache()
    with db.get_conn() as conn:
        fid = conn.execute(
            "INSERT INTO Feed (title, xml_url, site_url, category) VALUES ('CCC', 'https://ccc.de/rss', 'https://ccc.de', 'Tech')"
        ).lastrowid
        sid = conn.execute(
            "INSERT INTO Story (headline, summary, tags, metrics, quality_score, news_at) "
            "VALUES ('Security Advisory', 'S', '[\"security\"]', '{}', 8.0, datetime('now'))"
        ).lastrowid
        tones = [
            ("factual", 0, 1, "-1 days"),
            ("opinionated", 1, 2, "-2 days"),
            ("emotional", 0, 3, "-3 days"),
            ("alarmist", 1, 5, "-4 days"),
            ("alarmist", 1, 6, "-20 days"),  # outside 7d window, inside 30d window
        ]
        for idx, (tone, pol, cb, age) in enumerate(tones):
            aid = conn.execute(
                "INSERT INTO Article (feed_id, story_id, url, title, content_raw, content_class, quality, created_at) "
                "VALUES (?, ?, ?, ?, ?, 'ok', 8.0, datetime('now', ?))",
                (fid, sid, f"https://ccc.de/{idx}", f"Advisory {idx}", "x" * 300, age),
            ).lastrowid
            conn.execute(
                "INSERT INTO ArticleBias (article_id, outlet, political, economic_axis, social_axis, tone, clickbait, favored, criticized, analyzed_at) "
                "VALUES (?, 'ccc.de', ?, NULL, NULL, ?, ?, '[]', '[]', datetime('now', ?))",
                (aid, pol, tone, cb, age),
            )

    ov7 = media_analysis.outlets_overview(days=7)
    ccc7 = next(o for o in ov7["outlets"] if o["outlet"] == "ccc.de")
    assert ccc7["analyzed"] == 4
    assert ccc7["factual_pct"] == 25
    assert ccc7["opinionated_pct"] == 25
    assert ccc7["emotional_pct"] == 25
    assert ccc7["alarmist_pct"] == 25
    assert ccc7["sensational_pct"] == 50
    assert ccc7["political_pct"] == 50
    assert ccc7["non_factual_pct"] == 75

    # Detail samples respect the selected days window (4 in 7d, 5 in 30d).
    det7 = media_analysis.outlet_detail("ccc.de", days=7)
    assert len(det7["samples"]) == 4
    det30 = media_analysis.outlet_detail("ccc.de", days=30)
    assert len(det30["samples"]) == 5
    assert det30["summary"]["alarmist_pct"] == 40


def test_media_analysis_political_framed_pct_fleet_prior_and_blind_spot_lang(temp_db, monkeypatch):
    media_analysis.invalidate_cache()
    monkeypatch.setattr(config, "TRANSLATION_ENABLED", True)
    with db.get_conn() as conn:
        f_a = conn.execute("INSERT INTO Feed (title, xml_url, site_url, category) VALUES ('A', 'https://a.example/rss', 'https://a.example', 'News')").lastrowid
        others = [
            conn.execute(
                "INSERT INTO Feed (title, xml_url, site_url, category) VALUES (?, ?, ?, 'News')",
                (f"O{i}", f"https://o{i}.example/rss", f"https://o{i}.example"),
            ).lastrowid
            for i in range(4)
        ]
        s_main = conn.execute(
            "INSERT INTO Story (headline, summary, tags, metrics, quality_score, news_at) "
            "VALUES ('Main', 'S', '[]', '{}', 7.0, datetime('now'))"
        ).lastrowid
        a1 = conn.execute(
            "INSERT INTO Article (feed_id, story_id, url, title, content_raw, content_class, quality) "
            "VALUES (?, ?, 'https://a.example/1', 'Econ only', ?, 'ok', 7.0)",
            (f_a, s_main, "x" * 300),
        ).lastrowid
        a2 = conn.execute(
            "INSERT INTO Article (feed_id, story_id, url, title, content_raw, content_class, quality) "
            "VALUES (?, ?, 'https://a.example/2', 'Soc only', ?, 'ok', 7.0)",
            (f_a, s_main, "x" * 300),
        ).lastrowid
        # 2 political articles: one econ-only, one soc-only -> political_framed_pct must be 100%, not 50%.
        conn.execute(
            "INSERT INTO ArticleBias (article_id, outlet, political, economic_axis, social_axis, tone, clickbait, favored, criticized) "
            "VALUES (?, 'a.example', 1, -0.5, NULL, 'factual', 1, '[]', '[]')",
            (a1,),
        )
        conn.execute(
            "INSERT INTO ArticleBias (article_id, outlet, political, economic_axis, social_axis, tone, clickbait, favored, criticized) "
            "VALUES (?, 'a.example', 1, NULL, -0.5, 'factual', 1, '[]', '[]')",
            (a2,),
        )
        # Blind spot story covered by 4 other outlets, with German translation.
        s_blind = conn.execute(
            "INSERT INTO Story (headline, summary, tags, metrics, quality_score, news_at) "
            "VALUES ('Missed EN Headline', 'S', '[]', '{\"urgency_level\": 8}', 8.0, datetime('now'))"
        ).lastrowid
        conn.execute(
            "INSERT INTO StoryTranslation (story_id, lang, headline, summary) "
            "VALUES (?, 'de', 'Verpasste DE Headline', 'S')",
            (s_blind,),
        )
        for fid in others:
            conn.execute(
                "INSERT INTO Article (feed_id, story_id, url, title, content_raw, content_class, quality) "
                "VALUES (?, ?, ?, 'T', ?, 'ok', 7.0)",
                (fid, s_blind, f"https://o{fid}.example/b", "x" * 300),
            )

    det_de = media_analysis.outlet_detail("a.example", days=30, lang="de")
    assert det_de is not None
    assert det_de["summary"]["political_framed_pct"] == 100
    # Fleet prior is -0.5 (only outlet with econ=-0.5), so econ_shrunk stays -0.5 instead of shrinking to 0.0.
    assert det_de["summary"]["econ_shrunk"] == -0.5
    assert det_de["blind_spots"][0]["headline"] == "Verpasste DE Headline"



