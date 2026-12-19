"""Source trust weights, outlet deduplication, quality medians, and per-story source stats."""
from __future__ import annotations

import datetime as dt
import json
import math
import sqlite3
import statistics
from typing import Any
from urllib.parse import urlsplit

from . import config

_FEED_HOST_PREFIXES = ("www.", "feeds.", "feed.", "rss.", "nachrichtenfeeds.", "cms.")
_FEED_PROXY_HOSTS = frozenset({"feedburner.com"})


def _clamp01(x: float) -> float:
    return max(0.0, min(1.0, x))


def _now() -> dt.datetime:
    return dt.datetime.now(dt.UTC)


def _hours_since(timestamp: str | None, now: dt.datetime) -> float | None:
    if not timestamp:
        return None
    try:
        t = dt.datetime.fromisoformat(timestamp.replace("Z", "+00:00"))
        if t.tzinfo is None:
            t = t.replace(tzinfo=dt.UTC)
        return max(0.0, (now - t).total_seconds() / 3600)
    except ValueError:
        return None


def _fade(hours: float, half_life: float) -> float:
    return math.pow(0.5, hours / half_life) if half_life > 0 else 1.0


def _trust(value: Any, fallback: float) -> float:
    try:
        return fallback if value is None else _clamp01(float(value))
    except (TypeError, ValueError):
        return fallback


def category_defaults(conn: sqlite3.Connection) -> dict[str, float]:
    """Trust for everyone per feed category ('' = uncategorized), set on the Feeds page."""
    stored = dict(conn.execute("SELECT name, trust FROM FeedCategory"))
    return {cat: _trust(stored.get(cat), config.SOURCE_TRUST_DEFAULT)
            for (cat,) in conn.execute("SELECT DISTINCT COALESCE(category, '') FROM Feed")}


def feed_defaults(conn: sqlite3.Connection) -> dict[int, float]:
    """Trust for everyone per feed id: ``Feed.trust``, else its category's."""
    cats = category_defaults(conn)
    return {fid: _trust(trust, cats[cat])
            for fid, cat, trust in conn.execute("SELECT id, COALESCE(category, ''), trust FROM Feed")}


def trust_weights(conn: sqlite3.Connection, profile: dict[str, Any]) -> dict[str, float]:
    """Effective trust per feed category: the profile's override, else the general one."""
    own = profile.get("source_weights") or {}
    return {cat: _trust(own.get(cat), w) for cat, w in category_defaults(conn).items()}


def feed_trust(conn: sqlite3.Connection, profile: dict[str, Any]) -> dict[int, float]:
    """Effective trust per feed id: profile feed override > profile category override > general trust."""
    own_cats = profile.get("source_weights") or {}
    overrides = profile.get("feed_weights") or {}
    general = feed_defaults(conn)
    return {fid: _trust(overrides.get(str(fid)), _trust(own_cats.get(cat), general[fid]))
            for fid, cat in conn.execute("SELECT id, COALESCE(category, '') FROM Feed")}


def feed_trust_list(conn: sqlite3.Connection, profile: dict[str, Any]) -> list[dict[str, Any]]:
    """Every feed with its effective and general trust and whether the profile overrides it (⚙ Preferences)."""
    per_feed = feed_trust(conn, profile)
    general = feed_defaults(conn)
    return [{"id": f["id"], "title": f["title"], "category": f["category"], "trust": per_feed[f["id"]],
             "default": general[f["id"]], "custom": str(f["id"]) in profile["feed_weights"]}
            for f in conn.execute("SELECT id, title, COALESCE(category, '') AS category FROM Feed "
                                  "ORDER BY category, title COLLATE NOCASE")]


def outlet_key(site_url: str | None, xml_url: str | None) -> str:
    """The publisher behind a feed: site host without feed subdomains, mapped through OUTLET_GROUPS."""
    for url in (site_url, xml_url):
        parts = urlsplit(url or "")
        host = (parts.hostname or "").lower()
        if host:
            for prefix in _FEED_HOST_PREFIXES:
                host = host.removeprefix(prefix)
            if host in _FEED_PROXY_HOSTS:
                slug = next((p for p in parts.path.split("/") if p), "")
                if slug:
                    proxy_key = f"{host}/{slug.lower()}"
                    return config.OUTLET_GROUPS.get(proxy_key, proxy_key)
            return config.OUTLET_GROUPS.get(host, host)
    return ""


