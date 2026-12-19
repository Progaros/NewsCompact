import datetime as dt
import json
import math

import pytest
from conftest import add_article

from app import config, db, scoring, tags


def _story(conn, headline="H", quality=6.0, updated="-1 hours", tags=("ai",), metrics=None):
    sid = conn.execute(
        "INSERT INTO Story (headline, summary, tags, metrics, quality_score, updated_at) "
        "VALUES (?, 'S', ?, ?, ?, datetime('now', ?))",
        (headline, json.dumps(list(tags)), json.dumps(metrics or {"urgency_level": 5}), quality, updated),
    ).lastrowid
    return sid


def _ranked(conn, **kw):
    return {i["story"]["id"]: i for i in scoring.ranked_stories(conn, **kw)}


def test_components():
    assert scoring.coverage_score(0) == 0.0
    assert scoring.coverage_score(2) == pytest.approx(1 - math.exp(-1))
    gains = [scoring.coverage_score(n + 1) - scoring.coverage_score(n) for n in range(6)]
    assert gains == sorted(gains, reverse=True)  # each extra outlet adds less
    assert scoring.soft_cap(-0.2) == 0 and scoring.soft_cap(0.5) == 0.5
    assert scoring.soft_cap(1.0) < scoring.soft_cap(1.3) < 1.0  # no tie at the top
    assert scoring.distance_score({"location": "Munich, Germany"}) == 1.0
    assert scoring.distance_score({"location": "Berlin, Germany"}) == 0.6
    assert scoring.distance_score({"language": config.USER_LANGUAGE}) == 0.35
    assert scoring.distance_score({}) == 0.0
    home = {"home_city": "Berlin", "home_country": "", "language": "en"}
    assert scoring.distance_score({"location": "Berlin, Germany"}, home) == 1.0
    assert scoring.distance_score({"location": "Munich, Germany"}, home) == 0.6  # country falls back
    assert scoring.distance_score({"language": config.USER_LANGUAGE}, home) == 0.0
    assert scoring.geo_score(["bavaria"], {}, {"interest_regions": ["bavaria"], "language": "xx"}) == (
        0.5, "region", ["bavaria"])


def test_ranking_archive_search_tag_and_min_quality(feed_id):
    with db.get_conn() as conn:
        fresh = _story(conn, "Fresh flood news", tags=("weather",))
        weak = _story(conn, "Weak gossip", quality=2.0)
        old = _story(conn, "Old story", updated=f"-{int(config.STORY_ACTIVE_DAYS) + 1} days")
        for sid in (fresh, weak, old):
            aid = add_article(feed_id, f"a{sid}")
            conn.execute("UPDATE Article SET story_id = ? WHERE id = ?", (sid, aid))

        ids = lambda items: [i["story"]["id"] for i in items]  # noqa: E731
        assert set(ids(scoring.ranked_stories(conn))) == {fresh, weak}
        assert ids(scoring.ranked_stories(conn, archived=True)) == [old]
        assert ids(scoring.ranked_stories(conn, query="flood")) == [fresh]
        assert ids(scoring.ranked_stories(conn, query="100%")) == []
        assert ids(scoring.ranked_stories(conn, tag="Weather")) == [fresh]

    scoring.update_profile({"min_quality": 5})
    with db.get_conn() as conn:
        assert ids(scoring.ranked_stories(conn)) == [fresh]


def test_source_trust_weights_credibility(feed_id):
    with db.get_conn() as conn:
        social, news = _story(conn, "Social"), _story(conn, "News")
        for i in range(3):
            fid = conn.execute("INSERT INTO Feed (title, xml_url, category) VALUES (?, ?, 'Reddit')",
                               (f"r{i}", f"https://r{i}.example/rss")).lastrowid
            conn.execute("UPDATE Article SET story_id = ? WHERE id = ?", (social, add_article(fid, f"post {i}")))
        wire = _feed(conn, "wire", "Institutions")
        conn.execute("UPDATE Article SET story_id = ? WHERE id = ?", (news, add_article(wire, "wire")))
        ranked = {i["story"]["id"]: i for i in scoring.ranked_stories(conn)}
    assert ranked[social]["source_count"] == 3 and ranked[social]["relevance"]["outlet_trust"] == 0.6
    assert ranked[news]["relevance"]["coverage"] == 0.39
    assert ranked[social]["relevance"]["coverage"] < ranked[news]["relevance"]["coverage"]

    scoring.update_profile(source_weights={"Reddit": 1.0})
    with db.get_conn() as conn:
        ranked = {i["story"]["id"]: i for i in scoring.ranked_stories(conn)}
    assert ranked[social]["relevance"]["coverage"] == 0.78


