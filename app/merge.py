"""Recall merge: fold duplicate stories together while the pipeline is idle.

Clustering favours precision, so the same event often ends up as two stories
(1 126 of 1 259 stories were single-article). After the queue drains, a few
recently updated, not-yet-checked stories are compared with their nearest
neighbour stories (vec0 KNN over their anchors); candidates above
MERGE_SIM_THRESHOLD go through the same event verifier as new articles.
Spend per run is capped at MERGE_MAX_CHECKS_PER_RUN verifier calls plus one
Prompt 2 rewrite per merge.

Embeddings miss cross-language and title-only copies (a German body vs. an
English headline), so stories that share several distinctive headline terms
(names, numbers — rare within the window) are verified first as well.
"""
from __future__ import annotations

import collections
import logging
import re
import sqlite3
import time
from collections.abc import Callable

import httpx

from . import clustering, config, db, harness, health, llm, story

log = logging.getLogger("news.merge")

_WORD = re.compile(r"[^\W_]+(?:[-.][^\W_]+)*")
_STOPWORDS = frozenset(["with", "from", "that", "this", "have", "will", "been", "were", "their", "they", "them", "into", "over", "after", "amid", "about", "under", "than", "more", "most", "some", "what", "when", "where", "which", "while", "your", "other", "also", "just", "only", "very", "says", "said", "über", "unter", "nicht", "eine", "einer", "eines", "einem", "einen", "dass", "sich", "auch", "nach", "beim", "vom", "zum", "zur", "mehr", "wird", "werden"])


def headline_terms(headline: str | None) -> set[str]:
    """Content words of a headline: 4+ letters, or anything with a digit ("GLM-5.3", "2026")."""
    return {w for w in _WORD.findall((headline or "").casefold())
            if w not in _STOPWORDS and (len(w) >= 4 or (len(w) >= 2 and any(c.isdigit() for c in w)))}


class _TermIndex:
    """Distinctive headline terms (document frequency <= MERGE_LEXICAL_MAX_DF) of the window's stories.

    Kept current during a run: merged stories are removed, rewritten headlines re-indexed.
    """

    def __init__(self, conn: sqlite3.Connection, since: str):
        rows = conn.execute("SELECT id, headline FROM Story WHERE headline IS NOT NULL AND updated_at >= ?",
                            (since,)).fetchall()
        self.raw: dict[int, set[str]] = {}
        self.df: collections.Counter[str] = collections.Counter()
        self.by_term: dict[str, set[int]] = collections.defaultdict(set)
        for r in rows:
            self.set(r["id"], r["headline"])

    def remove(self, story_id: int) -> None:
        for w in self.raw.pop(story_id, ()):
            self.df[w] -= 1
            self.by_term[w].discard(story_id)

    def set(self, story_id: int, headline: str | None) -> None:
        self.remove(story_id)
        self.raw[story_id] = headline_terms(headline)
        for w in self.raw[story_id]:
            self.df[w] += 1
            self.by_term[w].add(story_id)

    def _distinctive(self, terms: set[str]) -> set[str]:
        return {w for w in terms if 0 < self.df[w] <= config.MERGE_LEXICAL_MAX_DF}

    def candidates(self, story_id: int, headline: str | None) -> set[int]:
        mine = self._distinctive(self.raw.get(story_id) or headline_terms(headline))
        shared = collections.Counter(sid for w in mine for sid in self.by_term[w] if sid != story_id)
        return {sid for sid, n in shared.items() if n >= config.MERGE_LEXICAL_MIN_TERMS}


