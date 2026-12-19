"""Per-article AI pipeline: embed → cluster → harness → Prompt 2.

Articles are processed serially (the single GPU chat stream is the
bottleneck). Every successful run stores per-stage wall times plus
``processed_at`` so /list can show both the work time and the queue wait.
"""
from __future__ import annotations

import collections
import logging
import re
import sqlite3
import time
from collections.abc import Callable
from typing import Any

import httpx

from . import clustering, config, content_quality, db, dedup, harness, health, ingest, llm, story, tags, watches

log = logging.getLogger("news.pipeline")

# Articles the pipeline will pick up. Broken and satire bodies are never processed
# (title-only boilerplate or parody outlets); disabled feeds wait until re-enabled.
PENDING_WHERE = (
    "a.story_id IS NULL AND a.duplicate_of IS NULL "
    "AND COALESCE(a.content_class, 'empty') NOT IN ('broken', 'satire') "
    "AND COALESCE(a.pipeline_failures, 0) < ? "
    "AND (a.retry_after IS NULL OR a.retry_after <= datetime('now')) "
    "AND a.feed_id IN (SELECT id FROM Feed WHERE enabled = 1)"
)


def pending_count(conn: sqlite3.Connection) -> int:
    return conn.execute(
        f"SELECT count(*) FROM Article a WHERE {PENDING_WHERE}", (config.PIPELINE_MAX_FAILURES,)
    ).fetchone()[0]


# Display status of an article row (needs Article a JOIN Feed f):
# duplicate | assigned | dead | skipped (broken/satire body or disabled feed) | pending.
STATUS_SQL = (
    "CASE WHEN a.duplicate_of IS NOT NULL THEN 'duplicate' "
    "WHEN a.story_id IS NOT NULL THEN 'assigned' "
    f"WHEN COALESCE(a.pipeline_failures, 0) >= {int(config.PIPELINE_MAX_FAILURES)} THEN 'dead' "
    "WHEN a.content_class IN ('broken', 'satire') OR f.enabled = 0 THEN 'skipped' "
    "ELSE 'pending' END"
)


def article_list(*, limit: int, offset: int = 0, order: str = "newest", status: str = "", query: str = "") -> dict[str, Any]:
    """Article rows with pipeline status and stage timings (the /list page); ``count`` ignores ``limit``."""
    direction = "ASC" if order == "oldest" else "DESC"
    where, params = [], []
    if status:
        where.append(f"({STATUS_SQL}) = ?")
        params.append(status)
    if query:
        like = "%" + query.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
        where.append("(a.title LIKE ? ESCAPE '\\' OR f.title LIKE ? ESCAPE '\\')")
        params += [like, like]
    where_sql = ("WHERE " + " AND ".join(where)) if where else ""
    base = f"FROM Article a JOIN Feed f ON f.id = a.feed_id {where_sql}"
    with db.get_conn() as conn:
        total = conn.execute(f"SELECT count(*) {base}", params).fetchone()[0]
        rows = conn.execute(
            f"""
            SELECT a.id, a.title, a.url, a.author, a.published_date, a.created_at,
                   a.processed_at, a.content_class, a.quality, a.story_id, f.title AS feed,
                   ({STATUS_SQL}) AS status,
                   a.t_embed_s, a.t_cluster_s, a.t_harness_s, a.t_story_s, a.t_wall_s, a.t_merge_s,
                   (julianday(a.processed_at) - julianday(a.created_at)) * 86400 AS latency_s
            {base}
            ORDER BY a.created_at {direction}, a.id {direction}
            LIMIT ? OFFSET ?
            """,
            (*params, limit, max(0, int(offset))),
        ).fetchall()
    articles = []
    for r in rows:
        latency, wall = r["latency_s"], r["t_wall_s"]
        articles.append({
            "id": r["id"],
            "title": r["title"],
            "url": r["url"],
            "feed": r["feed"],
            "author": r["author"],
            "published_date": r["published_date"],
            "created_at": r["created_at"],
            "processed_at": r["processed_at"],
            "class": r["content_class"],
            "quality": r["quality"],
            "story_id": r["story_id"],
            "status": r["status"],
            "timings": {
                "wait": max(0.0, latency - wall) if latency is not None and wall is not None else None,
                "embed": r["t_embed_s"],
                "cluster": r["t_cluster_s"],
                "harness": r["t_harness_s"],
                "story": r["t_story_s"],
                "wall": wall,
                "latency": latency,
                "merge": r["t_merge_s"],
            },
        })
    return {"count": total, "articles": articles}