def _feed(conn, title, category, site=None):
    return conn.execute("INSERT INTO Feed (title, xml_url, site_url, category) VALUES (?, ?, ?, ?)",
                        (title, f"https://{title}.example/rss", site, category)).lastrowid


def _attach(conn, sid, fid, title, quality):
    aid = add_article(fid, title)
    conn.execute("UPDATE Article SET story_id = ?, quality = ? WHERE id = ?", (sid, quality, aid))


def test_weighted_median():
    assert scoring.weighted_median([(3, 1), (8, 1)]) == 5.5
    assert scoring.weighted_median([(3, 1), (5, 1), (8, 1)]) == 5
    assert scoring.weighted_median([(3, 0.3)] * 5 + [(8, 1.0)] * 2) == 8
    assert scoring.weighted_median([(3, 0)]) is None


def test_low_trust_reposts_dont_water_down_quality(feed_id):
    with db.get_conn() as conn:
        sid = _story(conn, quality=3.0)
        _attach(conn, sid, _feed(conn, "wire", "Institutions"), "wire report", 8)
        for i in range(3):
            _attach(conn, sid, _feed(conn, f"r{i}", "Reddit"), f"repost {i}", 3)
        item = scoring.ranked_stories(conn)[0]
    assert item["quality"] == 8 and item["relevance"]["quality"] == 8.0
    scoring.update_profile({"min_quality": 7})
    with db.get_conn() as conn:
        assert [i["story"]["id"] for i in scoring.ranked_stories(conn)] == [sid]


def test_cross_feed_copies_count_once_in_quality(feed_id):
    from app import story

    with db.get_conn() as conn:
        sid = _story(conn)
        wire = add_article(feed_id, "wire copy")
        conn.execute("UPDATE Article SET story_id = ?, quality = 3 WHERE id = ?", (sid, wire))
        for i in range(3):
            aid = add_article(_feed(conn, f"c{i}", "News"), f"copy {i}")
            conn.execute("UPDATE Article SET story_id = ?, quality = 3, duplicate_of = ? WHERE id = ?", (sid, wire, aid))
        _attach(conn, sid, feed_id, "report one", 8)
        _attach(conn, sid, feed_id, "report two", 8)
        item = scoring.ranked_stories(conn)[0]
        story.refresh_quality(conn, sid)
        stored = conn.execute("SELECT quality_score FROM Story WHERE id = ?", (sid,)).fetchone()[0]
    assert item["quality"] == 8 and stored == 8 and item["outlet_count"] == 4


def test_feeds_of_one_outlet_count_once(feed_id):
    with db.get_conn() as conn:
        sid = _story(conn)
        for i in range(3):
            _attach(conn, sid, _feed(conn, f"dlf{i}", "Institutions", site="https://www.deutschlandfunk.de/x"), f"dlf {i}", 6)
        item = scoring.ranked_stories(conn)[0]
    assert item["source_count"] == 3 and item["outlet_count"] == 1 and item["relevance"]["outlet_trust"] == 1.0


def test_unknown_category_uses_source_trust_default():
    with db.get_conn() as conn:
        fid = _feed(conn, "mystery", "UnknownCategory")
        assert scoring.feed_defaults(conn)[fid] == config.SOURCE_TRUST_DEFAULT == 0.501


def test_feed_subdomains_and_outlet_groups_are_one_outlet(monkeypatch):
    monkeypatch.setattr(config, "OUTLET_GROUPS", {"deutschlandfunkkultur.de": "deutschlandfunk.de"})
    assert scoring.outlet_key(None, "https://feeds.bbci.co.uk/news/rss.xml") == "bbci.co.uk"
    assert scoring.outlet_key(None, "https://nachrichtenfeeds.br.de/rdf") == "br.de"
    assert scoring.outlet_key("https://www.deutschlandfunkkultur.de/", None) == "deutschlandfunk.de"
    assert scoring.outlet_key(None, "https://googleprojectzero.blogspot.com/feeds") == "googleprojectzero.blogspot.com"
    assert scoring.outlet_key(None, "https://feeds.feedburner.com/netzwelt") == "feedburner.com/netzwelt"
    assert scoring.outlet_key(None, "https://feeds.feedburner.com/IntelligenceOnline") == "feedburner.com/intelligenceonline"
    assert scoring.outlet_key("https://www.intelligenceonline.com", "https://feeds.feedburner.com/IntelligenceOnline") == "intelligenceonline.com"


