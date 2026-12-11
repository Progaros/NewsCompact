"""Experimental media / outlet analysis (quality metrics + budgeted LLM bias sampling).

Designed as a self-contained, toggleable module (``NEWS_MEDIA_ANALYSIS_ENABLED=1``):
- Objective SQL metrics (0 LLM cost): article volume, full-text ratio, average quality on
  full-text articles, first-to-report rate on multi-outlet stories, duplicate/copy ratio,
  exclusive story share, top topics, and "blind spots" (major stories covered by >=4 other
  outlets that this outlet missed).
- Budgeted LLM sampling (capped below ``NEWS_MEDIA_ANALYSIS_MAX_LLM_SHARE``, default 8% of
  7-day LLM tokens): analyzes a balanced sample of full-text articles *without* revealing the
  outlet/domain name in the prompt, recording political compass coordinates (economic &
  social axes, only when political), tone, clickbait score (0..10), and favored/criticized
  people or groups into ``ArticleBias``.
"""
from __future__ import annotations

import datetime as dt
import json
import logging
import math
import re
import sqlite3
import statistics
import threading
import time
from collections import Counter
from collections.abc import Callable
from typing import Any

from . import config, db, ollama, scoring

log = logging.getLogger("news.media-analysis")

TONES = ("factual", "emotional", "alarmist", "opinionated")
_MAX_WORDS = 550
_CLICKBAIT_HIGH_THRESHOLD = 4
# Non-editorial aggregators / academic preprints / encyclopedias are excluded from LLM bias sampling.
_NON_PUBLISHER_CATEGORIES = frozenset({"reddit", "hacker news", "journals", "wikipedia"})
_NON_PUBLISHER_OUTLETS = frozenset({
    "reddit.com", "upvoterss.olli.info", "news.ycombinator.com", "arxiv.org", "en.wikipedia.org",
})

_METRICS_CACHE_TTL = 300.0
_metrics_cache_lock = threading.Lock()
_metrics_compute_lock = threading.Lock()
_metrics_cache: dict[tuple[str, int], tuple[float, dict[str, dict[str, Any]]]] = {}


def invalidate_cache() -> None:
    """Clear cached outlet metrics (called after new samples are saved)."""
    with _metrics_cache_lock:
        _metrics_cache.clear()


_ENTITY_ALIASES: dict[str, str] = {
    "trump": "Donald Trump",
    "donald j. trump": "Donald Trump",
    "donald trump": "Donald Trump",
    "trump administration": "Trump administration",
    "u.s.": "United States",
    "us": "United States",
    "usa": "United States",
    "united states": "United States",
    "russian military": "Russia",
    "kremlin": "Russia",
    "kreml": "Russia",
    "die grünen": "Grüne",
    "grüne": "Grüne",
    "bündnis 90/die grünen": "Grüne",
    "afd-fraktion": "AfD",
    "afd": "AfD",
    "spd": "SPD",
    "cdu": "CDU",
    "csu": "CSU",
    "fdp": "FDP",
    "svp": "SVP",
    "die linke": "Die Linke",
    "rockstar": "Rockstar Games",
    "rockstar games": "Rockstar Games",
    "eu-kommission": "European Commission",
    "european commission": "European Commission",
    "eu": "European Union",
    "european union": "European Union",
    "german federal government": "Bundesregierung",
    "german government": "Bundesregierung",
    "bundesregierung": "Bundesregierung",
}

_OFFICIAL_SUFFIXES = (".gov", ".bund.de", ".europa.eu", "bundestag.de", "bverwg.de", "bundesgesundheitsministerium.de", "foerderdatenbank.de", "edoc.rki.de")
_SCIENCE_DOMAINS = frozenset({"arxiv.org", "nature.com", "science.org", "pnas.org", "sciencedaily.com", "chemistryworld.com", "cen.acs.org", "aerzteblatt.de", "aerztezeitung.de"})
_TECH_DOMAINS = frozenset({"heise.de", "netzwelt.de", "feedburner.com/netzwelt", "stadt-bremerhaven.de", "netzpolitik.org", "theregister.com", "arstechnica.com", "schneier.com", "krebsonsecurity.com", "tarnkappe.info", "nextcloud.com", "home-assistant.io", "eff.org", "ccc.de", "privacyinternational.org", "rockpapershotgun.com", "gamesindustry.biz", "whatmodel.sh"})
_AGGREGATOR_DOMAINS = frozenset({"reddit.com", "upvoterss.olli.info", "news.ycombinator.com", "en.wikipedia.org"})


def _classify_group(outlet: str, categories: set[str]) -> str:
    o = outlet.lower()
    cats = {c.strip().lower() for c in categories if c and c.strip()}
    if o in _AGGREGATOR_DOMAINS or cats & {"reddit", "hacker news", "wikipedia"}:
        return "aggregator"
    if any(o.endswith(s) or o == s.lstrip(".") for s in _OFFICIAL_SUFFIXES) or cats & {"government", "official", "behörden"}:
        return "official"
    if o in _SCIENCE_DOMAINS or cats & {"science", "journals", "wissenschaft", "medicine", "health"}:
        return "science"
    if o in _TECH_DOMAINS or cats & {"tech", "technology", "security", "gaming", "it"}:
        return "tech"
    return "news"