def list_counts(conn: sqlite3.Connection) -> dict[str, Any]:
    """Lightweight header metadata for /api/stories (avoids full Article/Story table counts)."""
    row = conn.execute(
        "SELECT (SELECT MAX(created_at) FROM Article), "
        "(SELECT MAX(news_at) FROM Story WHERE headline IS NOT NULL)"
    ).fetchone()
    return {"pending": pending_count(conn), "last_article": row[0], "latest_news": row[1]}


def counts(conn: sqlite3.Connection) -> dict[str, Any]:
    """Totals for /api/health."""
    row = conn.execute(
        "SELECT (SELECT count(*) FROM Article), (SELECT count(*) FROM Story), "
        "(SELECT count(*) FROM Article WHERE story_id IS NULL AND COALESCE(pipeline_failures, 0) >= ?), "
        "(SELECT MAX(created_at) FROM Article), "
        "(SELECT MAX(news_at) FROM Story WHERE headline IS NOT NULL)",
        (config.PIPELINE_MAX_FAILURES,),
    ).fetchone()
    return {"articles": row[0], "stories": row[1], "pending": pending_count(conn), "dead_letter": row[2],
            "last_article": row[3], "latest_news": row[4]}


# --- self-healing (run before every batch) ---------------------------------
def repair_placeholder_stories() -> int:
    """Re-pend articles of NULL-headline stories (process died before Prompt 2 ran)."""
    with db.get_conn() as conn:
        ids = [r[0] for r in conn.execute("SELECT id FROM Story WHERE headline IS NULL")]
        for sid in ids:
            conn.execute("UPDATE Article SET story_id = NULL WHERE story_id = ?", (sid,))
            conn.execute("DELETE FROM Story WHERE id = ?", (sid,))
    if ids:
        log.info("repaired %d placeholder stories", len(ids))
    return len(ids)


def repair_boilerplate_bodies() -> int:
    """Re-extract bodies one feed served identically under several titles (site chrome, not the
    article) and re-pend those articles; stories that keep other members are rewritten.
    """
    with db.get_conn() as conn:
        arts = [dict(r) for r in conn.execute(
            "SELECT a.id, a.url, a.story_id, a.content_raw, f.enabled FROM Article a JOIN Feed f ON f.id = a.feed_id "
            "JOIN (SELECT feed_id, content_raw FROM Article WHERE content_raw != '' GROUP BY feed_id, content_raw "
            "      HAVING count(DISTINCT title) >= ?) g ON g.feed_id = a.feed_id AND g.content_raw = a.content_raw",
            (config.BOILERPLATE_MIN_TITLES,),
        )]
    if not arts or not llm.available():  # surviving stories need a Prompt 2 rewrite
        return 0
    bodies: dict[int, str] = {}
    for a in arts:
        body = ""
        if a["enabled"] and ingest._worth_fetching(a["url"]):
            try:
                body = content_quality.clean_body(ingest.fetch_page_text(a["url"]))
            except Exception as e:
                log.debug("re-extraction failed for %s: %s", a["url"], e)
        bodies[a["id"]] = body
    seen = collections.Counter(bodies.values())
    touched: set[int] = set()
    with db.get_conn() as conn:
        for a in arts:
            body = bodies[a["id"]]
            if body == a["content_raw"] or seen[body] > 1:
                body = ""
            conn.execute(
                "UPDATE Article SET content_raw = ?, content_class = ?, story_id = NULL, quality = NULL, "
                "pipeline_failures = 0, processed_at = NULL WHERE id = ?",
                (body, content_quality.classify(body), a["id"]),
            )
            conn.execute("UPDATE Article SET story_id = NULL WHERE duplicate_of = ?", (a["id"],))
            clustering.delete_embeddings(conn, [a["id"]])
            if a["story_id"] is not None:
                touched.add(a["story_id"])
        for sid in touched:
            try:
                story.update_story(conn, sid, force_full=True)
            except Exception:
                log.exception("rewrite after boilerplate repair failed for story %s", sid)
    log.info("repaired %d boilerplate bodies (%d stories touched)", len(arts), len(touched))
    return len(arts)


