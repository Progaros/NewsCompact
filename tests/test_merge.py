from app import db, merge, pipeline

from conftest import add_article


def _make_two_stories(feed_id, llm):
    """Two stories about the same event, split because the verifier said no at ingest time."""
    add_article(feed_id, "Quake strikes city")
    pipeline.process_pending()
    llm.verdict = "UNRELATED"
    add_article(feed_id, "Quake aftershocks")
    add_article(feed_id, "Quake rescue teams")
    pipeline.process_pending()
    with db.get_conn() as conn:
        assert conn.execute("SELECT count(*) FROM Story").fetchone()[0] >= 2


def test_merge_pass_folds_verified_duplicates(feed_id, llm):
    _make_two_stories(feed_id, llm)
    llm.verdict = "EXACT_MATCH"
    result = merge.run()
    assert result["merged"] >= 1
    with db.get_conn() as conn:
        assert conn.execute("SELECT count(DISTINCT story_id) FROM Article").fetchone()[0] == 1
        assert conn.execute("SELECT count(*) FROM Story").fetchone()[0] == 1
        assert conn.execute("SELECT count(*) FROM Article WHERE t_merge_s IS NOT NULL").fetchone()[0] >= 1


def test_story_links_follow_merges_until_deletion(feed_id, llm, client):
    from app import retention

    _make_two_stories(feed_id, llm)
    with db.get_conn() as conn:
        ids = [r[0] for r in conn.execute("SELECT id FROM Story ORDER BY id")]
        merge._absorb(conn, ids[0], ids[-1])
    assert client.get(f"/api/stories/{ids[-1]}?view=default").json()["id"] == ids[0]
    # Read, feedback and chat on the merged-away id resolve to the surviving story.
    assert client.post(f"/api/stories/{ids[-1]}/read").status_code == 200
    assert client.get(f"/api/stories/{ids[0]}").json()["read"] == "read"
    assert client.post("/api/feedback", json={"story_id": ids[-1], "kind": "up"}).status_code == 200
    assert client.get(f"/api/stories/{ids[0]}").json()["vote"] == "up"
    assert client.post(f"/api/stories/{ids[-1]}/chat", json={"message": "Hi", "web_search": False}).status_code == 200
    assert len(client.get(f"/api/stories/{ids[0]}/chat").json()["messages"]) == 2

    llm.verdict = "UNRELATED"
    add_article(feed_id, "Volcano erupts")
    pipeline.process_pending()
    with db.get_conn() as conn:
        newest = conn.execute("SELECT max(id) FROM Story").fetchone()[0]
        assert newest > ids[-1]  # the merged-away id is not reused
        merge._absorb(conn, newest, ids[0])
    for sid in (ids[0], ids[-1]):
        assert client.get(f"/api/stories/{sid}?view=default").json()["id"] == newest

    with db.get_conn() as conn:
        conn.execute("UPDATE Story SET updated_at = datetime('now', '-400 days') WHERE id = ?", (newest,))
    retention.run()
    assert client.get(f"/api/stories/{ids[-1]}?view=default").status_code == 404


def test_absorb_keeps_the_newer_vote_and_resurfaces_moved_updates(feed_id, llm):
    from app import scoring

    _make_two_stories(feed_id, llm)
    with db.get_conn() as conn:
        keep, drop = [r[0] for r in conn.execute("SELECT id FROM Story ORDER BY id")][:2]
        conn.execute("INSERT INTO FeedbackLog (user_id, story_id, kind) VALUES (1, ?, 'up')", (keep,))
        conn.execute("INSERT INTO FeedbackLog (user_id, story_id, kind) VALUES (1, ?, 'down')", (drop,))
        conn.execute("INSERT INTO StoryRead (user_id, story_id, read_at) VALUES (1, ?, datetime('now', '-1 hours'))",
                     (keep,))
        conn.execute("UPDATE Story SET material_at = datetime('now', '-2 hours') WHERE id = ?", (keep,))
        conn.execute("INSERT INTO StoryUpdate (story_id, significance, facts) VALUES (?, 2, '[\"Toll rises\"]')",
                     (drop,))
        merge._absorb(conn, keep, drop)
        assert scoring.vote_states(conn, 1) == {keep: "down"}
        state = scoring.read_states(conn, 1)[keep]
    assert state["read"] == "updated" and state["changes"] == ["Toll rises"]