def _absorb(conn: sqlite3.Connection, keep: int, drop: int) -> list[int]:
    """Move everything from story ``drop`` into ``keep`` and delete ``drop``."""
    moved = [r[0] for r in conn.execute("SELECT id FROM Article WHERE story_id = ?", (drop,))]
    conn.execute("UPDATE Article SET story_id = ? WHERE story_id = ?", (keep, drop))
    # A user who voted on both stories keeps the newer vote.
    conn.execute("DELETE FROM FeedbackLog WHERE id IN (SELECT MIN(d.id, k.id) FROM FeedbackLog d "
                 "JOIN FeedbackLog k ON k.user_id = d.user_id AND k.story_id = ? WHERE d.story_id = ?)", (keep, drop))
    conn.execute("UPDATE FeedbackLog SET story_id = ? WHERE story_id = ?", (keep, drop))
    # A user who read both stories keeps the newer read_at timestamp.
    conn.execute(
        "UPDATE StoryRead SET read_at = MAX(read_at, COALESCE((SELECT d.read_at FROM StoryRead d "
        "WHERE d.user_id = StoryRead.user_id AND d.story_id = ?), read_at)) WHERE story_id = ?",
        (drop, keep),
    )
    conn.execute("UPDATE OR IGNORE StoryRead SET story_id = ? WHERE story_id = ?", (keep, drop))
    conn.execute("UPDATE StoryUpdate SET story_id = ? WHERE story_id = ?", (keep, drop))
    # The merge rewrite is unrated; material updates moved over from ``drop`` still resurface read stories.
    conn.execute("UPDATE Story SET material_at = (SELECT MAX(t) FROM (SELECT material_at AS t FROM Story WHERE id = ?1 "
                 "UNION ALL SELECT created_at FROM StoryUpdate WHERE story_id = ?1 AND significance >= ?2)) WHERE id = ?1",
                 (keep, config.READ_RESURFACE_SIGNIFICANCE))
    conn.execute("UPDATE ChatSession SET story_id = ? WHERE story_id = ? AND user_id NOT IN "
                 "(SELECT user_id FROM ChatSession WHERE story_id = ?)", (keep, drop, keep))
    conn.execute("UPDATE Watch SET story_id = ? WHERE story_id = ? AND user_id NOT IN "
                 "(SELECT user_id FROM Watch WHERE kind = 'story' AND story_id = ?)", (keep, drop, keep))
    conn.execute("UPDATE Story SET news_at = MAX(COALESCE(news_at, ''), "
                 "COALESCE((SELECT news_at FROM Story WHERE id = ?), '')) WHERE id = ?", (drop, keep))
    # Invalidate keep's prior non-split 'merge' verdicts since keep's content is changing.
    conn.execute("DELETE FROM StoryLink WHERE (a = ? OR b = ?) AND source = 'merge'", (keep, keep))
    for other, relation, source, at in conn.execute(
        "SELECT CASE WHEN a = ? THEN b ELSE a END, relation, source, checked_at FROM StoryLink "
        "WHERE a = ? OR b = ?", (drop, drop, drop)).fetchall():
        if other == keep or source == "merge":
            continue
        existing = conn.execute("SELECT source FROM StoryLink WHERE a = ? AND b = ?",
                                sorted((keep, other))).fetchone()
        if existing is None or (source == "split" and existing[0] != "split"):
            clustering.link_stories(conn, keep, other, relation, source, at)
    conn.execute("UPDATE StoryAlias SET story_id = ? WHERE story_id = ?", (keep, drop))
    conn.execute("INSERT OR REPLACE INTO StoryAlias (old_id, story_id) VALUES (?, ?)", (drop, keep))
    conn.execute("DELETE FROM Story WHERE id = ?", (drop,))
    return moved


def _size(conn: sqlite3.Connection, story_id: int) -> int:
    return conn.execute("SELECT count(*) FROM Article WHERE story_id = ?", (story_id,)).fetchone()[0]