def _entity_key(name: str) -> tuple[str, str]:
    cleaned = " ".join(str(name or "").split()).strip(" ,.;:-")
    # Strip trailing parenthetical qualifiers like "AfD (Ulrich Siegmund)" -> "AfD".
    base = re.sub(r"\s*\([^)]*\)\s*$", "", cleaned).strip() or cleaned
    low = base.lower()
    if low in _ENTITY_ALIASES:
        canon = _ENTITY_ALIASES[low]
        return canon.lower(), canon
    return low, base


def _outlet_self_tokens(outlet: str, feed_titles: list[str]) -> set[str]:
    stem = outlet.lower().split("/")[0]
    for suf in (".com", ".de", ".org", ".net", ".info", ".ch", ".at", ".co.uk", ".fr", ".biz", ".io", ".sh", ".gov", ".eu"):
        if stem.endswith(suf):
            stem = stem[: -len(suf)]
            break
    tokens = {stem, outlet.lower()}
    for ft in feed_titles:
        t = re.sub(r"\s*[-–|:].*$", "", ft or "").strip().lower()
        if len(t) >= 3:
            tokens.add(t)
    # Compact alphanumeric version for matching e.g. "jungewelt" <-> "junge Welt" or "amnesty" <-> "Amnesty International".
    compact = {re.sub(r"[^a-z0-9äöüß]+", "", x) for x in tokens if len(x) >= 3}
    return {x for x in compact if len(x) >= 3}


def _is_self_mention(entity_key: str, self_tokens: set[str]) -> bool:
    comp = re.sub(r"[^a-z0-9äöüß]+", "", entity_key.lower())
    if not comp or len(comp) < 3:
        return False
    for tok in self_tokens:
        if comp == tok or (len(tok) >= 4 and (comp.startswith(tok) or tok.startswith(comp))):
            return True
    return False


_SCHEMA = {
    "type": "object",
    "properties": {
        "political": {"type": "boolean"},
        "economic_axis": {"type": ["number", "null"], "minimum": -1.0, "maximum": 1.0},
        "social_axis": {"type": ["number", "null"], "minimum": -1.0, "maximum": 1.0},
        "tone": {"type": "string", "enum": list(TONES)},
        "clickbait": {"type": "integer", "minimum": 0, "maximum": 10},
        "favored": {"type": "array", "items": {"type": "string"}, "maxItems": 3},
        "criticized": {"type": "array", "items": {"type": "string"}, "maxItems": 3},
    },
    "required": ["political", "tone", "clickbait", "favored", "criticized"],
}

_SYSTEM = (
    "You are an objective media analyst evaluating a single news article (source anonymized). "
    "Judge ONLY from the article text and headline — do not guess the publisher.\n"
    "- political: true if the article has political, economic policy, or societal framing; "
    "false for purely technical, sports, weather, science, or neutral factual notices.\n"
    "- economic_axis: if political AND the article shows directional framing or balances competing "
    "economic viewpoints, rate from -1.0 (strongly left / state-interventionist / redistributive) "
    "through 0.0 (explicitly balanced) to +1.0 (strongly market-liberal / deregulatory / pro-business). "
    "Set null if not political or if it is a dry factual wire notice with no economic framing.\n"
    "- social_axis: if political AND the article shows directional framing or balances competing "
    "social viewpoints, rate from -1.0 (strongly progressive / civil-libertarian) through 0.0 "
    "(explicitly balanced) to +1.0 (strongly conservative / law-and-order / traditional). "
    "Set null if not political or if it is a dry factual wire notice with no social framing.\n"
    "- tone: 'factual' (neutral reporting), 'emotional', 'alarmist', or 'opinionated'.\n"
    "- clickbait: integer 0-10 judging headline manipulation vs the body (do NOT penalize factual "
    "reporting of genuinely dramatic/urgent real events):\n"
    "  0-1 = plain, accurate headline stating the core fact directly;\n"
    "  2-3 = mild teaser, emotional color, or punchy phrasing that still matches the body;\n"
    "  4-6 = curiosity-gap withholding the key fact ('Darum...', 'Dieses Detail...', 'Was jetzt droht', "
    "teasing a mystery/pattern without naming it), question-bait, or noticeable exaggeration vs body;\n"
    "  7-8 = heavy sensationalism/hype ('SCHOCK', 'Hammer', ALL-CAPS, '?!') or headline overpromising "
    "what the body hedges/buries;\n"
    "  9-10 = blatantly misleading or contradicted by the body.\n"
    "- favored: up to 3 specific people, parties, companies, or groups clearly endorsed or portrayed "
    "favorably by EDITORIAL FRAMING (empty list if neutral! Do NOT list someone merely because the "
    "article neutrally reports their win, statement, or court ruling).\n"
    "- criticized: up to 3 specific people, parties, companies, or groups clearly criticized or "
    "portrayed negatively by EDITORIAL FRAMING (empty list if neutral! Do NOT list someone merely "
    "because the article neutrally quotes an opponent). Use concise canonical names."
)