def test_region_hits_match_whole_words():
    prefs = {"locations": ["us"], "interest_regions": ["bavaria"]}
    assert scoring.region_hits(["music", "business"], prefs) == []
    assert scoring.region_hits(["us-politics", "bavaria"], prefs) == ["bavaria", "us"]


def test_freshness_is_multiplicative_and_status_dependent(feed_id):
    with db.get_conn() as conn:
        ids = {}
        for status, age in (("Ongoing", 0), ("Ongoing", 30), ("Breaking", 12), ("Resolved", 0)):
            sid = _story(conn, f"{status} {age}", updated=f"-{age} hours",
                         metrics={"urgency_level": 9, "status": status, "impact_scale": "Global"})
            conn.execute("UPDATE Story SET news_at = updated_at WHERE id = ?", (sid,))
            conn.execute("UPDATE Article SET story_id = ? WHERE id = ?", (sid, add_article(feed_id, f"a{sid}")))
            ids[(status, age)] = sid
        r = _ranked(conn)
    fresh, old = r[ids[("Ongoing", 0)]], r[ids[("Ongoing", 30)]]
    assert old["relevance"]["freshness"] == pytest.approx(0.5, abs=0.01)
    assert old["display"] < fresh["display"] * 0.55  # no amount of value outruns age
    assert r[ids[("Breaking", 12)]]["relevance"]["freshness"] == pytest.approx(0.5, abs=0.01)
    resolved = r[ids[("Resolved", 0)]]["relevance"]
    assert resolved["parts"]["urgency"] == pytest.approx(100 * config.W_PUB_URGENCY * config.RESOLVED_URGENCY_CAP, abs=0.1)
    assert all(0 <= i["display"] <= 100 for i in r.values())


def test_new_facts_raise_velocity_and_boost(feed_id):
    with db.get_conn() as conn:
        calm, busy = _story(conn, "Calm"), _story(conn, "Busy")
        for sid in (calm, busy):
            conn.execute("UPDATE Article SET story_id = ? WHERE id = ?", (sid, add_article(feed_id, f"a{sid}")))
        for _ in range(3):
            conn.execute("INSERT INTO StoryUpdate (story_id, significance, facts) VALUES (?, 3, '[\"x\"]')", (busy,))
        r = _ranked(conn)
    assert r[busy]["relevance"]["velocity"] > r[calm]["relevance"]["velocity"]
    assert r[busy]["relevance"]["updates_24h"] == 3 and r[busy]["relevance"]["parts"]["news"] > 0
    assert r[busy]["display"] > r[calm]["display"]


def test_minor_updates_barely_refresh_and_never_mask_major_ones(feed_id):
    old, now = "2026-10-26 00:00:00", "2026-10-26 10:00:00"
    assert scoring.refreshed_news_at(old, now, 1) == "2026-10-26 01:00:00"  # 10 % of the age back
    assert scoring.refreshed_news_at(old, now, 2) == "2026-10-26 05:00:00"
    assert scoring.refreshed_news_at(old, now, 3) == now
    assert scoring.refreshed_news_at(now, old, 3) == now  # never moves back
    assert scoring.refreshed_news_at(None, now, 0) == now
    with db.get_conn() as conn:
        major, chatter = _story(conn, "Major"), _story(conn, "Chatter")
        for sid in (major, chatter):
            conn.execute("UPDATE Article SET story_id = ? WHERE id = ?", (sid, add_article(feed_id, f"a{sid}")))
        conn.execute("INSERT INTO StoryUpdate (story_id, significance, facts) VALUES (?, 3, '[\"x\"]')", (major,))
        conn.execute("INSERT INTO StoryUpdate (story_id, significance, facts) VALUES (?, 1, '[\"y\"]')", (major,))
        for _ in range(5):
            conn.execute("INSERT INTO StoryUpdate (story_id, significance, facts) VALUES (?, 1, '[\"z\"]')", (chatter,))
        d = scoring.story_dynamics(conn)
    assert d[major]["boost"] == pytest.approx(config.UPDATE_BOOST, rel=0.01)  # the later minor one doesn't lower it
    assert d[major]["updates"] > d[chatter]["updates"]


