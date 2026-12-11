"""Two-tier retention: keep the database bounded while preserving long-term memory.

Tier 1 (``RETENTION_DAYS``, default 30 d):
  Stories without an update for RETENTION_DAYS are retired together with their
  raw articles, vectors and chat; unassigned articles (pending, skipped, disabled
  feeds, dead letter) go after the same age. Deleted URLs are remembered as
  tombstones so feeds that still list them don't re-ingest them. Votes survive
  (FeedbackLog snapshots headline + tags).

Tier 2 (``RETENTION_SKELETON_DAYS``, default 365 d):
  Before a story with a headline and summary is deleted, a compact StorySkeleton
  (headline, summary, tags, entities, compacted update timeline and normalized
  centroid embedding) is archived so Prompt 2 can retrieve long-term context for
  recurring stories, trials, elections and multi-month arcs.
"""
from __future__ import annotations

import datetime as dt
import json
import logging
import math
import sqlite3
from typing import Any

from . import config, db

log = logging.getLogger("news.retention")

_TOMBSTONE_DAYS = 30
_MAX_SKELETON_FACTS = 15


def _ago(days: float) -> str:
    return (dt.datetime.now(dt.UTC) - dt.timedelta(days=days)).strftime("%Y-%m-%d %H:%M:%S")


def _normalize(vec: list[float]) -> list[float]:
    n = math.sqrt(sum(x * x for x in vec))
    return [x / n for x in vec] if n > 0 else vec


def _dot(a: list[float], b: list[float]) -> float:
    return sum(x * y for x, y in zip(a, b))


def _story_embedding_blob(conn: sqlite3.Connection, story_id: int) -> bytes | None:
    """Reuse StoryVector if cached, else compute the normalized mean of member Article_Vectors."""
    row = conn.execute("SELECT embedding FROM StoryVector WHERE story_id = ?", (story_id,)).fetchone()
    if row is not None and row["embedding"]:
        return row["embedding"]
    vecs = [
        db.unpack_floats(r["embedding"])
        for r in conn.execute(
            f"SELECT v.embedding FROM {db.VECTOR_TABLE} v JOIN Article a ON a.id = v.article_id "
            "WHERE a.story_id = ? AND a.duplicate_of IS NULL ORDER BY a.created_at DESC LIMIT 8",
            (story_id,),
        )
        if r["embedding"]
    ]
    if not vecs:
        return None
    dim = len(vecs[0])
    mean = [sum(v[i] for v in vecs) / len(vecs) for i in range(dim)]
    return db.pack_floats(_normalize(mean))


def _archive_story_skeleton(conn: sqlite3.Connection, story_id: int) -> bool:
    """Persist a compact StorySkeleton before deleting an aged-out Story."""
    s = conn.execute(
        "SELECT id, headline, summary, tags, entities, metrics, created_at, updated_at "
        "FROM Story WHERE id = ?",
        (story_id,),
    ).fetchone()
    if s is None or not (s["headline"] or "").strip() or not (s["summary"] or "").strip():
        return False
    # Compact the story's update timeline into at most _MAX_SKELETON_FACTS distinct facts.
    facts: list[str] = []
    seen: set[str] = set()
    for u in conn.execute(
        "SELECT facts FROM StoryUpdate WHERE story_id = ? ORDER BY COALESCE(event_at, created_at) DESC",
        (story_id,),
    ):
        for f in db.json_list(u["facts"]):
            if isinstance(f, str):
                cleaned = " ".join(f.split())
                key = cleaned.casefold()
                if cleaned and key not in seen:
                    seen.add(key)
                    facts.append(cleaned)
                    if len(facts) >= _MAX_SKELETON_FACTS:
                        break
        if len(facts) >= _MAX_SKELETON_FACTS:
            break
    facts.reverse()  # chronological order
    emb = _story_embedding_blob(conn, story_id)
    conn.execute(
        "INSERT OR REPLACE INTO StorySkeleton "
        "(story_id, headline, summary, tags, entities, facts, metrics, created_at, updated_at, embedding) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (
            s["id"], s["headline"], s["summary"],
            s["tags"] or "[]", s["entities"] or "[]",
            json.dumps(facts, ensure_ascii=False), s["metrics"] or "{}",
            s["created_at"] or db.utcnow(), s["updated_at"] or s["created_at"] or db.utcnow(),
            emb,
        ),
    )
    return True