def _check(conn: sqlite3.Connection, s: sqlite3.Row, since: str,
           index: _TermIndex, anchors: clustering.AnchorCache) -> tuple[bool, int | None, int | None]:
    """Returns (verifier_called, keep, drop). ``since`` bounds the embedding candidates."""
    anchors.conn = conn
    best: dict[int, float] = {}
    for vec in anchors(s["id"])[: config.MERGE_ANCHORS_PER_STORY]:
        for sid, sim in clustering.nearest_stories(conn, vec, anchors, since=since, exclude=s["id"]):
            best[sid] = max(best.get(sid, -1.0), sim)
    lexical = frozenset(sid for sid in index.candidates(s["id"], s["headline"])
                        if conn.execute("SELECT 1 FROM Story WHERE id = ?", (sid,)).fetchone())
    cands = [(sid, sim) for sid, sim in best.items() if sim >= config.MERGE_SIM_THRESHOLD]
    cands += [(sid, best.get(sid, 0.0)) for sid in lexical if best.get(sid, 0.0) < config.MERGE_SIM_THRESHOLD]
    # Pairs judged after both stories last changed would get the same verdict again.
    cands = [(sid, sim) for sid, sim in cands if not clustering.merge_settled(conn, s["id"], sid)]
    if not cands:
        return False, None, None
    max_lex_priority = max(1, config.CLUSTER_VERIFY_MAX_CANDIDATES - 1)
    lex_priority = frozenset(
        sorted((sid for sid, _ in cands if sid in lexical), key=lambda sid: -best.get(sid, 0.0))[:max_lex_priority]
    )
    verdicts: dict[int, str] = {}
    target, _ = clustering.verify(conn, s["headline"] or "", s["summary"] or "", cands,
                                  config.MERGE_SIM_THRESHOLD, f"story={s['id']}",
                                  accept=harness.STORY_MERGE_CLASSES, priority=lex_priority, verdicts=verdicts)
    for sid, cls in verdicts.items():
        if cls not in harness.STORY_MERGE_CLASSES:
            clustering.link_stories(conn, s["id"], sid, cls, "merge")
    if target is None:
        return True, None, None
    # Keep the bigger story (older on ties) so its id / chat / votes survive.
    a, b = (s["id"], _size(conn, s["id"])), (target, _size(conn, target))
    keep, drop = (a, b) if (a[1], -a[0]) > (b[1], -b[0]) else (b, a)
    return True, keep[0], drop[0]


def run(should_stop: Callable[[], bool] = lambda: False) -> dict[str, int]:
    result = {"checked": 0, "verified": 0, "merged": 0}
    if not config.MERGE_ENABLED or config.CLUSTER_MODE != "two_stage" or not llm.available():
        return result
    since = clustering.window_cutoff()
    candidates_since = clustering.window_cutoff(max(config.MERGE_CANDIDATE_WINDOW_HOURS, config.CLUSTER_WINDOW_HOURS))
    with db.get_conn() as conn:
        todo = conn.execute(
            "SELECT id FROM Story WHERE headline IS NOT NULL AND updated_at >= ? "
            "AND (merge_checked_at IS NULL OR merge_checked_at < updated_at) "
            "ORDER BY updated_at DESC LIMIT ?",
            (since, config.MERGE_MAX_CHECKS_PER_RUN * 4),
        ).fetchall()
        index = _TermIndex(conn, since)
    anchors = clustering.AnchorCache()
    for row in todo:
        if should_stop() or result["verified"] >= config.MERGE_MAX_CHECKS_PER_RUN:
            break
        t0 = time.perf_counter()
        with db.get_conn() as conn:
            s = conn.execute("SELECT id, headline, summary FROM Story WHERE id = ?", (row["id"],)).fetchone()
            if s is None:  # absorbed earlier in this run
                continue
            result["checked"] += 1
            try:
                verified, keep, drop = _check(conn, s, candidates_since, index, anchors)
            except (httpx.TimeoutException, *llm.UNAVAILABLE_ERRORS) as e:
                log.warning("merge pass paused at story %s: %s", s["id"], type(e).__name__)
                break
            except Exception:
                log.exception("merge check failed for story %s", s["id"])
                conn.execute("UPDATE Story SET merge_checked_at = datetime('now') WHERE id = ?", (s["id"],))
                continue
            result["verified"] += int(verified)
            conn.execute("UPDATE Story SET merge_checked_at = datetime('now') WHERE id = ?", (s["id"],))
            if keep is None:
                continue
            try:
                with db.immediate(conn):
                    moved = _absorb(conn, keep, drop)
            except Exception:
                log.exception("merge absorb failed for %s -> %s", drop, keep)
                continue
            try:
                story.update_story(conn, keep, force_full=True)
            except Exception:
                log.exception("prompt2 after merge failed for story %s", keep)
            index.remove(drop)
            index.set(keep, conn.execute("SELECT headline FROM Story WHERE id = ?", (keep,)).fetchone()[0])
            secs = time.perf_counter() - t0
            for aid in moved:
                conn.execute("UPDATE Article SET t_merge_s = ? WHERE id = ?", (secs, aid))
            health.record_drift(conn, merges=1)
            result["merged"] += 1
            log.info("merged story %s into %s (%d articles, %.1fs)", drop, keep, len(moved), secs)
    return result