def test_trigger_time_uses_publication_not_processing():
    from app import story

    now = dt.datetime.now(dt.UTC).replace(tzinfo=None)
    fmt = lambda t: t.strftime("%Y-%m-%d %H:%M:%S")  # noqa: E731
    seen = fmt(now - dt.timedelta(hours=1))
    arts = [{"id": 1, "created_at": seen, "published_date": fmt(now - dt.timedelta(hours=5))},
            {"id": 2, "created_at": seen, "published_date": fmt(now - dt.timedelta(days=9))},
            {"id": 3, "created_at": seen, "published_date": fmt(now + dt.timedelta(days=1))},
            {"id": 4, "created_at": seen, "published_date": None}]
    assert story.trigger_time(arts, 1) == fmt(now - dt.timedelta(hours=5))
    assert story.trigger_time(arts, 2) == fmt(now - dt.timedelta(hours=1 + config.TRIGGER_MAX_LAG_HOURS))
    assert story.trigger_time(arts, 3) <= fmt(dt.datetime.now(dt.UTC).replace(tzinfo=None))
    assert story.trigger_time(arts, 4) == seen


def test_read_stories_rank_lower_in_for_you_only(feed_id):
    from app import stories

    with db.get_conn() as conn:
        read, unread = _story(conn, "Read"), _story(conn, "Unread")
        for sid in (read, unread):
            conn.execute("UPDATE Article SET story_id = ? WHERE id = ?", (sid, add_article(feed_id, f"a{sid}")))
        stories.mark_read(conn, 1, read)
        mine = _ranked(conn, user_id=1)
        everyone = _ranked(conn, personal=False, user_id=1)
        kept = _ranked(conn, user_id=1, keep={read})
    assert mine[read]["relevance"]["reader"] == config.READER_FACTOR["read"]
    assert mine[read]["display"] == pytest.approx(mine[unread]["display"] * config.READER_FACTOR["read"], rel=0.01)
    assert everyone[read]["display"] == pytest.approx(everyone[unread]["display"], rel=0.01)
    assert kept[read]["display"] == pytest.approx(kept[unread]["display"], rel=0.01)  # read on this page: no jump


def test_diversity_moves_linked_story_below_a_different_one(feed_id):
    from app import diversity

    with db.get_conn() as conn:
        a, b, c = (_story(conn, h) for h in ("Quake hits", "Quake toll rises", "Election result"))
        conn.execute("INSERT INTO StoryLink (a, b, relation, source) VALUES (?, ?, 'CONTINUING_DEVELOPMENT', 'merge')",
                     (min(a, b), max(a, b)))
        items = [{"story": {"id": sid, "headline": f"h{sid}"}, "display": score, "relevance": {}}
                 for sid, score in ((a, 100), (b, 95), (c, 85))]
        out = diversity.rerank(conn, items)
    assert [i["story"]["id"] for i in out] == [a, c, b]
    assert out[2]["relevance"]["similar_to"]["id"] == a


def test_diversity_decays_repeated_single_outlet_but_not_multi_outlet(monkeypatch):
    from app import diversity

    monkeypatch.setattr(config, "DIVERSITY_OUTLET_DECAY", 0.8)
    with db.get_conn() as conn:
        f_ax1 = _feed(conn, "arXiv AI", "Journals", site="https://arxiv.org/list/cs.AI")
        f_ax2 = _feed(conn, "arXiv CR", "Journals", site="https://arxiv.org/list/cs.CR")
        f_other = _feed(conn, "Heise", "Tech", site="https://www.heise.de/")
        ax1, ax2, other, multi = (_story(conn, h) for h in ("Paper 1", "Paper 2", "News", "Big paper"))
        _attach(conn, ax1, f_ax1, "p1", 8)
        _attach(conn, ax2, f_ax2, "p2", 8)
        _attach(conn, other, f_other, "n1", 7)
        _attach(conn, multi, f_ax1, "m1", 8)
        _attach(conn, multi, f_other, "m2", 8)
        items = [{"story": {"id": sid, "headline": f"h{sid}"}, "display": score, "relevance": {}}
                 for sid, score in ((ax1, 100), (ax2, 95), (multi, 90), (other, 88))]
        out = diversity.rerank(conn, items)
    # ax1 stays #1; ax2 is decayed (95 * 0.8 = 76) below both multi (unpenalized, 90) and other (88).
    assert [i["story"]["id"] for i in out] == [ax1, multi, other, ax2]