def _outlet_of_feeds(conn: sqlite3.Connection) -> dict[int, str]:
    return {
        int(fid): scoring.outlet_key(site, xml) or f"feed:{fid}"
        for fid, site, xml in conn.execute("SELECT id, site_url, xml_url FROM Feed")
    }


def budget_status(conn: sqlite3.Connection, days: int = 7) -> dict[str, Any]:
    """Current 7-day LLM token share spent on ``role='analysis'`` vs the configured cap."""
    since = (dt.datetime.now(dt.UTC).date() - dt.timedelta(days=days - 1)).isoformat()
    row = conn.execute(
        "SELECT "
        "COALESCE(SUM(CASE WHEN role = 'analysis' THEN in_tokens + out_tokens ELSE 0 END), 0), "
        "COALESCE(SUM(CASE WHEN role != 'embedding' THEN in_tokens + out_tokens ELSE 0 END), 0) "
        "FROM ModelTokenStats WHERE day >= ?",
        (since,),
    ).fetchone()
    analysis_tok = int(row[0] or 0)
    total_llm_tok = int(row[1] or 0)
    share = (analysis_tok / total_llm_tok) if total_llm_tok > 0 else 0.0
    total_analyzed = int(conn.execute("SELECT count(*) FROM ArticleBias").fetchone()[0])
    cap = max(0.0, min(1.0, config.MEDIA_ANALYSIS_MAX_LLM_SHARE))
    within = True if cap <= 0 else ((share < cap) if total_llm_tok > 0 else (total_analyzed < 5))
    return {
        "enabled": config.MEDIA_ANALYSIS_ENABLED,
        "analysis_tokens_7d": analysis_tok,
        "total_llm_tokens_7d": total_llm_tok,
        "share": round(share, 4),
        "max_share": cap,
        "within_budget": within,
        "total_analyzed": total_analyzed,
    }


def _clean_entities(raw: Any) -> list[str]:
    if not isinstance(raw, list):
        return []
    out: list[str] = []
    seen: set[str] = set()
    for item in raw:
        name = " ".join(str(item or "").split()).strip(" ,.;:-")[:60]
        if not name or len(name) < 2:
            continue
        key = name.lower()
        if key not in seen:
            seen.add(key)
            out.append(name)
        if len(out) >= 3:
            break
    return out


def _clamp_axis(val: Any) -> float | None:
    if val is None:
        return None
    try:
        return round(max(-1.0, min(1.0, float(val))), 3)
    except (TypeError, ValueError):
        return None


def analyze_article(conn: sqlite3.Connection, article: dict[str, Any], outlet: str) -> dict[str, Any] | None:
    """Run one anonymized structured LLM call on ``article`` and persist into ``ArticleBias``."""
    title = (article.get("title") or "").strip()
    body = " ".join(str(article.get("content_raw") or "").split()[:_MAX_WORDS])
    if not title or len(body) < 180:
        return None

    res = ollama.structured(
        _SCHEMA,
        [
            {"role": "system", "content": _SYSTEM},
            {"role": "user", "content": f"Headline: {title}\n\nArticle:\n{body}"},
        ],
        temperature=0.0,
        num_predict=300,
        timeout=config.HARNESS_TIMEOUT,
        prose_fallback=True,
        model=config.MEDIA_ANALYSIS_MODEL,
        role="analysis",
    )
    if not isinstance(res, dict):
        return None

    political = bool(res.get("political"))
    econ = _clamp_axis(res.get("economic_axis")) if political else None
    soc = _clamp_axis(res.get("social_axis")) if political else None
    tone = res.get("tone") if res.get("tone") in TONES else "factual"
    try:
        clickbait = max(0, min(10, int(round(float(res.get("clickbait") or 0)))))
    except (TypeError, ValueError):
        clickbait = 0
    favored = _clean_entities(res.get("favored"))
    criticized = _clean_entities(res.get("criticized"))

    conn.execute(
        "INSERT OR REPLACE INTO ArticleBias "
        "(article_id, outlet, political, economic_axis, social_axis, tone, clickbait, favored, criticized) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (
            article["id"],
            outlet,
            int(political),
            econ,
            soc,
            tone,
            clickbait,
            json.dumps(favored, ensure_ascii=False),
            json.dumps(criticized, ensure_ascii=False),
        ),
    )
    return {
        "article_id": article["id"],
        "outlet": outlet,
        "political": political,
        "economic_axis": econ,
        "social_axis": soc,
        "tone": tone,
        "clickbait": clickbait,
        "favored": favored,
        "criticized": criticized,
    }