def reap_orphaned_stories() -> int:
    """Delete stories that lost all their articles."""
    with db.get_conn() as conn:
        n = conn.execute(
            "DELETE FROM Story WHERE NOT EXISTS (SELECT 1 FROM Article a WHERE a.story_id = Story.id)"
        ).rowcount
    if n:
        log.info("reaped %d orphaned stories", n)
    return n


# --- one article -----------------------------------------------------------
def _is_junk_join(conn: sqlite3.Connection, art: dict[str, Any], story_id: int) -> bool:
    """Skip Harness + Prompt 2 when a thin/empty teaser adds nothing worth two LLM calls:
    either joining a junk/thin-only story, or a paywall teaser joining an already
    corroborated full-text story (>= 2 ok articles with an existing summary)."""
    if art.get("content_class") not in ("thin", "empty"):
        return False
    s = conn.execute("SELECT quality_score, summary FROM Story WHERE id = ?", (story_id,)).fetchone()
    if s is not None and s["quality_score"] is not None and s["quality_score"] <= config.JUNK_SKIP_QUALITY_THRESHOLD:
        return True
    other_classes = [r[0] or "" for r in conn.execute(
        "SELECT content_class FROM Article WHERE story_id = ? AND id != ?", (story_id, art["id"])
    )]
    if set(other_classes) <= {"", "broken", "thin", "empty"}:
        return True
    ok_count = sum(1 for c in other_classes if c == "ok")
    return bool(ok_count >= 2 and s is not None and (s["summary"] or "").strip())


_WORDS = re.compile(r"\w+")


def _words(a: dict[str, Any] | sqlite3.Row) -> set[str]:
    return set(_WORDS.findall(f"{a['title'] or ''} {a['content_raw'] or ''}".casefold()))


def _copy_of(conn: sqlite3.Connection, art: dict[str, Any], vec: list[float], story_id: int) -> sqlite3.Row | None:
    """A member this article reprints: a very similar full text that already has every word of it.

    Such a join can't add a fact (one new word like "verurteilt" already disqualifies it), so
    Harness and Prompt 2 would only spend ~8 s confirming that.
    """
    if art.get("content_class") != "ok":
        return None
    v = clustering.normalize(vec)
    members = []
    for m in conn.execute("SELECT id, title, content_raw, quality FROM Article WHERE story_id = ? AND id != ? "
                          "AND duplicate_of IS NULL AND content_class = 'ok' AND quality IS NOT NULL",
                          (story_id, art["id"])):
        w = clustering.get_vector(conn, m["id"])
        if w is not None and (sim := clustering.dot(v, clustering.normalize(w))) >= config.COPY_SKIP_SIM:
            members.append((sim, m))
    words = _words(art)
    for sim, m in sorted(members, key=lambda x: -x[0]):
        m_words = _words(m)
        if words <= m_words:
            return m
        # Near-identical reprints (sim >= 0.985) may differ by 1-2 byline/timestamp words;
        # skip only when the text is substantial (>= 20 words) and >= 98% of words overlap.
        if sim >= 0.985 and len(words) >= 20:
            extra = len(words - m_words)
            if extra <= 2 and (len(words) - extra) / len(words) >= 0.98:
                return m
    return None