def test_diversity_story_vectors_batches_and_invalidates_cache(feed_id):
    from app import diversity

    with db.get_conn() as conn:
        sid = _story(conn, "Vec story")
        a1 = add_article(feed_id, "a1", content="word " * 120)
        conn.execute("UPDATE Article SET story_id = ?, content_class = 'ok' WHERE id = ?", (sid, a1))
        v1 = [1.0] + [0.0] * (config.EMBED_DIM - 1)
        conn.execute(f"INSERT INTO {db.VECTOR_TABLE} (article_id, embedding) VALUES (?, ?)",
                     (a1, db.pack_floats(v1)))
        first = diversity.story_vectors(conn, [sid])[sid]
        cached = diversity.story_vectors(conn, [sid])[sid]
        assert first == cached
        a2 = add_article(feed_id, "a2", content="word " * 120)
        conn.execute("UPDATE Article SET story_id = ?, content_class = 'ok' WHERE id = ?", (sid, a2))
        v2 = [0.0, 1.0] + [0.0] * (config.EMBED_DIM - 2)
        conn.execute(f"INSERT INTO {db.VECTOR_TABLE} (article_id, embedding) VALUES (?, ?)",
                     (a2, db.pack_floats(v2)))
        updated = diversity.story_vectors(conn, [sid])[sid]
        assert updated != first and updated[1] > 0.5


def test_compare_rankings_script_demotes_minor_updates(feed_id):
    import importlib.util
    from pathlib import Path

    path = Path(__file__).resolve().parents[1] / "scripts" / "compare_rankings.py"
    spec = importlib.util.spec_from_file_location("compare_rankings", path)
    cmp = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(cmp)
    with db.get_conn() as conn:
        minor, steady = _story(conn, "Minor quote"), _story(conn, "Steady news")
        for sid in (minor, steady):
            conn.execute("UPDATE Article SET story_id = ? WHERE id = ?", (sid, add_article(feed_id, f"a{sid}")))
        conn.execute("UPDATE Story SET created_at = datetime('now', '-20 hours'), "
                     "news_at = datetime('now', '-1 hours') WHERE id = ?", (minor,))
        conn.execute("UPDATE Story SET created_at = datetime('now', '-3 hours'), "
                     "news_at = datetime('now', '-3 hours') WHERE id = ?", (steady,))
        conn.execute("INSERT INTO StoryUpdate (story_id, significance, facts, created_at) "
                     "VALUES (?, 1, '[\"a quote\"]', datetime('now', '-1 hours'))", (minor,))
        order = {name: [i["story"]["id"] for i in cmp.rank(conn, name, 1, False)] for name in cmp.VARIANTS}
        before = cmp.summarize(conn, cmp.rank(conn, "before", 1, False), 1)
        current = cmp.summarize(conn, cmp.rank(conn, "current", 1, False), 1, order["current"][:1])
    assert order["before"] == [minor, steady]
    assert order["current"] == order["strict"] == [steady, minor]
    assert before["minor"] == 1 and current["minor"] == 0 and current["moved"] == 0
    assert scoring.news_time({"news_at": "x", "updated_at": None}) == "x"  # override was undone