def test_merge_reaches_stories_older_than_the_cluster_window(feed_id, llm):
    _make_two_stories(feed_id, llm)
    with db.get_conn() as conn:
        oldest = conn.execute("SELECT min(id) FROM Story").fetchone()[0]
        conn.execute("UPDATE Story SET updated_at = datetime('now', '-60 hours'), merge_checked_at = datetime('now') "
                     "WHERE id = ?", (oldest,))
    llm.verdict = "EXACT_MATCH"
    assert merge.run()["merged"] >= 1
    with db.get_conn() as conn:
        assert conn.execute("SELECT count(*) FROM Story").fetchone()[0] == 1


def test_merge_pass_respects_rejection_and_marks_checked(feed_id, llm):
    _make_two_stories(feed_id, llm)
    result = merge.run()
    assert result["merged"] == 0 and result["verified"] >= 1
    llm.calls.clear()
    assert merge.run()["checked"] == 0  # unchanged stories are not re-checked
    assert llm.calls == []


def test_merge_budget(feed_id, llm, monkeypatch):
    from app import config

    _make_two_stories(feed_id, llm)
    monkeypatch.setattr(config, "MERGE_MAX_CHECKS_PER_RUN", 1)
    assert merge.run()["verified"] <= 1


def test_continuation_does_not_merge_stories(feed_id, llm):
    _make_two_stories(feed_id, llm)
    llm.verdict = "CONTINUING_DEVELOPMENT"
    result = merge.run()
    assert result["verified"] >= 1 and result["merged"] == 0


def test_merge_verdicts_are_remembered_until_a_story_changes(feed_id, llm):
    from app import clustering

    _make_two_stories(feed_id, llm)
    llm.verdict = "SAME_TOPIC_DISTINCT_EVENT"
    with db.get_conn() as conn:
        conn.execute("DELETE FROM StoryLink")
    assert merge.run()["verified"] >= 1
    with db.get_conn() as conn:
        links = conn.execute("SELECT a, b, relation, source FROM StoryLink").fetchall()
        assert links and all(tuple(r)[2:] == ("SAME_TOPIC_DISTINCT_EVENT", "merge") for r in links)
        a, b = links[0]["a"], links[0]["b"]
        assert b in [r["id"] for r in clustering.related_stories(conn, [a])[a]]
        conn.execute("UPDATE Story SET merge_checked_at = NULL")
    llm.calls.clear()
    assert merge.run()["verified"] == 0 and "verify" not in llm.calls  # same inputs (incl. same-second), same verdict
    with db.get_conn() as conn:
        # A non-material updated_at bump (sig 0/1) does NOT force re-verification.
        conn.execute("UPDATE Story SET merge_checked_at = NULL, updated_at = datetime('now', '+1 minutes') "
                     "WHERE id = ?", (a,))
    assert merge.run()["verified"] == 0
    with db.get_conn() as conn:
        # A material update (sig >= 2) invalidates the cached verdict and re-verifies.
        conn.execute("UPDATE Story SET merge_checked_at = NULL, material_at = datetime('now', '+2 minutes') "
                     "WHERE id = ?", (a,))
    assert merge.run()["verified"] >= 1  # a materially changed story is judged again