def _flush_coalesced_story(
    story_id: int,
    entry: dict[str, Any],
    emit: Callable[[dict], None] | None = None,
) -> str:
    """Run one coalesced Prompt 2 rewrite for all follow-up articles that joined ``story_id``."""
    article_ids: list[int] = entry["article_ids"]
    if not article_ids:
        return "ok"
    llm.yield_for_interactive()
    t0 = time.perf_counter()
    try:
        with db.get_conn() as conn:
            p2_chars = story.update_story(
                conn,
                story_id,
                breaking=bool(entry.get("breaking")),
                article_ids=article_ids,
                history_vec=entry.get("vec"),
            )
            p2_s = time.perf_counter() - t0
            share = p2_s / len(article_ids)
            conn.executemany(
                "UPDATE Article SET pipeline_failures = 0, pipeline_timeouts = 0, retry_after = NULL, "
                "t_story_s = ?, t_wall_s = COALESCE(t_wall_s, 0) + ? WHERE id = ?",
                [(share, share, aid) for aid in article_ids],
            )
            watches.evaluate_story(conn, story_id, is_new=False, story_vec=entry.get("vec"))
            s = conn.execute("SELECT metrics FROM Story WHERE id = ?", (story_id,)).fetchone()
    except Exception as e:
        unavailable = isinstance(e, llm.UNAVAILABLE_ERRORS)
        timed_out = not unavailable and isinstance(e, httpx.TimeoutException)
        if unavailable:
            log.warning("LLM server unavailable during coalesced Prompt 2 for story %s: %s", story_id, e)
            return "unavailable"
        if timed_out:
            log.warning("LLM server timed out during coalesced Prompt 2 for story %s", story_id)
            return "timeout"
        log.exception("coalesced Prompt 2 failed for story %s", story_id)
        return "failed"

    log.info("coalesced-p2 story=%s articles=%d p2=%.2fs p2chars=%d",
             story_id, len(article_ids), p2_s, p2_chars)
    metrics = db.json_dict(s["metrics"]) if s is not None else {}
    if emit and metrics.get("status") == "Breaking" and (metrics.get("urgency_level") or 0) >= 8:
        emit({"type": "story_update", "story_id": story_id, "breaking": True})
    return "ok"