def weighted_median(pairs: list[tuple[float, float]]) -> float | None:
    """Median of ``(value, weight)``; equal weights give the plain median, zero weights are ignored."""
    pairs = sorted((v, w) for v, w in pairs if w > 0)
    total = sum(w for _, w in pairs)
    if total <= 0:
        return None
    half = total / 2.0
    eps = total * 1e-9
    acc = 0.0
    for i, (v, w) in enumerate(pairs):
        acc += w
        if acc > half + eps:
            return v
        if abs(acc - half) <= eps:
            return (v + pairs[i + 1][0]) / 2 if i + 1 < len(pairs) else v
    return None


def median_quality(articles: list[tuple[int, int | None, float | None, float]]) -> float | None:
    """Trust-weighted median of ``(article_id, duplicate_of, quality, trust)``; None without scores."""
    best: dict[int, tuple[float, float]] = {}
    for aid, dup, q, w in articles:
        if q is None:
            continue
        root = dup or aid
        prev = best.get(root)
        best[root] = (prev[0] if prev else float(q), max(w, prev[1]) if prev else w)
    if not best:
        return None
    quality = weighted_median(list(best.values()))
    return quality if quality is not None else float(statistics.median(q for q, _ in best.values()))


def about_user(profile: dict[str, Any]) -> str:
    """The user's self-description (preferences.about) for personal AI texts; "" if unset."""
    about = profile["preferences"].get("about")
    return about.strip()[:1000] if isinstance(about, str) else ""


def excluded_feeds(profile: dict[str, Any]) -> set[int]:
    """Feed ids the user hid from their personal feed (preferences.excluded_feeds)."""
    out = set()
    for v in profile["preferences"].get("excluded_feeds") or []:
        try:
            out.add(int(v))
        except (TypeError, ValueError):
            pass
    return out


def source_stats(conn: sqlite3.Connection, trust: dict[int, float],
                 story_id: int | None = None, exclude: set[int] = frozenset(),
                 story_ids: list[int] | None = None) -> dict[int, dict[str, Any]]:
    """``{story_id: {feeds, outlets, trust, quality, heat}}`` per story (``story_id`` / ``story_ids`` limit it)."""
    outlet_of = {fid: outlet_key(site, xml) or f"feed:{fid}"
                 for fid, site, xml in conn.execute("SELECT id, site_url, xml_url FROM Feed")}
    sql = ("SELECT a.id, a.duplicate_of, a.story_id, a.feed_id, a.quality, a.created_at "
           "FROM Article a WHERE a.story_id IS NOT NULL")
    cur = conn.cursor()
    cur.row_factory = None
    if story_id is not None:
        rows = cur.execute(sql + " AND a.story_id = ?", (story_id,))
    elif story_ids is not None:
        rows = cur.execute(sql + " AND a.story_id IN (SELECT value FROM json_each(?))", (json.dumps(story_ids),))
    else:
        rows = cur.execute(sql)
    feeds: dict[int, set[int]] = {}
    outlets: dict[int, dict[str, float]] = {}
    newest: dict[int, dict[str, str]] = {}
    quals: dict[int, list[tuple[int, int | None, float | None, float]]] = {}
    for aid, dup_of, sid, fid, qual, created_at in rows:
        if fid in exclude:
            continue
        w = trust.get(fid, config.SOURCE_TRUST_DEFAULT)
        feeds.setdefault(sid, set()).add(fid)
        key = outlet_of.get(fid) or f"feed:{fid}"
        best = outlets.setdefault(sid, {})
        if key not in best or w > best[key]:
            best[key] = w
        latest = newest.setdefault(sid, {})
        if dup_of is None:
            ts = created_at or ""
            if ts > latest.get(key, ""):
                latest[key] = ts
        quals.setdefault(sid, []).append((aid, dup_of, qual, w))
    now = _now()
    heat_hl = config.VELOCITY_OUTLET_HALF_LIFE_HOURS
    heat_cutoff = (now - dt.timedelta(hours=max(24.0, 10 * heat_hl))).strftime("%Y-%m-%d %H:%M:%S")
    out = {}
    for sid, fids in feeds.items():
        quality = median_quality(quals.get(sid, []))
        sid_newest = newest[sid]
        heat = sum(
            w * _fade(age, heat_hl)
            for k, w in outlets[sid].items()
            if (ts := sid_newest.get(k)) and ts >= heat_cutoff and (age := _hours_since(ts, now)) is not None
        )
        out[sid] = {"feeds": len(fids), "outlets": len(outlets[sid]), "trust": sum(outlets[sid].values()),
                    "quality": quality, "heat": heat}
    return out