def _pick_candidates(conn: sqlite3.Connection, limit: int, *,
                     respect_budget: bool = True) -> list[tuple[dict[str, Any], str]]:
    """Pick unanalyzed full-text articles balanced across news publishers with fewest 30d samples first."""
    outlet_of = _outlet_of_feeds(conn)
    skip_feeds = {
        int(fid) for fid, cat in conn.execute("SELECT id, COALESCE(category, '') FROM Feed")
        if cat.strip().lower() in _NON_PUBLISHER_CATEGORIES
    }
    counts_30d = dict(conn.execute(
        "SELECT outlet, count(*) FROM ArticleBias WHERE analyzed_at >= datetime('now', '-30 days') GROUP BY outlet"
    ).fetchall())
    cap_30d = config.MEDIA_ANALYSIS_MAX_PER_OUTLET_30D if respect_budget else 0

    # Window per feed so slow/weekly outlets are never starved out by high-volume feeds.
    rows = conn.execute(
        "WITH ranked AS ("
        "  SELECT a.id, a.feed_id, a.title, a.content_raw, a.created_at, "
        "         ROW_NUMBER() OVER (PARTITION BY a.feed_id ORDER BY a.created_at DESC) AS rn "
        "  FROM Article a "
        "  LEFT JOIN ArticleBias b ON b.article_id = a.id "
        "  WHERE b.article_id IS NULL "
        "    AND a.content_class = 'ok' "
        "    AND a.duplicate_of IS NULL "
        "    AND a.story_id IS NOT NULL "
        "    AND length(COALESCE(a.content_raw, '')) >= 250 "
        "    AND a.created_at >= datetime('now', '-14 days')"
        ") "
        "SELECT id, feed_id, title, content_raw, created_at FROM ranked WHERE rn <= 3 "
        "ORDER BY created_at DESC"
    ).fetchall()

    # Prefer outlets with fewer 30-day samples so small/medium publishers catch up quickly.
    by_outlet: dict[str, list[dict[str, Any]]] = {}
    for r in rows:
        fid = int(r["feed_id"])
        if fid in skip_feeds:
            continue
        out = outlet_of.get(fid)
        if not out or out.lower() in _NON_PUBLISHER_OUTLETS:
            continue
        if cap_30d > 0 and counts_30d.get(out, 0) >= cap_30d:
            continue
        by_outlet.setdefault(out, []).append(dict(r))

    picked: list[tuple[dict[str, Any], str]] = []
    local_counts = dict(counts_30d)
    while len(picked) < limit and by_outlet:
        best_outlet = min(by_outlet, key=lambda o: (local_counts.get(o, 0), o))
        art = by_outlet[best_outlet].pop(0)
        if not by_outlet[best_outlet]:
            del by_outlet[best_outlet]
        if cap_30d > 0 and local_counts.get(best_outlet, 0) >= cap_30d:
            by_outlet.pop(best_outlet, None)
            continue
        picked.append((art, best_outlet))
        local_counts[best_outlet] = local_counts.get(best_outlet, 0) + 1
    return picked


def run(
    max_articles: int | None = None,
    *,
    respect_budget: bool = True,
    should_stop: Callable[[], bool] | None = None,
) -> dict[str, Any]:
    """Analyze a small budgeted batch of unanalyzed full-text articles."""
    limit = max(1, int(max_articles if max_articles is not None else config.MEDIA_ANALYSIS_MAX_PER_RUN))
    analyzed = 0
    skipped_budget = False
    with db.get_conn() as conn:
        b = budget_status(conn)
        if respect_budget and (not config.MEDIA_ANALYSIS_ENABLED or not b["within_budget"]):
            return {"analyzed": 0, "skipped_budget": True, "budget": b}
        candidates = _pick_candidates(conn, limit, respect_budget=respect_budget)

    for art, outlet in candidates:
        if should_stop and should_stop():
            break
        with db.get_conn() as conn:
            if respect_budget and not budget_status(conn)["within_budget"]:
                skipped_budget = True
                break
            try:
                if analyze_article(conn, art, outlet) is not None:
                    analyzed += 1
            except Exception as e:  # noqa: BLE001
                log.warning("media analysis failed for article %s (%s): %s", art["id"], outlet, e)
                break
    if analyzed > 0:
        invalidate_cache()
    with db.get_conn() as conn:
        b = budget_status(conn)
    return {"analyzed": analyzed, "skipped_budget": skipped_budget, "budget": b}


# --- Aggregations & SQL quality metrics --------------------------------------
def _effective_pub(pub: str | None, created: str | None) -> str:
    """Use published_date unless it is midnight-rounded (date-only RSS), in which case created_at."""
    p = (pub or "").strip()
    if not p or p.endswith("00:00:00"):
        return (created or p or "").strip()
    return p