def process_article(art: dict[str, Any], emit: Callable[[dict], None] | None = None, *,
                    anchors: clustering.AnchorCache | None = None,
                    embedded: tuple[list[float], float] | None = None,
                    coalesce: dict[int, dict[str, Any]] | None = None) -> str:
    """Run the full pipeline for one article.

    ``anchors`` may be shared across a batch; ``embedded`` = ``(vector, seconds)`` from a batch
    embedding call. When ``coalesce`` is provided, follow-up articles joining an existing story
    defer Prompt 2 into ``coalesce[story_id]`` so multiple arrivals in one batch share a single
    Prompt 2 rewrite. Returns "ok", "failed" (counted towards the dead letter), "timeout"
    (Ollama too slow: retried after a doubling delay) or "unavailable" (Ollama unreachable:
    rolled back without counting).
    """
    llm.yield_for_interactive()
    wall0, cpu0 = time.perf_counter(), time.process_time()
    t: dict[str, float] = {"embed": 0.0, "cluster": 0.0, "harness": 0.0, "story": 0.0}
    story_id: int | None = None
    created = junk = deferred_p2 = False
    copy: sqlite3.Row | None = None
    p2_chars = 0
    llm.take_stats()

    def stage(name: str, t0: float) -> float:
        t[name] = time.perf_counter() - t0
        return time.perf_counter()

    try:
        with db.get_conn() as conn:
            # Omit known satire/parody articles (e.g. Der Postillon, The Onion) before any LLM/embedding work.
            if content_quality.is_satire(art.get("url"), art.get("title"), art.get("content_raw")):
                conn.execute(
                    "UPDATE Article SET content_class = 'satire', story_id = NULL, "
                    "pipeline_failures = 0, processed_at = datetime('now') WHERE id = ?",
                    (art["id"],),
                )
                log.info("satire-skip article=%s (deterministic)", art["id"])
                return "ok"

            t0 = time.perf_counter()
            vec = clustering.ensure_embedding(conn, art, embedded[0] if embedded else None)
            t0 = stage("embed", t0)
            if embedded:
                t["embed"] += embedded[1]

            verdicts: dict[int, str] = {}
            story_id, created, revived = clustering.decide_story(conn, vec, art, anchors, verdicts)
            conn.execute("UPDATE Article SET story_id = ? WHERE id = ?", (story_id, art["id"]))
            t0 = stage("cluster", t0)

            junk = not created and _is_junk_join(conn, art, story_id)
            if not (created or revived or junk):
                copy = _copy_of(conn, art, vec, story_id)
            assessment: dict[str, Any] = {}
            if junk:
                log.info("junk-skip article=%s story=%s", art["id"], story_id)
            elif copy is not None:
                log.info("copy-skip article=%s story=%s copy_of=%s", art["id"], story_id, copy["id"])
                assessment = {"quality": copy["quality"]}
            else:
                try:
                    assessment = harness.assess_article(art.get("title") or "", art.get("content_raw") or art.get("title") or "")
                except (httpx.TimeoutException, *llm.UNAVAILABLE_ERRORS):
                    raise
                except Exception:
                    log.exception("harness failed for article %s", art["id"])
            if assessment.get("satire"):
                # LLM flagged satire: omit completely — never create or pollute a real news story.
                conn.execute(
                    "UPDATE Article SET content_class = 'satire', story_id = NULL, quality = NULL, "
                    "pipeline_failures = 0, processed_at = datetime('now') WHERE id = ?",
                    (art["id"],),
                )
                if created:
                    conn.execute("DELETE FROM Story WHERE id = ?", (story_id,))
                log.info("satire-skip article=%s (llm)", art["id"])
                return "ok"
            conn.execute(
                "UPDATE Article SET quality = ?, language = COALESCE(?, language) WHERE id = ?",
                (assessment.get("quality"), assessment.get("language"), art["id"]),
            )
            t0 = stage("harness", t0)

            if copy is not None:
                story.refresh_quality(conn, story_id)
            elif not junk:
                if coalesce is not None and not created and not revived:
                    entry = coalesce.setdefault(
                        story_id, {"article_ids": [], "breaking": False, "vec": vec},
                    )
                    entry["article_ids"].append(art["id"])
                    entry["breaking"] = entry["breaking"] or bool(assessment.get("breaking"))
                    entry["vec"] = vec
                    story.refresh_quality(conn, story_id)
                    deferred_p2 = True
                else:
                    p2_chars = story.update_story(
                        conn, story_id, breaking=bool(assessment.get("breaking")),
                        article_id=art["id"], force_full=revived, history_vec=vec,
                    )
                    watches.evaluate_story(conn, story_id, is_new=created, story_vec=vec)
            stage("story", t0)

            for other, cls in verdicts.items():
                if cls == "SAME_TOPIC_DISTINCT_EVENT":
                    clustering.link_stories(conn, story_id, other, cls, "article")

            wall = time.perf_counter() - wall0
            if deferred_p2:
                conn.execute(
                    "UPDATE Article SET processed_at = datetime('now'), "
                    "t_embed_s = ?, t_cluster_s = ?, t_harness_s = ?, t_story_s = ?, t_wall_s = ? "
                    "WHERE id = ?",
                    (t["embed"], t["cluster"], t["harness"], t["story"], wall, art["id"]),
                )
            else:
                conn.execute(
                    "UPDATE Article SET pipeline_failures = 0, pipeline_timeouts = 0, retry_after = NULL, "
                    "processed_at = datetime('now'), "
                    "t_embed_s = ?, t_cluster_s = ?, t_harness_s = ?, t_story_s = ?, t_wall_s = ? "
                    "WHERE id = ?",
                    (t["embed"], t["cluster"], t["harness"], t["story"], wall, art["id"]),
                )
            health.record_drift(conn, stories_created=1 if created else 0, articles_joined=0 if created else 1)
            s = conn.execute("SELECT metrics FROM Story WHERE id = ?", (story_id,)).fetchone()
    except Exception as e:
        unavailable = isinstance(e, llm.UNAVAILABLE_ERRORS)
        timed_out = not unavailable and isinstance(e, httpx.TimeoutException)
        if unavailable:
            log.warning("LLM server unavailable while processing article %s: %s", art.get("id"), e)
        elif timed_out:
            log.warning("LLM server timed out on article %s; retrying later", art.get("id"))
        else:
            log.exception("pipeline error for article %s", art.get("id"))
        with db.get_conn() as conn:
            conn.execute(
                "UPDATE Article SET story_id = NULL, quality = NULL, "
                "pipeline_failures = COALESCE(pipeline_failures, 0) + ? WHERE id = ?",
                (0 if unavailable or timed_out else 1, art["id"]),
            )
            if timed_out:
                n = conn.execute("UPDATE Article SET pipeline_timeouts = COALESCE(pipeline_timeouts, 0) + 1 "
                                 "WHERE id = ? RETURNING pipeline_timeouts", (art["id"],)).fetchone()[0]
                delay = min(config.PIPELINE_TIMEOUT_BACKOFF_MINUTES * 2 ** (n - 1), 24 * 60)
                conn.execute("UPDATE Article SET retry_after = datetime('now', ?), "
                             "pipeline_failures = CASE WHEN ? THEN ? ELSE pipeline_failures END WHERE id = ?",
                             (f"+{int(delay)} minutes", n >= config.PIPELINE_MAX_TIMEOUTS,
                              config.PIPELINE_MAX_FAILURES, art["id"]))
            if created and story_id is not None:
                conn.execute("DELETE FROM Story WHERE id = ?", (story_id,))
            failures = conn.execute(
                "SELECT pipeline_failures FROM Article WHERE id = ?", (art["id"],)
            ).fetchone()[0]
        if failures >= config.PIPELINE_MAX_FAILURES:
            log.error("dead-letter article %s after %d failures", art["id"], failures)
        return "unavailable" if unavailable else "timeout" if timed_out else "failed"

    llm_stats = llm.take_stats()
    log.info(
        "perf article=%s story=%s created=%s wall=%.1fs cpu=%.1fs embed=%.2fs knn=%.2fs "
        "harness=%.2fs p2=%.2fs p2chars=%d junk_skip=%d copy_skip=%d "
        "llm_calls=%d load=%.1fs in=%dtok/%.1fs out=%dtok/%.1fs",
        art["id"], story_id, created, time.perf_counter() - wall0, time.process_time() - cpu0,
        t["embed"], t["cluster"], t["harness"], t["story"], p2_chars, int(junk), int(copy is not None),
        llm_stats["calls"], llm_stats["load_s"], llm_stats["in_tok"], llm_stats["in_s"],
        llm_stats["out_tok"], llm_stats["out_s"],
    )
    metrics = db.json_dict(s["metrics"]) if s is not None else {}
    if not deferred_p2 and emit and metrics.get("status") == "Breaking" and (metrics.get("urgency_level") or 0) >= 8:
        emit({"type": "story_update", "story_id": story_id, "breaking": True})
    return "ok"