def test_tag_affinity_is_bounded_and_specific():
    profile = {"tag_weights": {"ai": 10, "macos": -8, "rust": 1}, "inferred_weights": {"germany": 3, "tollwood": 3}}
    sig = {s["tag"]: s for s in scoring.tag_signals(["ai", "macos", "rust", "germany", "tollwood"], profile,
                                                      (100, {"germany": 90, "tollwood": 1}))}
    assert sig["ai"]["signal"] == pytest.approx(math.tanh(2.5)) and sig["ai"]["source"] == "list"
    assert sig["germany"]["signal"] < sig["tollwood"]["signal"] / 3  # generic tags count little
    one = scoring.tag_affinity([sig["ai"]])
    assert one > 0.98 and scoring.tag_affinity([sig["ai"], sig["rust"]]) >= one  # an extra weak match never lowers
    assert abs(scoring.tag_affinity([sig["ai"], sig["macos"]])) < 0.05  # conflicting tags cancel
    many = [{"tag": str(i), "signal": 0.9, "source": "list"} for i in range(6)]
    assert scoring.tag_affinity(many) <= 1.0


def test_personal_value_is_bounded(feed_id):
    """A weak story with a perfect tag match can't beat a strong public story by more than W_AFFINITY."""
    with db.get_conn() as conn:
        weak = _story(conn, "Weak", quality=3.0, tags=("tollwood",), metrics={"urgency_level": 2, "impact_scale": "Local"})
        strong = _story(conn, "Strong", quality=9.0, tags=("war",), metrics={"urgency_level": 9, "impact_scale": "Global"})
        for sid in (weak, strong):
            conn.execute("UPDATE Article SET story_id = ? WHERE id = ?", (sid, add_article(feed_id, f"a{sid}")))
    scoring.update_profile(tag_weights={"tollwood": 10})
    with db.get_conn() as conn:
        r = _ranked(conn)
    assert r[weak]["relevance"]["parts"]["tags"] <= 100 * config.W_AFFINITY
    assert r[weak]["relevance"]["matches"] == [{"tag": "tollwood", "signal": 0.99, "source": "list"}]
    assert r[strong]["display"] > r[weak]["display"] - 100 * config.W_AFFINITY


def test_muted_tag_hides_story_from_personal_feed(feed_id):
    with db.get_conn() as conn:
        muted, kept = _story(conn, "Muted", tags=("baseball", "ai")), _story(conn, "Kept")
        for sid in (muted, kept):
            conn.execute("UPDATE Article SET story_id = ? WHERE id = ?", (sid, add_article(feed_id, f"a{sid}")))
    scoring.update_profile(tag_weights={"baseball": -10, "ai": 10})
    with db.get_conn() as conn:
        assert set(_ranked(conn)) == {kept}
        assert set(_ranked(conn, personal=False)) == {muted, kept}
        assert set(_ranked(conn, tag="baseball")) == {muted}  # an explicit tag filter still finds it


def test_votes_are_learned_not_written_to_the_tag_list(feed_id):
    with db.get_conn() as conn:
        sid = _story(conn, tags=("AI", "Climate"))
    scoring.update_profile(tag_weights={"ai": 3})
    profile = scoring.apply_feedback(sid, "up")
    assert profile["tag_weights"] == {"ai": 3.0}
    unit = config.VOTE_WEIGHT / math.sqrt(2)
    assert profile["inferred_weights"] == pytest.approx({"ai": unit, "climate": unit}, abs=0.01)
    switched = scoring.apply_feedback(sid, "down")
    assert switched["inferred_weights"] == pytest.approx({"ai": -unit, "climate": -unit}, abs=0.01)
    assert len(scoring.feedback_log()) == 1 and scoring.feedback_log()[0]["kind"] == "down"
    with db.get_conn() as conn:  # the tag list wins over what votes taught
        assert {s["tag"]: s["source"] for s in scoring.tag_signals(["ai", "climate"], switched)} == {
            "ai": "list", "climate": "learned"}
        conn.execute("UPDATE FeedbackLog SET created_at = datetime('now', '-90 days')")
        half = scoring.inferred_weights(conn, 1)
    assert half["climate"] == pytest.approx(-unit / 2, abs=0.01)  # down votes fade over 90 days
    cleared = scoring.apply_feedback(sid, None)
    assert cleared["inferred_weights"] == {} and scoring.feedback_log() == []
    assert scoring.apply_feedback(999, "up") is None
    updated = scoring.update_profile(tag_weights={"ai": 50})
    assert updated["tag_weights"] == {"ai": 10.0}


def test_story_chats_count_as_interest(feed_id):
    with db.get_conn() as conn:
        sid = _story(conn, tags=("rust",))
        conn.execute("INSERT INTO ChatSession (user_id, story_id, leaf_id) VALUES (1, ?, 1)", (sid,))
        assert scoring.inferred_weights(conn, 1) == pytest.approx({"rust": config.CHAT_WEIGHT})