def _net_entities(pos_counts: Counter[str], neg_counts: Counter[str],
                  display_names: dict[str, Counter[str]], analyzed: int) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Split entities into clearly net-favored (>=65%) and net-criticized (<=35%) lists."""
    min_total = 3 if analyzed >= 15 else (2 if analyzed >= 6 else 1)
    favored: list[dict[str, Any]] = []
    criticized: list[dict[str, Any]] = []
    for key in set(pos_counts) | set(neg_counts):
        pos = pos_counts.get(key, 0)
        neg = neg_counts.get(key, 0)
        total = pos + neg
        if total < min_total:
            continue
        share = pos / total
        label = display_names[key].most_common(1)[0][0]
        if share >= 0.65:
            favored.append({"name": label, "count": pos, "against": neg, "net": pos - neg, "share": round(share, 2)})
        elif share <= 0.35:
            criticized.append({"name": label, "count": neg, "against": pos, "net": neg - pos, "share": round(1.0 - share, 2)})
    favored.sort(key=lambda x: (-x["net"], -x["count"], x["name"]))
    criticized.sort(key=lambda x: (-x["net"], -x["count"], x["name"]))
    return favored[:6], criticized[:6]


def _compute_outlet_metrics(conn: sqlite3.Connection, days: int) -> dict[str, dict[str, Any]]:
    cache_key = (str(config.DB_PATH), int(days))
    now_mono = time.monotonic()
    with _metrics_cache_lock:
        hit = _metrics_cache.get(cache_key)
        if hit is not None and now_mono - hit[0] < _METRICS_CACHE_TTL:
            return hit[1]
    with _metrics_compute_lock:
        now_mono = time.monotonic()
        with _metrics_cache_lock:
            hit = _metrics_cache.get(cache_key)
            if hit is not None and now_mono - hit[0] < _METRICS_CACHE_TTL:
                return hit[1]
        return _compute_outlet_metrics_uncached(conn, days, cache_key)


def _compute_outlet_metrics_uncached(
    conn: sqlite3.Connection, days: int, cache_key: tuple[str, int]
) -> dict[str, dict[str, Any]]:
    now_mono = time.monotonic()

    cutoff = f"-{int(days)} days"
    outlet_of = _outlet_of_feeds(conn)
    feed_titles: dict[str, list[str]] = {}
    feed_cats: dict[str, set[str]] = {}
    for fid, title, cat in conn.execute("SELECT id, title, COALESCE(category, '') FROM Feed ORDER BY title"):
        o = outlet_of.get(int(fid))
        if o:
            feed_titles.setdefault(o, []).append(title)
            if cat:
                feed_cats.setdefault(o, set()).add(cat)

    # 1. Single-pass Article scan using tuple unpacking (avoids double-scan and sqlite3.Row dict overhead).
    stats: dict[str, dict[str, Any]] = {}
    story_outlets: dict[int, list[tuple[str, str]]] = {}
    cur = conn.cursor()
    cur.row_factory = None
    for fid, sid, quality, cclass, dup_of, pub_date, created_at in cur.execute(
        "SELECT feed_id, story_id, quality, content_class, duplicate_of, published_date, created_at "
        "FROM Article WHERE created_at >= datetime('now', ?)",
        (cutoff,),
    ):
        o = outlet_of.get(fid)
        if not o:
            continue
        st = stats.get(o)
        if st is None:
            st = stats[o] = {
                "outlet": o,
                "feeds": feed_titles.get(o, []),
                "category_group": _classify_group(o, feed_cats.get(o, set())),
                "articles": 0,
                "fulltext": 0,
                "duplicates": 0,
                "ok_q_sum": 0.0,
                "ok_q_n": 0,
                "all_q_sum": 0.0,
                "all_q_n": 0,
                "stories": set(),
                "first_hits": 0,
                "multi_stories": 0,
                "exclusive_stories": 0,
                "lags_min": [],
                "feed_stats": {},
            }
        st["articles"] += 1
        fs = st["feed_stats"].get(fid)
        if fs is None:
            fs = st["feed_stats"][fid] = {"articles": 0, "fulltext": 0}
        fs["articles"] += 1
        if cclass == "ok":
            st["fulltext"] += 1
            fs["fulltext"] += 1
            if quality is not None:
                st["ok_q_sum"] += quality
                st["ok_q_n"] += 1
        if quality is not None:
            st["all_q_sum"] += quality
            st["all_q_n"] += 1
        if dup_of is not None:
            st["duplicates"] += 1
        if sid is not None:
            st["stories"].add(sid)
            story_outlets.setdefault(sid, []).append((o, _effective_pub(pub_date, created_at)))

    # First-to-report, reporting lag & exclusive story shares.
    for sid, entries in story_outlets.items():
        distinct: dict[str, str] = {}
        for o, pub in entries:
            if o not in distinct or (pub and (not distinct[o] or pub < distinct[o])):
                distinct[o] = pub
        if len(distinct) == 1:
            only = next(iter(distinct))
            stats[only]["exclusive_stories"] += 1
        elif len(distinct) >= 2:
            earliest_o, earliest_ts = min(distinct.items(), key=lambda kv: kv[1] or "9999")
            t0 = db.parse_ts(earliest_ts)
            for o, ts in distinct.items():
                stats[o]["multi_stories"] += 1
                if o != earliest_o and t0 is not None:
                    t1 = db.parse_ts(ts)
                    if t1 is not None and t1 >= t0:
                        lag = (t1 - t0).total_seconds() / 60.0
                        if lag <= 48 * 60:  # ignore revived multi-week stories
                            stats[o]["lags_min"].append(lag)
            stats[earliest_o]["first_hits"] += 1

    # Top tags per outlet (from their stories).
    all_sids = list(story_outlets)
    tag_map: dict[int, list[str]] = {}
    if all_sids:
        for sid, raw_tags in conn.execute(
            "SELECT id, tags FROM Story WHERE id IN (SELECT value FROM json_each(?))",
            (json.dumps(all_sids),),
        ):
            tag_map[int(sid)] = db.json_list(raw_tags)

    # 2. LLM ArticleBias aggregates + same-story framing delta.
    bias_rows = conn.execute(
        "SELECT b.outlet, b.political, b.economic_axis, b.social_axis, b.tone, b.clickbait, "
        "b.favored, b.criticized, a.story_id "
        "FROM ArticleBias b LEFT JOIN Article a ON a.id = b.article_id "
        "WHERE b.analyzed_at >= datetime('now', ?)",
        (cutoff,),
    ).fetchall()
    bias_by_outlet: dict[str, dict[str, Any]] = {}
    # story_id -> outlet -> lists of metrics for same-story framing comparison
    by_story: dict[int, dict[str, dict[str, list[float]]]] = {}
    self_tokens_cache: dict[str, set[str]] = {}

    for r in bias_rows:
        raw_o = r["outlet"]
        o = config.OUTLET_GROUPS.get(raw_o, raw_o)
        b = bias_by_outlet.setdefault(o, {
            "analyzed": 0,
            "political": 0,
            "econ": [],
            "soc": [],
            "tones": Counter(),
            "clickbaits": [],
            "favored": Counter(),
            "criticized": Counter(),
            "ent_names": {},
        })
        b["analyzed"] += 1
        tone = r["tone"] or "factual"
        b["tones"][tone] += 1
        cb = int(r["clickbait"] or 0)
        b["clickbaits"].append(cb)
        if r["political"]:
            b["political"] += 1
            if r["economic_axis"] is not None:
                b["econ"].append(float(r["economic_axis"]))
            if r["social_axis"] is not None:
                b["soc"].append(float(r["social_axis"]))

        stok = self_tokens_cache.get(o)
        if stok is None:
            stok = self_tokens_cache[o] = _outlet_self_tokens(o, feed_titles.get(o, []))
        for name in db.json_list(r["favored"]):
            if name:
                ek, label = _entity_key(str(name))
                if ek and not _is_self_mention(ek, stok):
                    b["favored"][ek] += 1
                    b["ent_names"].setdefault(ek, Counter())[label] += 1
        for name in db.json_list(r["criticized"]):
            if name:
                ek, label = _entity_key(str(name))
                if ek and not _is_self_mention(ek, stok):
                    b["criticized"][ek] += 1
                    b["ent_names"].setdefault(ek, Counter())[label] += 1

        sid = r["story_id"]
        if sid is not None:
            entry = by_story.setdefault(int(sid), {}).setdefault(o, {"econ": [], "soc": [], "cb": []})
            entry["cb"].append(float(cb))
            if r["political"]:
                if r["economic_axis"] is not None:
                    entry["econ"].append(float(r["economic_axis"]))
                if r["social_axis"] is not None:
                    entry["soc"].append(float(r["social_axis"]))

    # Compute same-story framing deltas: outlet value minus mean of peer outlets on the exact same story.
    delta_acc: dict[str, dict[str, list[float]]] = {}
    for sid, outlets_map in by_story.items():
        if len(outlets_map) < 2:
            continue
        for o, vals in outlets_map.items():
            da = delta_acc.setdefault(o, {"econ": [], "soc": [], "cb": []})
            for metric in ("econ", "soc", "cb"):
                if not vals[metric]:
                    continue
                other_means = [
                    sum(ov[metric]) / len(ov[metric])
                    for oo, ov in outlets_map.items()
                    if oo != o and ov[metric]
                ]
                if other_means:
                    my_mean = sum(vals[metric]) / len(vals[metric])
                    da[metric].append(my_mean - sum(other_means) / len(other_means))

    out: dict[str, dict[str, Any]] = {}
    for o, st in stats.items():
        n = st["articles"] or 1
        fulltext_pct = round(100 * st["fulltext"] / n)
        avg_quality = (
            round(st["ok_q_sum"] / st["ok_q_n"], 1) if st["ok_q_n"]
            else (round(st["all_q_sum"] / st["all_q_n"], 1) if st["all_q_n"] else None)
        )
        tags_c: Counter[str] = Counter()
        for sid in st["stories"]:
            for t in tag_map.get(sid, []):
                tags_c[t] += 1
        b = bias_by_outlet.get(o)
        analyzed = b["analyzed"] if b else 0
        avg_econ = round(sum(b["econ"]) / len(b["econ"]), 2) if b and b["econ"] else None
        avg_soc = round(sum(b["soc"]) / len(b["soc"]), 2) if b and b["soc"] else None
        econ_std = round(statistics.pstdev(b["econ"]), 2) if b and len(b["econ"]) >= 3 else None
        soc_std = round(statistics.pstdev(b["soc"]), 2) if b and len(b["soc"]) >= 3 else None
        avg_cb = round(sum(b["clickbaits"]) / len(b["clickbaits"]), 1) if b and b["clickbaits"] else None
        cb_pct = (round(100 * sum(1 for c in b["clickbaits"] if c >= _CLICKBAIT_HIGH_THRESHOLD) / len(b["clickbaits"]))
                  if b and b["clickbaits"] else None)
        non_factual_pct = (round(100 * sum(v for k, v in b["tones"].items() if k != "factual") / analyzed)
                           if b and analyzed else None)
        favored, criticized = (_net_entities(b["favored"], b["criticized"], b["ent_names"], analyzed)
                               if b else ([], []))
        da = delta_acc.get(o)
        framing_delta = None
        if da and max(len(da["econ"]), len(da["soc"]), len(da["cb"])) >= 3:
            framing_delta = {
                "n": max(len(da["econ"]), len(da["soc"]), len(da["cb"])),
                "econ": round(sum(da["econ"]) / len(da["econ"]), 2) if len(da["econ"]) >= 3 else None,
                "soc": round(sum(da["soc"]) / len(da["soc"]), 2) if len(da["soc"]) >= 3 else None,
                "clickbait": round(sum(da["cb"]) / len(da["cb"]), 1) if len(da["cb"]) >= 3 else None,
            }
        out[o] = {
            "outlet": o,
            "category_group": st["category_group"],
            "feeds": st["feeds"],
            "articles": st["articles"],
            "stories": len(st["stories"]),
            "fulltext_pct": fulltext_pct,
            "paywall_warning": st["articles"] >= 10 and fulltext_pct < 25,
            "duplicate_pct": round(100 * st["duplicates"] / n),
            "avg_quality": avg_quality,
            "first_pct": round(100 * st["first_hits"] / st["multi_stories"]) if st["multi_stories"] else None,
            "median_lag_min": round(statistics.median(st["lags_min"])) if st["lags_min"] else None,
            "exclusive_pct": round(100 * st["exclusive_stories"] / len(st["stories"])) if st["stories"] else None,
            "top_tags": [t for t, _ in tags_c.most_common(6)],
            "analyzed": analyzed,
            "political_n": b["political"] if b else 0,
            "economic_axis": avg_econ,
            "social_axis": avg_soc,
            "econ_std": econ_std,
            "soc_std": soc_std,
            "avg_clickbait": avg_cb,
            "clickbait_pct": cb_pct,
            "non_factual_pct": non_factual_pct,
            "tones": dict(b["tones"]) if b else {},
            "favored": favored,
            "criticized": criticized,
            "framing_delta": framing_delta,
            "_story_ids": st["stories"],
            "_feed_stats": st["feed_stats"],
        }

    with _metrics_cache_lock:
        _metrics_cache[cache_key] = (now_mono, out)
    return out


def _public_summary(entry: dict[str, Any]) -> dict[str, Any]:
    return {k: v for k, v in entry.items() if not k.startswith("_")}


def _fleet_median(metrics: dict[str, dict[str, Any]]) -> dict[str, float | None]:
    reliable = [m for m in metrics.values() if m["economic_axis"] is not None and m["social_axis"] is not None
                and m["political_n"] >= 10 and m["category_group"] != "aggregator"]
    if len(reliable) < 3:
        reliable = [m for m in metrics.values() if m["economic_axis"] is not None and m["social_axis"] is not None]
    if not reliable:
        return {"econ": None, "soc": None}
    return {
        "econ": round(statistics.median(m["economic_axis"] for m in reliable), 2),
        "soc": round(statistics.median(m["social_axis"] for m in reliable), 2),
    }


def outlets_overview(days: int = 30) -> dict[str, Any]:
    with db.get_conn() as conn:
        metrics = _compute_outlet_metrics(conn, days)
        budget = budget_status(conn)
    outlets = sorted((_public_summary(m) for m in metrics.values()), key=lambda x: (-x["articles"], x["outlet"]))
    return {"days": days, "budget": budget, "fleet_median": _fleet_median(metrics), "outlets": outlets}


def outlet_detail(outlet: str, days: int = 30, *, include_private: bool = True) -> dict[str, Any] | None:
    cutoff = f"-{int(days)} days"
    with db.get_conn() as conn:
        metrics = _compute_outlet_metrics(conn, days)
        raw_summary = metrics.get(outlet)
        if raw_summary is None:
            return None
        summary = _public_summary(raw_summary)
        my_group = raw_summary["category_group"]
        my_stories: set[int] = raw_summary["_story_ids"]
        feed_stats: dict[int, dict[str, int]] = raw_summary["_feed_stats"]

        outlet_of = _outlet_of_feeds(conn)
        my_feed_ids = [fid for fid, o in outlet_of.items() if o == outlet]

        # Coverage overlap: most similar outlets by Jaccard similarity on stories in the window.
        similar_outlets: list[dict[str, Any]] = []
        if my_stories:
            for other_o, other_m in metrics.items():
                if other_o == outlet:
                    continue
                other_s = other_m["_story_ids"]
                if not other_s:
                    continue
                shared = len(my_stories & other_s)
                if shared >= 3:
                    jaccard = shared / len(my_stories | other_s)
                    similar_outlets.append({
                        "outlet": other_o,
                        "shared": shared,
                        "overlap_pct": round(100 * jaccard),
                    })
            similar_outlets.sort(key=lambda x: (-x["overlap_pct"], -x["shared"], x["outlet"]))
            similar_outlets = similar_outlets[:5]

        # Full-window blind spots: stories covered by >=4 other outlets that this outlet missed.
        # Reuse the cached per-outlet story sets from _compute_outlet_metrics (avoids a full 30-day Article JOIN Story scan).
        peer_outlets = {o for o, m in metrics.items() if m["category_group"] == my_group}
        use_peers = len(peer_outlets) >= 5
        outlets_by_story: dict[int, set[str]] = {}
        for o_name, o_metrics in metrics.items():
            for sid in o_metrics["_story_ids"]:
                outlets_by_story.setdefault(sid, set()).add(o_name)

        all_cand_ids = [sid for sid, outs in outlets_by_story.items() if len(outs) >= 4 and outlet not in outs]
        peer_cand_ids = ([sid for sid, outs in outlets_by_story.items()
                          if len(outs & peer_outlets) >= 4 and outlet not in outs]
                         if use_peers else all_cand_ids)
        need_sids = list(set(all_cand_ids) | set(peer_cand_ids))
        story_meta: dict[int, sqlite3.Row] = {}
        if need_sids:
            for r in conn.execute(
                "SELECT id, headline, news_at, metrics FROM Story WHERE id IN (SELECT value FROM json_each(?))",
                (json.dumps(need_sids),),
            ):
                story_meta[int(r["id"])] = r

        def _build_blinds(cids: list[int], peer_only: bool) -> list[dict[str, Any]]:
            items: list[dict[str, Any]] = []
            for sid in cids:
                r = story_meta.get(sid)
                if r is None:
                    continue
                outs = outlets_by_story[sid]
                n_outs = len(outs & peer_outlets) if peer_only else len(outs)
                m = db.json_dict(r["metrics"])
                items.append({
                    "id": sid,
                    "headline": r["headline"],
                    "outlets": n_outs,
                    "urgency": m.get("urgency_level") or 5,
                    "news_at": r["news_at"],
                })
            items.sort(key=lambda x: (-x["outlets"], -x["urgency"], x["news_at"] or ""))
            return items[:10]

        blind_spots_all = _build_blinds(all_cand_ids, peer_only=False)
        blind_spots = _build_blinds(peer_cand_ids, peer_only=use_peers) if use_peers else blind_spots_all

        # Recent analyzed articles for this outlet (match both current key and grouped aliases).
        raw_aliases = [k for k, v in config.OUTLET_GROUPS.items() if v == outlet] + [outlet]
        samples = [
            {
                "article_id": r["article_id"],
                "story_id": r["story_id"],
                "title": r["title"],
                "url": r["url"],
                "political": bool(r["political"]),
                "economic_axis": r["economic_axis"],
                "social_axis": r["social_axis"],
                "tone": r["tone"],
                "clickbait": r["clickbait"],
                "favored": db.json_list(r["favored"]),
                "criticized": db.json_list(r["criticized"]),
                "analyzed_at": r["analyzed_at"],
            }
            for r in conn.execute(
                "SELECT b.*, a.title, a.url, a.story_id FROM ArticleBias b "
                "JOIN Article a ON a.id = b.article_id "
                "WHERE b.outlet IN (SELECT value FROM json_each(?)) "
                "ORDER BY b.analyzed_at DESC LIMIT 15",
                (json.dumps(raw_aliases),),
            ).fetchall()
        ]

        feeds_list = []
        if my_feed_ids:
            for r in conn.execute(
                "SELECT id, title, xml_url, enabled, last_error FROM Feed "
                "WHERE id IN (SELECT value FROM json_each(?)) ORDER BY title",
                (json.dumps(my_feed_ids),),
            ).fetchall():
                if not include_private and not r["enabled"]:
                    continue
                fs = feed_stats.get(int(r["id"]), {"articles": 0, "fulltext": 0})
                ft_pct = round(100 * fs["fulltext"] / fs["articles"]) if fs["articles"] else None
                entry = {
                    "id": r["id"],
                    "title": r["title"],
                    "enabled": bool(r["enabled"]),
                    "articles": fs["articles"],
                    "fulltext_pct": ft_pct,
                }
                if include_private:
                    entry["xml_url"] = r["xml_url"]
                    entry["last_error"] = r["last_error"]
                feeds_list.append(entry)

    return {
        "days": days,
        "summary": summary,
        "feeds": feeds_list,
        "similar_outlets": similar_outlets,
        "blind_spots": blind_spots,
        "blind_spots_all": blind_spots_all,
        "blind_spots_peer_group": my_group if use_peers else None,
        "samples": samples,
    }


def feed_summaries(conn: sqlite3.Connection, days: int = 30) -> dict[str, dict[str, Any]]:
    """Compact per-outlet summary for badges on the /feeds page."""
    metrics = _compute_outlet_metrics(conn, days)
    return {
        o: {
            "outlet": o,
            "avg_quality": m["avg_quality"],
            "analyzed": m["analyzed"],
            "economic_axis": m["economic_axis"],
            "social_axis": m["social_axis"],
            "avg_clickbait": m["avg_clickbait"],
        }
        for o, m in metrics.items()
    }