_server_unreachable = False
_last_timed_out = False


def last_run_timed_out() -> bool:
    return _last_timed_out


def is_server_unreachable() -> bool:
    return _server_unreachable


# --- batch -----------------------------------------------------------------
_last_maintenance = 0.0
_MAINTENANCE_INTERVAL_S = 600.0


def process_pending(*, emit: Callable[[dict], None] | None = None,
                    should_stop: Callable[[], bool] = lambda: False) -> dict[str, int]:
    """Drain the pending queue, newest first so a backlog never delays fresh news
    (low-trust categories wait for the rest; see ``_drain``).

    Each article is tried at most once per call.
    """
    global _server_unreachable, _last_maintenance, _last_timed_out
    _last_timed_out = False
    tried: set[int] = set()
    result = {"processed": 0, "failed": 0}
    now_mono = time.monotonic()
    with db.get_conn() as conn:
        dedup.attach_duplicates(conn)
        has_pending = pending_count(conn) > 0
        has_placeholders = conn.execute("SELECT 1 FROM Story WHERE headline IS NULL LIMIT 1").fetchone() is not None
    if not has_pending and not has_placeholders and (now_mono - _last_maintenance) < _MAINTENANCE_INTERVAL_S:
        return result
    if has_placeholders:
        repair_placeholder_stories()
    if has_pending or (now_mono - _last_maintenance) >= _MAINTENANCE_INTERVAL_S:
        repair_boilerplate_bodies()
        reap_orphaned_stories()
        _last_maintenance = now_mono
    with db.get_conn() as conn:
        if has_placeholders:
            dedup.attach_duplicates(conn)
        if not pending_count(conn):
            return result
        tags.load_aliases(conn)  # new stories store canonical tags
    if not llm.available():
        if not _server_unreachable:
            log.warning("model server at %s unreachable; pipeline paused", llm.endpoint())
            _server_unreachable = True
        else:
            log.debug("model server at %s still unreachable; pipeline paused", llm.endpoint())
        return result
    if _server_unreachable:
        log.info("model server at %s reachable again; resuming pipeline", llm.endpoint())
        _server_unreachable = False
    try:
        _drain(result, tried, emit, should_stop)
    finally:
        with db.get_conn() as conn:
            dedup.attach_duplicates(conn)
    return result