def test_aliases_merge_tags_and_weights(feed_id):
    assert tags.normalize_tags(["München", "Munich", "KI", "Künstliche Intelligenz"]) == ["munich", "ai"]
    assert tags.merge_weights({"munchen": 10, "munich": 4, "politik": -3, "politics": 2}) == {
        "munich": 10.0, "politics": -3.0}
    with db.get_conn() as conn:
        conn.execute("INSERT INTO TagAlias (alias, canonical, status, method) VALUES "
                     "('datenschutz', 'privacy', 'approved', 'manual'), ('privacy', 'data privacy', 'approved', 'manual'), "
                     "('ruhr', 'germany', 'pending', 'manual')")
        tags.load_aliases(conn)
    try:
        assert tags.normalize_tags(["Datenschutz", "Privacy", "Ruhr"]) == ["data privacy", "ruhr"]  # chains resolve
        with db.get_conn() as conn:
            sid = _story(conn, tags=("Datenschutz",))
            conn.execute("UPDATE Article SET story_id = ? WHERE id = ?", (sid, add_article(feed_id, "a")))
        scoring.update_profile(tag_weights={"privacy": 5})
        assert scoring.get_user_profile()["tag_weights"] == {"data privacy": 5.0}
        with db.get_conn() as conn:
            assert _ranked(conn)[sid]["relevance"]["matches"][0]["tag"] == "data privacy"
    finally:
        tags.set_aliases({})
    tags.set_aliases({"a": "b", "b": "a"})  # cycles are dropped, not looped
    assert tags.normalize_tag("a") == "a"
    tags.set_aliases({})


def test_semantic_profile_boosts_meaning_match_and_respects_toggles(feed_id, monkeypatch):
    # Two orthogonal topic directions (dim 0 = chip/AI, dim 1 = sports).
    v_ai = [1.0] + [0.0] * (config.EMBED_DIM - 1)
    v_sports = [0.0, 1.0] + [0.0] * (config.EMBED_DIM - 2)

    with db.get_conn() as conn:
        # Liked story (AI), candidate story with NO overlapping tags (same AI vector), unrelated sports story.
        liked_sid = _story(conn, "Liked AI story", tags=("chips",))
        cand_ai = _story(conn, "New semiconductor fab opens", tags=("manufacturing",))
        cand_sports = _story(conn, "Local tennis tournament", tags=("tennis",))
        for sid, vec in ((liked_sid, v_ai), (cand_ai, v_ai), (cand_sports, v_sports)):
            aid = add_article(feed_id, f"art-{sid}", content="word " * 120)
            conn.execute("UPDATE Article SET story_id = ?, content_class = 'ok' WHERE id = ?", (sid, aid))
            conn.execute(f"INSERT INTO {db.VECTOR_TABLE} (article_id, embedding) VALUES (?, ?)",
                         (aid, db.pack_floats(vec)))
        # Also store a TagVector for 'ai' pointing in v_ai direction.
        conn.execute("INSERT INTO TagVector (tag, embedding) VALUES ('ai', ?)", (db.pack_floats(v_ai),))

    scoring.update_profile(preferences={"semantic_ranking": True}, tag_weights={"ai": 6})
    scoring.apply_feedback(liked_sid, "up")

    with db.get_conn() as conn:
        r = _ranked(conn)
    # cand_ai has no 'ai' or 'chips' tag, yet gets a positive semantic boost & explanation.
    assert r[cand_ai]["relevance"]["parts"].get("semantic", 0) > 0
    assert r[cand_ai]["relevance"]["semantic_match"]["label"] in ("#ai", "Liked AI story")
    assert r[cand_ai]["display"] > r[cand_sports]["display"]
    assert "semantic" not in r[cand_sports]["relevance"]["parts"]

    # Per-account toggle disables semantic matching cleanly.
    scoring.update_profile(preferences={"semantic_ranking": False})
    with db.get_conn() as conn:
        r_off = _ranked(conn)
    assert "semantic" not in r_off[cand_ai]["relevance"]["parts"]

    # Global NEWS_W_SEMANTIC=0 also disables it even when account toggle is True.
    scoring.update_profile(preferences={"semantic_ranking": True})
    monkeypatch.setattr(config, "W_SEMANTIC", 0.0)
    with db.get_conn() as conn:
        r_global_off = _ranked(conn)
    assert "semantic" not in r_global_off[cand_ai]["relevance"]["parts"]