def historical_context(
    conn: sqlite3.Connection,
    vec: list[float] | None,
    *,
    exclude_story_id: int | None = None,
    entities: list[str] | None = None,
    min_sim: float | None = None,
    max_items: int | None = None,
) -> list[dict[str, Any]]:
    """Retrieve up to ``max_items`` highly similar prior stories (from StorySkeleton and
    archived/older Story rows) to provide retrieval-bounded background context for Prompt 2.
    """
    if not config.HISTORY_CONTEXT_ENABLED:
        return []
    threshold = config.HISTORY_CONTEXT_MIN_SIM if min_sim is None else min_sim
    limit = config.HISTORY_CONTEXT_MAX_ITEMS if max_items is None else max_items
    if limit <= 0 or vec is None:
        return []
    q = _normalize(vec)
    q_entities = {e.casefold() for e in (entities or []) if isinstance(e, str) and e.strip()}
    candidates: list[dict[str, Any]] = []

    # 1) Compact long-term StorySkeletons (already-retired stories, never the live story)
    for row in conn.execute(
        "SELECT story_id, headline, summary, entities, facts, updated_at, embedding "
        "FROM StorySkeleton WHERE embedding IS NOT NULL"
    ):
        emb = db.unpack_floats(row["embedding"])
        if len(emb) != len(q):
            continue
        sim = _dot(q, emb)
        row_ents = {e.casefold() for e in db.json_list(row["entities"]) if isinstance(e, str)}
        if q_entities and row_ents and (q_entities & row_ents):
            sim = min(1.0, sim + 0.03)  # slight boost when sharing a canonical named entity
        if sim >= threshold:
            candidates.append({
                "story_id": row["story_id"],
                "headline": row["headline"],
                "summary": row["summary"],
                "facts": db.json_list(row["facts"])[-3:],
                "updated_at": row["updated_at"],
                "similarity": round(sim, 3),
                "source": "skeleton",
            })

    # 2) Older active/archived Stories (> STORY_ACTIVE_DAYS old) with cached StoryVector
    older_cutoff = _ago(config.STORY_ACTIVE_DAYS)
    for row in conn.execute(
        "SELECT s.id, s.headline, s.summary, s.entities, s.updated_at, sv.embedding "
        "FROM Story s JOIN StoryVector sv ON sv.story_id = s.id "
        "WHERE s.headline IS NOT NULL AND COALESCE(s.news_at, s.updated_at) < ?",
        (older_cutoff,),
    ):
        if exclude_story_id is not None and row["id"] == exclude_story_id:
            continue
        emb = db.unpack_floats(row["embedding"])
        if len(emb) != len(q):
            continue
        sim = _dot(q, emb)
        row_ents = {e.casefold() for e in db.json_list(row["entities"]) if isinstance(e, str)}
        if q_entities and row_ents and (q_entities & row_ents):
            sim = min(1.0, sim + 0.03)
        if sim >= threshold:
            candidates.append({
                "story_id": row["id"],
                "headline": row["headline"],
                "summary": row["summary"],
                "facts": [],
                "updated_at": row["updated_at"],
                "similarity": round(sim, 3),
                "source": "archive",
            })

    candidates.sort(key=lambda c: (-c["similarity"], c["updated_at"] or ""))
    return candidates[:limit]


def run() -> dict[str, int]:
    result = {"stories": 0, "articles": 0, "skeletons_saved": 0, "skeletons_deleted": 0}
    if config.RETENTION_DAYS <= 0:
        return result
    cutoff = _ago(config.RETENTION_DAYS)
    with db.get_conn() as conn:
        with db.immediate(conn):
            stories = [r[0] for r in conn.execute(
                "SELECT id FROM Story WHERE COALESCE(updated_at, created_at) < ?", (cutoff,))]
            saved = 0
            if config.RETENTION_SKELETON_DAYS > 0:
                for sid in stories:
                    if _archive_story_skeleton(conn, sid):
                        saved += 1
            articles = conn.execute(
                "SELECT id, url FROM Article WHERE story_id IN (SELECT id FROM Story WHERE "
                "COALESCE(updated_at, created_at) < ?) OR (story_id IS NULL AND created_at < ?)",
                (cutoff, cutoff),
            ).fetchall()
            conn.executemany("INSERT OR IGNORE INTO ArticleTombstone (url) VALUES (?)",
                             [(r["url"],) for r in articles if r["url"]])
            # article_vector_delete trigger removes matching Article_Vectors rows on DELETE.
            conn.executemany("DELETE FROM Article WHERE id = ?", [(r["id"],) for r in articles])
            conn.executemany("DELETE FROM Story WHERE id = ? AND COALESCE(updated_at, created_at) < ?",
                             [(sid, cutoff) for sid in stories])
            conn.execute("DELETE FROM ArticleTombstone WHERE deleted_at < ?", (_ago(_TOMBSTONE_DAYS),))
            deleted_skeletons = 0
            if config.RETENTION_SKELETON_DAYS > 0:
                deleted_skeletons = conn.execute(
                    "DELETE FROM StorySkeleton WHERE COALESCE(updated_at, archived_at) < ?",
                    (_ago(config.RETENTION_SKELETON_DAYS),),
                ).rowcount
    result.update(stories=len(stories), articles=len(articles),
                  skeletons_saved=saved, skeletons_deleted=deleted_skeletons)
    if articles or stories or deleted_skeletons:
        db.reclaim_space()
        log.info("retention: deleted %d stories (%d skeletons saved, %d expired) and %d articles older than %g days",
                 len(stories), saved, deleted_skeletons, len(articles), config.RETENTION_DAYS)
    return result