def _embed_batch(batch: list[dict[str, Any]]) -> dict[int, tuple[list[float], float]]:
    """``{article_id: (vector, seconds share)}`` for batch articles without a stored vector.

    One Ollama call per chunk instead of one per article; vectors are only stored when
    the article is processed, so pending ones never crowd the KNN results. On failure
    the articles fall back to embedding one by one.
    """
    with db.get_conn() as conn:
        todo = [a for a in batch if clustering.get_vector(conn, a["id"]) is None]
    out: dict[int, tuple[list[float], float]] = {}
    for i in range(0, len(todo), config.EMBED_BATCH):
        chunk = todo[i : i + config.EMBED_BATCH]
        t0 = time.perf_counter()
        try:
            vecs = llm.embed_texts([clustering.embed_text_for(a) for a in chunk])
        except Exception as e:
            log.warning("batch embedding failed (%s); embedding one by one", e)
            return out
        share = (time.perf_counter() - t0) / len(chunk)
        out.update({a["id"]: (v, share) for a, v in zip(chunk, vecs)})
    return out


def _repend_coalesced(
    coalesce: dict[int, dict[str, Any]] | None,
    *,
    failed_aids: list[int] | None = None,
    timeout_aids: list[int] | None = None,
) -> None:
    """Re-pend any deferred coalesce articles that could not be flushed before an early exit."""
    outage_aids: list[int] = []
    if coalesce:
        outage_aids = [aid for ent in coalesce.values() for aid in ent.get("article_ids") or []]
        coalesce.clear()
    failed = list(failed_aids or ())
    timed_out = list(timeout_aids or ())
    if not outage_aids and not failed and not timed_out:
        return
    with db.get_conn() as conn:
        if outage_aids:
            marks = ",".join("?" * len(outage_aids))
            conn.execute(
                f"UPDATE Article SET story_id = NULL, processed_at = NULL WHERE id IN ({marks})",
                outage_aids,
            )
            log.info("re-pended %d unflushed coalesced article(s) for retry", len(outage_aids))
        if failed:
            marks = ",".join("?" * len(failed))
            conn.execute(
                f"UPDATE Article SET story_id = NULL, processed_at = NULL, "
                f"pipeline_failures = COALESCE(pipeline_failures, 0) + 1 WHERE id IN ({marks})",
                failed,
            )
            log.warning("re-pended %d coalesced article(s) after Prompt 2 failure", len(failed))
        if timed_out:
            for aid in timed_out:
                conn.execute(
                    "UPDATE Article SET story_id = NULL, processed_at = NULL, "
                    "pipeline_timeouts = COALESCE(pipeline_timeouts, 0) + 1 WHERE id = ?",
                    (aid,),
                )
                n = conn.execute(
                    "SELECT pipeline_timeouts FROM Article WHERE id = ?", (aid,)
                ).fetchone()[0]
                delay = min(config.PIPELINE_TIMEOUT_BACKOFF_MINUTES * 2 ** (n - 1), 24 * 60)
                conn.execute(
                    "UPDATE Article SET retry_after = datetime('now', ?), "
                    "pipeline_failures = CASE WHEN ? THEN ? ELSE pipeline_failures END WHERE id = ?",
                    (f"+{int(delay)} minutes", n >= config.PIPELINE_MAX_TIMEOUTS,
                     config.PIPELINE_MAX_FAILURES, aid),
                )
            log.warning("re-pended %d coalesced article(s) after Prompt 2 timeout", len(timed_out))


def _fair_select_batch(
    rows: list[dict[str, Any]],
    tried: set[int],
    batch_size: int,
    max_per_feed: int,
) -> list[dict[str, Any]]:
    """Round-robin interleave across feeds (capped at ``max_per_feed`` in the first pass) so a
    single noisy feed cannot monopolize a batch; fills remaining slots if total < ``batch_size``."""
    eligible = [r for r in rows if r["id"] not in tried]
    if not eligible or batch_size <= 0:
        return []
    if max_per_feed <= 0 or len(eligible) <= batch_size:
        return eligible[:batch_size]
    by_feed: dict[Any, list[dict[str, Any]]] = {}
    for r in eligible:
        by_feed.setdefault(r.get("feed_id"), []).append(r)
    picked: list[dict[str, Any]] = []
    picked_ids: set[int] = set()
    # Pass 1: round-robin up to max_per_feed per feed.
    for slot in range(max_per_feed):
        for bucket in by_feed.values():
            if slot < len(bucket):
                art = bucket[slot]
                picked.append(art)
                picked_ids.add(art["id"])
                if len(picked) >= batch_size:
                    return picked
    # Pass 2: if fewer than batch_size items were picked (e.g. backlog from 1-2 feeds), top up.
    for r in eligible:
        if r["id"] not in picked_ids:
            picked.append(r)
            picked_ids.add(r["id"])
            if len(picked) >= batch_size:
                break
    return picked


