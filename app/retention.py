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

import array
import datetime as dt
import json
import logging
import math
import sqlite3
import threading
from typing import Any

from . import config, db

log = logging.getLogger("news.retention")

_TOMBSTONE_DAYS = 30
_MAX_SKELETON_FACTS = 15
_skeleton_cache_lock = threading.Lock()
# Cache key: (db_path_str, row_count, max_archived_at) -> list of (story_id, array('f'), entities_frozenset, updated_at)
_skeleton_cache_key: tuple[str, int, str] | None = None
_skeleton_cache_rows: list[tuple[int, array.array, frozenset[str], str]] = []


def _ago(days: float) -> str:
    return (dt.datetime.now(dt.UTC) - dt.timedelta(days=days)).strftime("%Y-%m-%d %H:%M:%S")


def _normalize(vec: list[float]) -> list[float]:
    n = math.sqrt(math.sumprod(vec, vec))
    return [x / n for x in vec] if n > 0 else vec


def _dot(a: list[float] | array.array, b: list[float] | array.array) -> float:
    return math.sumprod(a, b)


def _unpack_array(blob: bytes) -> array.array:
    arr = array.array("f")
    arr.frombytes(blob)
    return arr


def _load_skeleton_index(conn: sqlite3.Connection) -> list[tuple[int, array.array, frozenset[str], str]]:
    global _skeleton_cache_key, _skeleton_cache_rows
    meta = conn.execute(
        "SELECT COUNT(*), COALESCE(MAX(archived_at), '') FROM StorySkeleton WHERE embedding IS NOT NULL"
    ).fetchone()
    key = (str(config.DB_PATH), int(meta[0]), str(meta[1]))
    with _skeleton_cache_lock:
        if _skeleton_cache_key == key:
            return _skeleton_cache_rows
    rows: list[tuple[int, array.array, frozenset[str], str]] = []
    for row in conn.execute(
        "SELECT story_id, entities, updated_at, embedding FROM StorySkeleton WHERE embedding IS NOT NULL"
    ):
        emb = _unpack_array(row["embedding"])
        ents = frozenset(e.casefold() for e in db.json_list(row["entities"]) if isinstance(e, str))
        rows.append((int(row["story_id"]), emb, ents, row["updated_at"] or ""))
    with _skeleton_cache_lock:
        _skeleton_cache_key = key
        _skeleton_cache_rows = rows
    return rows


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
    q_len = len(q)
    q_entities = {e.casefold() for e in (entities or []) if isinstance(e, str) and e.strip()}
    pre_threshold = threshold - (0.03 if q_entities else 0.0)
    skel_hits: list[tuple[float, int, str]] = []

    # 1) Compact long-term StorySkeletons (cached unpacked float32 vectors + C sumprod)
    for story_id, emb, row_ents, updated_at in _load_skeleton_index(conn):
        if len(emb) != q_len:
            continue
        sim = _dot(q, emb)
        if sim < pre_threshold:
            continue
        if q_entities and row_ents and (q_entities & row_ents):
            sim = min(1.0, sim + 0.03)  # slight boost when sharing a canonical named entity
        if sim >= threshold:
            skel_hits.append((sim, story_id, updated_at))

    candidates: list[dict[str, Any]] = []
    if skel_hits:
        skel_hits.sort(key=lambda x: (-x[0], x[2]))
        top_skel = skel_hits[:limit]
        marks = ",".join("?" * len(top_skel))
        by_id = {
            int(r["story_id"]): r
            for r in conn.execute(
                f"SELECT story_id, headline, summary, facts, updated_at FROM StorySkeleton WHERE story_id IN ({marks})",
                [sid for _, sid, _ in top_skel],
            )
        }
        for sim, sid, _ in top_skel:
            row = by_id.get(sid)
            if row is None:
                continue
            candidates.append({
                "story_id": sid,
                "headline": row["headline"],
                "summary": row["summary"],
                "facts": db.json_list(row["facts"])[-3:],
                "updated_at": row["updated_at"],
                "similarity": round(sim, 3),
                "source": "skeleton",
            })

    # 2) Older active/archived Stories (> STORY_ACTIVE_DAYS old) with cached StoryVector
    older_cutoff = _ago(config.STORY_ACTIVE_DAYS)
    arch_hits: list[tuple[float, int, str]] = []
    for row in conn.execute(
        "SELECT s.id, s.entities, s.updated_at, sv.embedding "
        "FROM Story s JOIN StoryVector sv ON sv.story_id = s.id "
        "WHERE s.headline IS NOT NULL AND COALESCE(s.news_at, s.updated_at) < ?",
        (older_cutoff,),
    ):
        sid = int(row["id"])
        if exclude_story_id is not None and sid == exclude_story_id:
            continue
        emb = _unpack_array(row["embedding"])
        if len(emb) != q_len:
            continue
        sim = _dot(q, emb)
        if sim < pre_threshold:
            continue
        if q_entities:
            row_ents = {e.casefold() for e in db.json_list(row["entities"]) if isinstance(e, str)}
            if row_ents and (q_entities & row_ents):
                sim = min(1.0, sim + 0.03)
        if sim >= threshold:
            arch_hits.append((sim, sid, row["updated_at"] or ""))

    if arch_hits:
        arch_hits.sort(key=lambda x: (-x[0], x[2]))
        top_arch = arch_hits[:limit]
        marks = ",".join("?" * len(top_arch))
        by_id = {
            int(r["id"]): r
            for r in conn.execute(
                f"SELECT id, headline, summary, updated_at FROM Story WHERE id IN ({marks})",
                [sid for _, sid, _ in top_arch],
            )
        }
        for sim, sid, _ in top_arch:
            row = by_id.get(sid)
            if row is None:
                continue
            candidates.append({
                "story_id": sid,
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
