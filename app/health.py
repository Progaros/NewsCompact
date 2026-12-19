"""Operational feed-health and clustering-drift monitoring.

Tracks daily clustering/synthesis counters in ``PipelineDriftStats`` and computes
per-feed extraction degradation (broken/empty/thin ratios, fetch failures, stale
polling, dead-letter spikes) plus clustering drift indicators (merge rate, split
rate, singleton share, backlog).
"""
from __future__ import annotations

import datetime as dt
import sqlite3
from typing import Any

from . import config, db

_SEVERITY_RANK = {"alert": 2, "warn": 1, "ok": 0}
_STALE_FEED_HOURS = 24.0
_PENDING_WARN_THRESHOLD = 200
_DEAD_LETTER_WARN_THRESHOLD = 10


def _today_utc() -> dt.date:
    return dt.datetime.now(dt.UTC).date()


def record_drift(
    conn: sqlite3.Connection,
    *,
    stories_created: int = 0,
    articles_joined: int = 0,
    merges: int = 0,
    splits: int = 0,
    resynths: int = 0,
    day: str | None = None,
) -> None:
    """Increment today's daily drift counters in ``PipelineDriftStats``."""
    if not (stories_created or articles_joined or merges or splits or resynths):
        return
    d = day or _today_utc().isoformat()
    conn.execute(
        "INSERT INTO PipelineDriftStats (day, stories_created, articles_joined, merges, splits, resynths) "
        "VALUES (?, ?, ?, ?, ?, ?) "
        "ON CONFLICT(day) DO UPDATE SET "
        "stories_created = stories_created + excluded.stories_created, "
        "articles_joined = articles_joined + excluded.articles_joined, "
        "merges = merges + excluded.merges, "
        "splits = splits + excluded.splits, "
        "resynths = resynths + excluded.resynths",
        (d, stories_created, articles_joined, merges, splits, resynths),
    )