def test_merged_story_inherits_links_and_index_follows(feed_id, llm):
    from app import clustering, config

    _make_two_stories(feed_id, llm)
    with db.get_conn() as conn:
        ids = [r[0] for r in conn.execute("SELECT id FROM Story ORDER BY id")]
        other = conn.execute("INSERT INTO Story (headline, updated_at) VALUES ('Other quake', datetime('now'))").lastrowid
        clustering.link_stories(conn, ids[-1], other, "SAME_TOPIC_DISTINCT_EVENT", "article")
        merge._absorb(conn, ids[0], ids[-1])
        assert [r["id"] for r in clustering.related_stories(conn, [ids[0]])[ids[0]]] == [other]

        idx = merge._TermIndex(conn, "2000-01-01")
    idx.set(1001, "Zorblax Quixotic Merger announced")
    idx.set(1002, "Zorblax Quixotic Merger collapses")
    assert config.MERGE_LEXICAL_MIN_TERMS <= 3 and 1002 in idx.candidates(1001, None)
    idx.remove(1002)
    assert idx.candidates(1001, None) == set()


def test_shared_headline_terms_find_duplicates_embeddings_miss(feed_id, llm, monkeypatch):
    from app import config

    add_article(feed_id, "Wirtschaftsnobelpreis geht an zwei US-Forscher")
    add_article(feed_id, "Economics prize announced in Stockholm")
    pipeline.process_pending()  # different first words -> unrelated vectors -> two stories
    with db.get_conn() as conn:
        a, b = [r[0] for r in conn.execute("SELECT id FROM Story ORDER BY id")]
        conn.execute("UPDATE Story SET headline = 'Robert Hall and Michael Woodford awarded Nobel Prize', "
                     "news_at = datetime('now', '-3 hours') WHERE id = ?", (a,))
        conn.execute("UPDATE Story SET headline = 'Michael Woodford, Robert Hall win economics Nobel', "
                     "news_at = datetime('now', '-1 hours') WHERE id = ?", (b,))
    assert merge.headline_terms("Hall wins GLM-5.3 race in 2026.") == {"hall", "wins", "glm-5.3", "race", "2026"}

    monkeypatch.setattr(config, "MERGE_LEXICAL_MIN_TERMS", 99)
    assert merge.run()["verified"] == 0
    with db.get_conn() as conn:
        conn.execute("UPDATE Story SET merge_checked_at = NULL")
    monkeypatch.setattr(config, "MERGE_LEXICAL_MIN_TERMS", 3)
    assert merge.run()["merged"] == 1
    with db.get_conn() as conn:
        rows = conn.execute("SELECT news_at > datetime('now', '-2 hours') FROM Story").fetchall()
    assert len(rows) == 1 and rows[0][0] == 1  # the merged story keeps the newest news time


def test_link_stories_resolves_alias_and_skips_deleted_story(feed_id):
    from app import clustering

    with db.get_conn() as conn:
        s1 = conn.execute("INSERT INTO Story (headline) VALUES ('One')").lastrowid
        s2 = conn.execute("INSERT INTO Story (headline) VALUES ('Two')").lastrowid
        s3 = conn.execute("INSERT INTO Story (headline) VALUES ('Three')").lastrowid
        conn.execute("INSERT INTO StoryAlias (old_id, story_id) VALUES (?, ?)", (99999, s2))
        # Linking to a deleted/missing story must not raise IntegrityError.
        clustering.link_stories(conn, s1, 88888, "SAME_TOPIC_DISTINCT_EVENT", "article")
        assert conn.execute("SELECT count(*) FROM StoryLink").fetchone()[0] == 0
        # Linking to an aliased story resolves to the surviving story.
        clustering.link_stories(conn, s1, 99999, "SAME_TOPIC_DISTINCT_EVENT", "article")
        rows = conn.execute("SELECT a, b FROM StoryLink").fetchall()
        assert [tuple(r) for r in rows] == [tuple(sorted((s1, s2)))]
        # Linking an alias that resolves to the same story is a no-op.
        clustering.link_stories(conn, s2, 99999, "SAME_TOPIC_DISTINCT_EVENT", "article")
        assert conn.execute("SELECT count(*) FROM StoryLink").fetchone()[0] == 1
        assert s3 is not None