def test_story_vector_persists_and_invalidates_on_article_change(temp_db):
    from app import diversity

    def unit(idx: int) -> list[float]:
        v = [0.0] * config.EMBED_DIM
        v[idx] = 1.0
        return v

    with db.get_conn() as conn:
        fid = conn.execute("INSERT INTO Feed (title, xml_url) VALUES ('F', 'https://f.test/rss')").lastrowid
        sid = _story(conn, "Vec Story", tags=())
        a1 = conn.execute(
            "INSERT INTO Article (feed_id, story_id, url, title, content_class, quality) "
            "VALUES (?, ?, 'https://f.test/1', 'A1', 'ok', 7)", (fid, sid)
        ).lastrowid
        conn.execute(f"INSERT INTO {db.VECTOR_TABLE} (article_id, embedding) VALUES (?, ?)",
                     (a1, db.pack_floats(unit(0))))

        diversity._vec_cache.clear()
        v1 = diversity.story_vectors(conn, [sid])[sid]
        assert abs(v1[0] - 1.0) < 1e-5
        assert conn.execute("SELECT count(*) FROM StoryVector WHERE story_id = ?", (sid,)).fetchone()[0] == 1

        # After RAM cache clear, StoryVector serves the cached centroid without touching Article_Vectors.
        diversity._vec_cache.clear()
        conn.execute(f"DELETE FROM {db.VECTOR_TABLE} WHERE article_id = ?", (a1,))
        v_persisted = diversity.story_vectors(conn, [sid])[sid]
        assert abs(v_persisted[0] - 1.0) < 1e-5

        # Adding a new article changes the member signature and recomputes StoryVector.
        conn.execute(f"INSERT INTO {db.VECTOR_TABLE} (article_id, embedding) VALUES (?, ?)",
                     (a1, db.pack_floats(unit(0))))
        a2 = conn.execute(
            "INSERT INTO Article (feed_id, story_id, url, title, content_class, quality) "
            "VALUES (?, ?, 'https://f.test/2', 'A2', 'ok', 7)", (fid, sid)
        ).lastrowid
        conn.execute(f"INSERT INTO {db.VECTOR_TABLE} (article_id, embedding) VALUES (?, ?)",
                     (a2, db.pack_floats(unit(1))))
        v2 = diversity.story_vectors(conn, [sid])[sid]
        assert abs(v2[0] - v2[1]) < 1e-5 and v2[1] > 0.7


def test_about_vector_persists_across_cache_clear(temp_db, monkeypatch):
    from app import llm, semantic_profile

    calls = 0

    def fake_embed(texts, **_kw):
        nonlocal calls
        calls += 1
        v = [0.0] * config.EMBED_DIM
        v[0] = 1.0
        return [v for _ in texts]

    monkeypatch.setattr(llm, "embed_texts", fake_embed)
    semantic_profile.clear_cache()

    with db.get_conn() as conn:
        v1 = semantic_profile._about_vector(conn, 1, "interested in distributed systems")
        assert v1 is not None and calls == 1

        # Simulate process restart: clear in-memory cache; DB AboutVector avoids re-calling Ollama.
        semantic_profile.clear_cache()
        v2 = semantic_profile._about_vector(conn, 1, "interested in distributed systems")
        assert v2 is not None and calls == 1


def test_read_states_scoped_and_list_counts(temp_db):
    from app import pipeline, stories

    with db.get_conn() as conn:
        s1 = _story(conn, "Story 1", tags=())
        s2 = _story(conn, "Story 2", tags=())
        stories.mark_read(conn, 1, s1)
        stories.mark_read(conn, 1, s2)

        scoped = scoring.read_states(conn, 1, story_ids=[s1])
        assert set(scoped) == {s1}
        assert scoring.read_states(conn, 1, story_ids=[]) == {}

        full = pipeline.counts(conn)
        light = pipeline.list_counts(conn)
        assert light == {
            "pending": full["pending"],
            "last_article": full["last_article"],
            "latest_news": full["latest_news"],
        }