def feed_health(conn: sqlite3.Connection, *, days: int | None = None) -> list[dict[str, Any]]:
    """Per-feed health classification over the recent window, worst status first."""
    win = max(1, int(days if days is not None else config.HEALTH_WINDOW_DAYS))
    cutoff = (dt.datetime.now(dt.UTC) - dt.timedelta(days=win)).strftime("%Y-%m-%d %H:%M:%S")
    now = dt.datetime.now(dt.UTC).replace(tzinfo=None)

    rows = conn.execute(
        """
        SELECT f.id, f.title, f.category, f.enabled, f.last_fetched_at, f.last_error, f.fetch_failures,
               COUNT(a.id) AS total,
               SUM(CASE WHEN COALESCE(a.content_class, 'empty') = 'ok' THEN 1 ELSE 0 END) AS ok_n,
               SUM(CASE WHEN a.content_class = 'thin' THEN 1 ELSE 0 END) AS thin_n,
               SUM(CASE WHEN a.content_class = 'broken' THEN 1 ELSE 0 END) AS broken_n,
               SUM(CASE WHEN a.content_class = 'satire' THEN 1 ELSE 0 END) AS satire_n,
               SUM(CASE WHEN a.id IS NOT NULL AND COALESCE(a.content_class, 'empty') = 'empty' THEN 1 ELSE 0 END) AS empty_n,
               SUM(CASE WHEN a.id IS NOT NULL AND a.story_id IS NULL AND COALESCE(a.pipeline_failures, 0) >= ? THEN 1 ELSE 0 END) AS dead_n
        FROM Feed f
        LEFT JOIN Article a ON a.feed_id = f.id AND a.created_at >= ?
        WHERE f.enabled = 1
        GROUP BY f.id
        """,
        (config.PIPELINE_MAX_FAILURES, cutoff),
    ).fetchall()

    out: list[dict[str, Any]] = []
    min_arts = config.HEALTH_MIN_FEED_ARTICLES
    for r in rows:
        total = int(r["total"] or 0)
        ok_n = int(r["ok_n"] or 0)
        thin_n = int(r["thin_n"] or 0)
        broken_n = int(r["broken_n"] or 0)
        satire_n = int(r["satire_n"] or 0)
        empty_n = int(r["empty_n"] or 0)
        dead_n = int(r["dead_n"] or 0)
        fails = int(r["fetch_failures"] or 0)

        broken_share = (broken_n / total) if total else 0.0
        unusable_share = ((broken_n + empty_n) / total) if total else 0.0
        degraded_share = ((broken_n + empty_n + thin_n) / total) if total else 0.0

        status = "ok"
        reasons: list[str] = []

        def raise_to(level: str, msg: str, _reasons: list[str] = reasons) -> None:
            nonlocal status
            if _SEVERITY_RANK[level] > _SEVERITY_RANK[status]:
                status = level
            _reasons.append(msg)

        if fails >= 3:
            raise_to("alert", f"{fails} consecutive fetch failures")
        elif fails >= 1:
            raise_to("warn", f"{fails} fetch failure(s)")

        if total >= min_arts:
            if broken_share >= config.HEALTH_BROKEN_ALERT_SHARE:
                raise_to("alert", f"{round(broken_share * 100)}% broken bodies ({broken_n}/{total})")
            elif unusable_share >= max(config.HEALTH_BROKEN_ALERT_SHARE + 0.10, 0.60):
                raise_to("alert", f"{round(unusable_share * 100)}% broken/empty bodies ({broken_n + empty_n}/{total})")
            elif degraded_share >= config.HEALTH_DEGRADED_WARN_SHARE:
                raise_to("warn", f"{round(degraded_share * 100)}% thin/broken/empty ({broken_n + empty_n + thin_n}/{total})")

        if dead_n >= 3:
            raise_to("warn", f"{dead_n} dead-letter article(s)")

        last_ts = db.parse_ts(r["last_fetched_at"])
        if last_ts is not None:
            if last_ts.tzinfo is not None:
                last_ts = last_ts.astimezone(dt.UTC).replace(tzinfo=None)
            if (now - last_ts).total_seconds() > _STALE_FEED_HOURS * 3600:
                age_h = int((now - last_ts).total_seconds() // 3600)
                raise_to("warn", f"stale fetch ({age_h}h ago)")

        out.append({
            "id": r["id"],
            "title": r["title"],
            "category": r["category"] or "",
            "status": status,
            "reasons": reasons,
            "total": total,
            "ok": ok_n,
            "thin": thin_n,
            "broken": broken_n,
            "satire": satire_n,
            "empty": empty_n,
            "dead_letter": dead_n,
            "broken_share": round(broken_share, 3),
            "degraded_share": round(degraded_share, 3),
            "fetch_failures": fails,
            "last_error": r["last_error"],
            "last_fetched_at": r["last_fetched_at"],
        })

    out.sort(key=lambda x: (-_SEVERITY_RANK[x["status"]], -x["broken_share"], -x["fetch_failures"], x["title"].casefold()))
    return out


def clustering_drift(conn: sqlite3.Connection, *, days: int | None = None) -> dict[str, Any]:
    """Daily clustering/synthesis series and drift ratios over the window."""
    win = max(1, int(days if days is not None else config.HEALTH_WINDOW_DAYS))
    today = _today_utc()
    start = (today - dt.timedelta(days=win - 1)).isoformat()
    end = today.isoformat()

    rows = conn.execute(
        "SELECT day, stories_created, articles_joined, merges, splits, resynths "
        "FROM PipelineDriftStats WHERE day BETWEEN ? AND ?",
        (start, end),
    ).fetchall()
    by_day = {r["day"]: dict(r) for r in rows}

    series: list[dict[str, Any]] = []
    totals = {"stories_created": 0, "articles_joined": 0, "merges": 0, "splits": 0, "resynths": 0}
    for i in range(win):
        d = (today - dt.timedelta(days=win - 1 - i)).isoformat()
        rec = by_day.get(d)
        item = {
            "day": d,
            "stories_created": int(rec["stories_created"]) if rec else 0,
            "articles_joined": int(rec["articles_joined"]) if rec else 0,
            "merges": int(rec["merges"]) if rec else 0,
            "splits": int(rec["splits"]) if rec else 0,
            "resynths": int(rec["resynths"]) if rec else 0,
        }
        series.append(item)
        for k in totals:
            totals[k] += item[k]

    # Active-window singleton share (stories with only 1 non-duplicate article).
    cutoff = (dt.datetime.now(dt.UTC) - dt.timedelta(days=win)).strftime("%Y-%m-%d %H:%M:%S")
    story_sizes = conn.execute(
        "SELECT COUNT(a.id) AS n FROM Story s "
        "JOIN Article a ON a.story_id = s.id AND a.duplicate_of IS NULL "
        "WHERE s.headline IS NOT NULL AND s.created_at >= ? GROUP BY s.id",
        (cutoff,),
    ).fetchall()
    active_stories = len(story_sizes)
    singletons = sum(1 for r in story_sizes if r["n"] == 1)
    singleton_share = round(singletons / active_stories, 3) if active_stories else 0.0

    denom = max(1, totals["stories_created"], active_stories)
    merge_rate = round(totals["merges"] / denom, 3) if totals["merges"] else 0.0
    split_rate = round(totals["splits"] / denom, 3) if totals["splits"] else 0.0

    dead_letter = conn.execute(
        "SELECT count(*) FROM Article WHERE story_id IS NULL AND duplicate_of IS NULL "
        "AND COALESCE(pipeline_failures, 0) >= ? "
        "AND feed_id IN (SELECT id FROM Feed WHERE enabled = 1)",
        (config.PIPELINE_MAX_FAILURES,),
    ).fetchone()[0]
    pending = conn.execute(
        "SELECT count(*) FROM Article a WHERE a.story_id IS NULL AND a.duplicate_of IS NULL "
        "AND COALESCE(a.content_class, 'empty') NOT IN ('broken', 'satire') "
        "AND COALESCE(a.pipeline_failures, 0) < ? "
        "AND (a.retry_after IS NULL OR a.retry_after <= datetime('now')) "
        "AND a.feed_id IN (SELECT id FROM Feed WHERE enabled = 1)",
        (config.PIPELINE_MAX_FAILURES,),
    ).fetchone()[0]

    alerts: list[dict[str, Any]] = []
    if totals["merges"] >= 5 and merge_rate >= config.HEALTH_MERGE_RATE_WARN:
        alerts.append({
            "severity": "warn",
            "category": "clustering",
            "message": f"High recall-merge rate ({round(merge_rate * 100)}%, {totals['merges']} merges) — clustering may be too strict",
        })
    if totals["splits"] >= 3 and split_rate >= config.HEALTH_SPLIT_RATE_WARN:
        alerts.append({
            "severity": "warn",
            "category": "clustering",
            "message": f"Frequent story splits ({round(split_rate * 100)}%, {totals['splits']} splits) — clustering may be too loose",
        })
    if pending >= _PENDING_WARN_THRESHOLD:
        alerts.append({
            "severity": "warn",
            "category": "backlog",
            "message": f"Large pipeline backlog ({pending} pending articles)",
        })
    if dead_letter >= _DEAD_LETTER_WARN_THRESHOLD:
        alerts.append({
            "severity": "warn",
            "category": "pipeline",
            "message": f"{dead_letter} dead-letter articles parked after repeated failures",
        })

    return {
        "days": win,
        "totals": totals,
        "merge_rate": merge_rate,
        "split_rate": split_rate,
        "singleton_share": singleton_share,
        "active_stories": active_stories,
        "pending": int(pending),
        "dead_letter": int(dead_letter),
        "series": series,
        "alerts": alerts,
    }


def report(*, days: int | None = None, conn: sqlite3.Connection | None = None) -> dict[str, Any]:
    """Combined operational health and drift report."""
    win = max(1, int(days if days is not None else config.HEALTH_WINDOW_DAYS))

    def _build(c: sqlite3.Connection) -> dict[str, Any]:
        feeds = feed_health(c, days=win)
        drift = clustering_drift(c, days=win)
        alerts: list[dict[str, Any]] = list(drift["alerts"])
        for f in feeds:
            if f["status"] != "ok":
                alerts.append({
                    "severity": f["status"],
                    "category": "feed",
                    "feed_id": f["id"],
                    "feed": f["title"],
                    "message": f"{f['title']}: {', '.join(f['reasons'])}",
                })
        alerts.sort(key=lambda a: -_SEVERITY_RANK.get(a["severity"], 0))
        overall = alerts[0]["severity"] if alerts else "ok"
        return {
            "days": win,
            "status": overall,
            "alerts": alerts,
            "feeds": feeds,
            "degraded_feeds": sum(1 for f in feeds if f["status"] != "ok"),
            "clustering": drift,
        }

    if conn is not None:
        return _build(conn)
    with db.get_conn() as c:
        return _build(c)


_REPORT_CACHE_TTL_S = 30.0
_report_cache: dict[tuple[str, int], tuple[float, dict[str, Any]]] = {}


def clear_cache() -> None:
    _report_cache.clear()


def report_cached(*, days: int | None = None) -> dict[str, Any]:
    """Short-TTL cached wrapper around ``report()`` for high-frequency health polls."""
    import time

    win = max(1, int(days if days is not None else config.HEALTH_WINDOW_DAYS))
    key = (str(config.DB_PATH), win)
    now_m = time.monotonic()
    hit = _report_cache.get(key)
    if hit and hit[0] > now_m:
        return hit[1]
    res = report(days=win)
    if len(_report_cache) >= 8 and key not in _report_cache:
        _report_cache.clear()
    _report_cache[key] = (now_m + _REPORT_CACHE_TTL_S, res)
    return res