def _drain(result: dict[str, int], tried: set[int], emit: Callable[[dict], None] | None,
           should_stop: Callable[[], bool]) -> None:
    # Newest first with anti-starvation for aged items and per-feed round-robin fairness.
    while not should_stop():
        starve_window = f"-{int(max(1, round(config.PIPELINE_STARVATION_HOURS)))} hours"
        fetch_limit = max(config.PIPELINE_BATCH * 4, 200) + len(tried)
        with db.get_conn() as conn:
            rows = conn.execute(
                f"SELECT a.* FROM Article a JOIN Feed f ON f.id = a.feed_id "
                f"LEFT JOIN FeedCategory c ON c.name = COALESCE(f.category, '') WHERE {PENDING_WHERE} "
                "ORDER BY (COALESCE(f.trust, c.trust, ?) < ? AND a.created_at > datetime('now', ?)), "
                "a.id DESC LIMIT ?",
                (config.PIPELINE_MAX_FAILURES, config.SOURCE_TRUST_DEFAULT, config.BACKLOG_LOW_TRUST_BELOW,
                 starve_window, fetch_limit),
            ).fetchall()
        batch = _fair_select_batch(
            [dict(r) for r in rows], tried, config.PIPELINE_BATCH, config.PIPELINE_MAX_PER_FEED_PER_BATCH,
        )
        if not batch:
            return
        embedded = _embed_batch(batch)
        anchors = clustering.AnchorCache()
        coalesce: dict[int, dict[str, Any]] | None = {} if config.STORY_COALESCE_ENABLED else None
        failed_coalesced: list[int] = []
        timeout_coalesced: list[int] = []
        stopped_early = False
        try:
            for art in batch:
                if should_stop():
                    stopped_early = True
                    break
                tried.add(art["id"])
                outcome = process_article(
                    art, emit, anchors=anchors, embedded=embedded.get(art["id"]), coalesce=coalesce,
                )
                if outcome == "unavailable":
                    return
                result["processed" if outcome == "ok" else "failed"] += 1
                if outcome == "timeout":  # Ollama is overloaded: pause until the next wake-up
                    global _last_timed_out
                    _last_timed_out = True
                    return
                # Flush any story whose coalesced buffer reached STORY_COALESCE_MAX_ARTICLES.
                if coalesce:
                    full_ids = [
                        sid for sid, ent in coalesce.items()
                        if len(ent["article_ids"]) >= config.STORY_COALESCE_MAX_ARTICLES
                    ]
                    for sid in full_ids:
                        ent = coalesce.pop(sid)
                        fl_outcome = _flush_coalesced_story(sid, ent, emit)
                        if fl_outcome == "unavailable":
                            coalesce[sid] = ent
                            return
                        if fl_outcome == "timeout":
                            timeout_coalesced.extend(ent.get("article_ids") or [])
                            _last_timed_out = True
                            return
                        if fl_outcome == "failed":
                            aids = ent.get("article_ids") or []
                            failed_coalesced.extend(aids)
                            result["failed"] += len(aids)
            if coalesce:
                for sid in list(coalesce):
                    if should_stop():
                        return
                    ent = coalesce.pop(sid)
                    fl_outcome = _flush_coalesced_story(sid, ent, emit)
                    if fl_outcome == "unavailable":
                        coalesce[sid] = ent
                        return
                    if fl_outcome == "timeout":
                        timeout_coalesced.extend(ent.get("article_ids") or [])
                        _last_timed_out = True
                        return
                    if fl_outcome == "failed":
                        aids = ent.get("article_ids") or []
                        failed_coalesced.extend(aids)
                        result["failed"] += len(aids)
        finally:
            _repend_coalesced(coalesce, failed_aids=failed_coalesced, timeout_aids=timeout_coalesced)
        if stopped_early:
            return
