"""Corpus-wide story & article analytics (/api/analytics/overview)."""
from __future__ import annotations

import datetime as dt
import statistics
import threading
import time
from collections import Counter
from typing import Any

from . import config, db, media_analysis, scoring, translate

_CACHE_TTL_S = 120.0
_CACHE_MAX_ENTRIES = 12
_cache_lock = threading.Lock()
_cache: dict[tuple[str, int], tuple[float, dict[str, Any]]] = {}


def clear_cache() -> None:
    with _cache_lock:
        _cache.clear()


def _with_lang(result: dict[str, Any], lang: str) -> dict[str, Any]:
    target_lang = translate.norm_lang(lang) if (lang and lang.lower() != "mix" and config.TRANSLATION_ENABLED) else ""
    if not target_lang or not result.get("top_stories"):
        return result
    sids = [int(s["id"]) for s in result["top_stories"]]
    with db.get_conn() as conn:
        trans = translate.translations_for_stories(conn, sids, target_lang)
    if not trans:
        return result
    return {
        **result,
        "top_stories": [
            {**s, "headline": trans[int(s["id"])]["headline"]} if int(s["id"]) in trans else s
            for s in result["top_stories"]
        ],
    }


def overview(days: int = 30, *, lang: str = "") -> dict[str, Any]:
    """Aggregate story volume, tag landscape, quality-vs-speed, outlet overlap, and top stories."""
    days = max(1, min(365, int(days)))
    key = (str(config.DB_PATH), days)
    now_mono = time.monotonic()
    with _cache_lock:
        hit = _cache.get(key)
        if hit and hit[0] > now_mono:
            return _with_lang(hit[1], lang)

    today = dt.datetime.now(dt.UTC).date()
    start_day = today - dt.timedelta(days=days - 1)
    since = f"{start_day.isoformat()} 00:00:00"
    day_keys = [(start_day + dt.timedelta(days=i)).isoformat() for i in range(days)]

    with db.get_conn() as conn:
        outlet_of = {
            fid: scoring.outlet_key(site, xml) or f"feed:{fid}"
            for fid, site, xml in conn.execute("SELECT id, site_url, xml_url FROM Feed")
        }

        # Uses idx_story_news (triggers guarantee news_at is non-null whenever headline is set).
        story_rows = conn.execute(
            "SELECT id, headline, tags, metrics, quality_score, news_at AS ts "
            "FROM Story WHERE headline IS NOT NULL AND news_at >= ?",
            (since,),
        ).fetchall()

        art_rows = conn.execute(
            "SELECT id, story_id, feed_id, quality, content_class, duplicate_of, "
            "published_date, created_at "
            "FROM Article WHERE created_at >= ?",
            (since,),
        ).fetchall()

        # Also include member outlets for stories updated in-window whose earliest articles predate `since`.
        story_member_rows = conn.execute(
            "SELECT a.story_id, a.feed_id FROM Article a "
            "JOIN Story s ON s.id = a.story_id "
            "WHERE s.headline IS NOT NULL AND s.news_at >= ? AND a.duplicate_of IS NULL",
            (since,),
        ).fetchall()

    # Daily volume buckets
    daily: dict[str, dict[str, Any]] = {
        d: {"day": d, "stories": 0, "articles": 0, "breaking": 0} for d in day_keys
    }

    story_outlets: dict[int, set[str]] = {}
    story_art_count: Counter[int] = Counter()
    for sid, fid in story_member_rows:
        outl = outlet_of.get(fid, f"feed:{fid}")
        story_outlets.setdefault(sid, set()).add(outl)
        story_art_count[sid] += 1

    story_first_ts: dict[int, list[tuple[dt.datetime, str]]] = {}  # sid -> [(pub_dt, outlet)]
    outlet_ok_quals: dict[str, list[float]] = {}
    outlet_all_quals: dict[str, list[float]] = {}
    outlet_art_counts: Counter[str] = Counter()
    dup_count = 0
    skipped_count = 0

    for r in art_rows:
        day = str(r["created_at"] or "")[:10]
        if day in daily:
            daily[day]["articles"] += 1
        is_dup = r["duplicate_of"] is not None
        if is_dup:
            dup_count += 1
        elif r["content_class"] in ("broken", "satire"):
            skipped_count += 1
        outlet = outlet_of.get(r["feed_id"], f"feed:{r['feed_id']}")
        outlet_art_counts[outlet] += 1
        if not is_dup and r["quality"] is not None:
            qf = float(r["quality"])
            outlet_all_quals.setdefault(outlet, []).append(qf)
            if r["content_class"] == "ok":
                outlet_ok_quals.setdefault(outlet, []).append(qf)
        sid = r["story_id"]
        if sid is not None and not is_dup and media_analysis._has_real_pub_time(r["published_date"]):
            pub_dt = media_analysis.effective_pub_dt(r["published_date"], r["created_at"])
            if pub_dt is not None:
                story_first_ts.setdefault(sid, []).append((pub_dt, outlet))

    # Story stats, tags, top covered stories
    tag_stories: Counter[str] = Counter()
    tag_qual_sum: Counter[str] = Counter()
    tag_qual_n: Counter[str] = Counter()
    tag_outlet_sum: Counter[str] = Counter()
    breaking_count = 0
    multi_outlet_stories = 0
    qual_sum = 0.0
    qual_n = 0
    top_stories: list[dict[str, Any]] = []

    for s in story_rows:
        sid = s["id"]
        day = str(s["ts"] or "")[:10]
        metrics = db.json_dict(s["metrics"])
        is_breaking = metrics.get("status") == "Breaking"
        if day in daily:
            daily[day]["stories"] += 1
            if is_breaking:
                daily[day]["breaking"] += 1
        if is_breaking:
            breaking_count += 1
        outlets = story_outlets.get(sid, set())
        oc = len(outlets)
        if oc >= 2:
            multi_outlet_stories += 1
        raw_q = float(s["quality_score"]) if s["quality_score"] is not None else None
        if raw_q is not None:
            qual_sum += raw_q
            qual_n += 1
        for t in scoring.story_tags(s):
            tag_stories[t] += 1
            if raw_q is not None:
                tag_qual_sum[t] += raw_q
                tag_qual_n[t] += 1
            tag_outlet_sum[t] += oc
        top_stories.append({
            "id": sid,
            "headline": s["headline"],
            "outlets": oc,
            "articles": story_art_count.get(sid, 0),
            "quality": round(raw_q, 1) if raw_q is not None else None,
            "urgency": int(metrics.get("urgency_level") or 5),
            "status": metrics.get("status") or "Ongoing",
            "news_at": s["ts"],
        })

    top_stories.sort(key=lambda x: (-x["outlets"], -x["articles"], -(x["quality"] if x["quality"] is not None else -1.0)))
    top_stories = top_stories[:15]

    total_stories = len(story_rows)
    total_articles = len(art_rows)
    top_tags = [
        {
            "tag": t,
            "stories": cnt,
            "share": round(100.0 * cnt / total_stories, 1) if total_stories else 0.0,
            "avg_quality": round(tag_qual_sum[t] / tag_qual_n[t], 2) if tag_qual_n[t] else 0.0,
            "avg_outlets": round(tag_outlet_sum[t] / cnt, 2),
        }
        for t, cnt in tag_stories.most_common(25)
    ]

    # Quality vs Reporting Speed (multi-outlet stories only) + Outlet Pair Overlap
    outlet_lags: dict[str, list[float]] = {}
    outlet_firsts: dict[str, float] = {}
    outlet_multi: Counter[str] = Counter()
    pair_overlap: Counter[tuple[str, str]] = Counter()
    all_outlet_stories: dict[str, set[int]] = {}
    for sid, outs in story_outlets.items():
        for nm in outs:
            all_outlet_stories.setdefault(nm, set()).add(sid)
        names = sorted(outs)
        if len(names) >= 2:
            for i in range(len(names)):
                for j in range(i + 1, len(names)):
                    pair_overlap[(names[i], names[j])] += 1

    for events in story_first_ts.values():
        by_outlet: dict[str, dt.datetime] = {}
        for parsed, outl in events:
            prev = by_outlet.get(outl)
            if prev is None or parsed < prev:
                by_outlet[outl] = parsed
        if len(by_outlet) < 2:
            continue
        ordered = sorted(by_outlet.items(), key=lambda kv: kv[1])
        earliest = ordered[0][1]
        in_wave = [
            (outl, ts_val)
            for outl, ts_val in ordered
            if max(0.0, (ts_val - earliest).total_seconds() / 60.0) <= media_analysis.MAX_LAG_MIN
        ]
        if len(in_wave) < 2:
            continue
        tied_earliest = [outl for outl, ts_val in in_wave if ts_val == earliest]
        for outl, ts_val in in_wave:
            outlet_multi[outl] += 1
            lag_min = max(0.0, (ts_val - earliest).total_seconds() / 60.0)
            outlet_lags.setdefault(outl, []).append(lag_min)
        share = 1.0 / len(tied_earliest)
        for outl in tied_earliest:
            outlet_firsts[outl] = outlet_firsts.get(outl, 0.0) + share

    all_ok_q = [q for qs in outlet_ok_quals.values() for q in qs]
    prior_q = (sum(all_ok_q) / len(all_ok_q)) if all_ok_q else 5.0
    quality_speed = []
    for outl, m_cnt in outlet_multi.items():
        if m_cnt < 3:
            continue
        lags = outlet_lags.get(outl, [])
        quals = outlet_ok_quals.get(outl) or outlet_all_quals.get(outl) or []
        if not lags or not quals:
            continue
        med_lag = statistics.median(lags)
        q_sum = sum(quals)
        q_n = len(quals)
        shrunk = media_analysis.bayesian_quality(q_sum, q_n, prior_q)
        quality_speed.append({
            "outlet": outl,
            "avg_quality": round(q_sum / q_n, 2),
            "quality_shrunk": round(shrunk, 2) if shrunk is not None else round(q_sum / q_n, 2),
            "quality_n": q_n,
            "median_lag_min": round(med_lag, 1),
            "first_pct": round(100.0 * outlet_firsts.get(outl, 0.0) / m_cnt, 1),
            "multi_stories": m_cnt,
            "articles": outlet_art_counts[outl],
        })
    quality_speed.sort(key=lambda x: (-x["multi_stories"], x["median_lag_min"]))
    quality_speed = quality_speed[:35]

    overlap_rows = []
    for (a, b), cnt in pair_overlap.items():
        union = len(all_outlet_stories.get(a, set()) | all_outlet_stories.get(b, set()))
        pct = round(100.0 * cnt / union, 1) if union else 0.0
        overlap_rows.append({"a": a, "b": b, "shared": cnt, "overlap_pct": pct})
    min_shared = [r for r in overlap_rows if r["shared"] >= 3]
    pool = min_shared if len(min_shared) >= 5 else overlap_rows
    pool.sort(key=lambda x: (-x["overlap_pct"], -x["shared"], x["a"], x["b"]))
    outlet_overlap = pool[:15]

    result = {
        "days": days,
        "totals": {
            "stories": total_stories,
            "articles": total_articles,
            "outlets": len(outlet_art_counts),
            "multi_outlet_stories": multi_outlet_stories,
            "multi_outlet_pct": round(100.0 * multi_outlet_stories / total_stories, 1) if total_stories else 0.0,
            "avg_quality": round(qual_sum / qual_n, 2) if qual_n else 0.0,
            "breaking_stories": breaking_count,
            "dedup_saved_pct": round(100.0 * dup_count / total_articles, 1) if total_articles else 0.0,
            "skipped_pct": round(100.0 * skipped_count / total_articles, 1) if total_articles else 0.0,
        },
        "volume_series": [daily[d] for d in day_keys],
        "top_tags": top_tags,
        "quality_speed": quality_speed,
        "outlet_overlap": outlet_overlap,
        "top_stories": top_stories,
    }
    with _cache_lock:
        if len(_cache) >= _CACHE_MAX_ENTRIES and key not in _cache:
            oldest_key = min(_cache.items(), key=lambda kv: kv[1][0])[0]
            _cache.pop(oldest_key, None)
        _cache[key] = (now_mono + _CACHE_TTL_S, result)
    return _with_lang(result, lang)
