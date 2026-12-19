"""Per-user 👍/👎 feedback and ⚙ Preferences (profile)."""
from __future__ import annotations

import datetime as dt
from typing import Annotated, Any, Literal

from fastapi import APIRouter, HTTPException, Query, Request
from pydantic import BaseModel, Field

from .. import config, db, heads_up, reports, scoring
from ..web import current_user, require_uid
from ._schemas import PodcastOptionsOptional

router = APIRouter()


class Feedback(BaseModel):
    story_id: int
    kind: str | None = None
    age: float = Field(0.0, ge=0, le=config.OFFLINE_MARK_MAX_HOURS * 3600)  # seconds since an offline click


class ReportSchedule(PodcastOptionsOptional):
    kind: Literal["brief", "pipeline", "podcast"]
    time: str = Field(pattern=r"^([01]\d|2[0-3]):[0-5]\d$")
    days: list[Annotated[int, Field(ge=0, le=6)]] = Field(default_factory=lambda: list(range(7)), max_length=7)
    enabled: bool = True


class HeadsUpSchedule(BaseModel):
    enabled: bool = False
    interval_minutes: int = Field(60, ge=1, le=10080)
    view: Literal["personal", "default", "both"] = "both"
    max_stories: int = Field(5, ge=3, le=30)


class Preferences(BaseModel):
    interest_regions: list[Annotated[str, Field(max_length=80)]] | None = Field(None, max_length=50)
    locations: list[Annotated[str, Field(max_length=80)]] | None = Field(None, max_length=50)
    min_quality: float | None = Field(None, ge=0, le=10)
    ntfy_reports: list[ReportSchedule] | None = Field(None, max_length=20)
    heads_up_schedule: HeadsUpSchedule | None = None
    excluded_feeds: list[int] | None = Field(None, max_length=2000)
    about: str | None = Field(None, max_length=1000)
    home_city: str | None = Field(None, max_length=80)
    home_country: str | None = Field(None, max_length=80)
    language: str | None = Field(None, pattern=r"^\s*([A-Za-z]{2,3})?\s*$")
    show_votes: bool | None = None  # 👍/👎 buttons on story cards
    semantic_ranking: bool | None = None  # explicit-only multi-vector semantic matching in "For you"
    theme: str | None = Field(None, max_length=32)
    theme_tint: str | None = Field(None, max_length=32)
    show_lang_toggle: bool | None = None
    translation_lang: str | None = Field(None, pattern=r"^\s*([A-Za-z]{2,3})?\s*$")
    shortcuts: dict[str, Annotated[str, Field(max_length=16)]] | None = Field(None, max_length=20)


class ProfileUpdate(BaseModel):
    preferences: Preferences = Field(default_factory=Preferences)
    tag_weights: dict[Annotated[str, Field(max_length=80)], float] | None = Field(None, max_length=500)
    source_weights: dict[Annotated[str, Field(max_length=200)], Annotated[float, Field(ge=0, le=1)]] | None = (
        Field(None, max_length=100))
    feed_weights: dict[int, Annotated[float, Field(ge=0, le=1)]] | None = Field(None, max_length=2000)


@router.post("/api/feedback")
def post_feedback(body: Feedback, request: Request):
    kind = None if body.kind in (None, "", "none") else body.kind
    if kind not in ("up", "down", None):
        raise HTTPException(400, "kind must be 'up', 'down' or null")
    uid = require_uid(request)
    profile = scoring.apply_feedback(body.story_id, kind, uid, body.age)
    if profile is None:
        raise HTTPException(404, "story not found")
    scoring.invalidate_ranking_cache(uid)
    return {"ok": True, "vote": kind, "profile": profile}


@router.get("/api/feedback")
def get_feedback(request: Request, limit: int = Query(200, ge=1, le=5000)):
    return {"ok": True, "log": scoring.feedback_log(limit, require_uid(request))}


@router.get("/api/profile")
def get_profile(request: Request):
    user = current_user(request)
    uid = require_uid(request)
    with db.get_conn() as conn:
        profile = scoring.get_user_profile(conn, uid)
        out = {
            **profile,
            "user": user,
            "home_defaults": {"home_city": config.USER_CITY, "home_country": config.USER_COUNTRY,
                              "language": config.USER_LANGUAGE},
            "source_trust": scoring.trust_weights(conn, profile),
            "source_trust_default": scoring.category_defaults(conn),
            "feed_trust": scoring.feed_trust_list(conn, profile),
            "translation": {
                "enabled": bool(config.TRANSLATION_ENABLED),
                "targets": list(config.TRANSLATION_TARGETS),
            },
        }
    if user["is_admin"]:  # ntfy pushes go to the server's one topic
        out["ntfy_reports"] = reports.schedules(profile)
        out["ntfy"] = {"enabled": bool(config.HEADS_UP_NTFY_URL), "kinds": reports.KINDS,
                       "server_time": dt.datetime.now().strftime("%H:%M")}
        out["heads_up_schedule"] = heads_up.schedule_config(profile)
        out["heads_up_status"] = {
            "personal": heads_up.last_generated_at(heads_up.user_key(uid)),
            "default": heads_up.last_generated_at(heads_up.DEFAULT),
        }
    return out


@router.put("/api/profile")
def put_profile(body: ProfileUpdate, request: Request):
    user = current_user(request)
    uid = require_uid(request)
    prefs = body.preferences.model_dump(exclude_none=True)
    for key in ("interest_regions", "locations"):
        if key in prefs:
            prefs[key] = [v.strip() for v in prefs[key] if v.strip()]
    if not user["is_admin"]:
        prefs.pop("ntfy_reports", None)
        prefs.pop("heads_up_schedule", None)
    for s in prefs.get("ntfy_reports", []):
        s["days"] = sorted(set(s["days"]))
    if "excluded_feeds" in prefs:
        prefs["excluded_feeds"] = sorted(set(prefs["excluded_feeds"]))
    if "about" in prefs:
        prefs["about"] = prefs["about"].strip()
    for key in ("home_city", "home_country", "language", "translation_lang"):
        if key in prefs:
            prefs[key] = prefs[key].strip().lower() if key in ("language", "translation_lang") else prefs[key].strip()
    if "theme" in prefs and prefs["theme"] not in config.VALID_THEMES:
        prefs.pop("theme", None)
    if "theme_tint" in prefs and prefs["theme_tint"] not in config.VALID_TINTS:
        prefs.pop("theme_tint", None)
    scoring.update_profile(prefs, body.tag_weights, body.source_weights, body.feed_weights, user_id=uid)
    scoring.invalidate_ranking_cache(uid)
    return get_profile(request)


def _project_tsne_2d(mat: Any) -> Any:
    """Deterministic PCA-initialized t-SNE on unit-normalized embeddings (pure NumPy)."""
    import numpy as np

    n = mat.shape[0]
    centered = mat - mat.mean(axis=0, keepdims=True)
    _u, _s, vt = np.linalg.svd(centered, full_matrices=False)
    y = (centered @ vt[:2].T).astype(np.float64)
    if n < 6:
        max_x = float(np.max(np.abs(y[:, 0]))) or 1.0
        max_y = float(np.max(np.abs(y[:, 1]))) or 1.0
        y[:, 0] /= max_x
        y[:, 1] /= max_y
        return y

    std = float(np.std(y))
    if std > 1e-9:
        y = y / std * 0.01

    # Cosine distance matrix in high-D space.
    dist = np.clip(1.0 - (mat.astype(np.float64) @ mat.astype(np.float64).T), 0.0, 2.0)
    np.fill_diagonal(dist, 0.0)
    dist_sq = dist * dist

    # Compute conditional probabilities P_{j|i} matching target perplexity via binary search.
    target_h = float(np.log(min(7.0, max(2.5, (n - 1) / 4.0))))
    p_cond = np.zeros((n, n), dtype=np.float64)
    for i in range(n):
        d_i = np.delete(dist_sq[i], i)
        beta = 1.0
        lo, hi = 0.0, float("inf")
        for _ in range(35):
            ex = np.exp(-d_i * beta)
            s = float(np.sum(ex))
            if s <= 1e-12:
                prob = np.full_like(d_i, 1.0 / len(d_i))
                h = float(np.log(len(d_i)))
            else:
                prob = ex / s
                h = float(np.log(s) + beta * np.sum(d_i * prob))
            diff = h - target_h
            if abs(diff) < 1e-4:
                break
            if diff > 0:
                lo = beta
                beta = beta * 2.0 if hi == float("inf") else 0.5 * (beta + hi)
            else:
                hi = beta
                beta = 0.5 * (beta + lo)
        p_cond[i, np.arange(n) != i] = prob

    P = (p_cond + p_cond.T) / (2.0 * n)
    P = np.maximum(P, 1e-12)

    vel = np.zeros_like(y)
    gains = np.ones_like(y)
    lr = 25.0
    for step in range(250):
        sq_norm = np.sum(y * y, axis=1, keepdims=True)
        sq_d = np.maximum(sq_norm + sq_norm.T - 2.0 * (y @ y.T), 0.0)
        num = 1.0 / (1.0 + sq_d)
        np.fill_diagonal(num, 0.0)
        Q = np.maximum(num / max(float(np.sum(num)), 1e-12), 1e-12)
        p_eff = P * 4.0 if step < 60 else P
        pq = (p_eff - Q) * num
        grad = 4.0 * (np.sum(pq, axis=1, keepdims=True) * y - pq @ y)
        mom = 0.5 if step < 60 else 0.8
        same_dir = (grad * vel) > 0
        gains = np.where(same_dir, np.maximum(gains * 0.8, 0.01), gains + 0.2)
        vel = mom * vel - lr * gains * grad
        y += vel
        y -= y.mean(axis=0, keepdims=True)

    max_x = float(np.max(np.abs(y[:, 0]))) or 1.0
    max_y = float(np.max(np.abs(y[:, 1]))) or 1.0
    y[:, 0] /= max_x
    y[:, 1] /= max_y
    return y


def _parse_iso_ts(raw: str | None) -> float | None:
    if not raw:
        return None
    s = str(raw).strip().replace("Z", "+00:00")
    try:
        parsed = dt.datetime.fromisoformat(s)
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=dt.UTC)
        return parsed.timestamp()
    except ValueError:
        return None


@router.get("/api/profile/insights")
def get_profile_insights(request: Request, days: int = Query(30, ge=7, le=90)):
    """Personal 2D tag interest map (PCA on TagVectors) + dwell-time focus,
    AboutVector/TagVector semantic suggestions, and tag hygiene."""
    import collections
    import hashlib
    import json
    import statistics

    import numpy as np

    uid = require_uid(request)
    cutoff = (dt.datetime.now(dt.UTC) - dt.timedelta(days=days)).strftime("%Y-%m-%d %H:%M:%S")
    _MIN_DWELL_S = 3.0
    _MAX_DWELL_S = 180.0

    with db.get_conn() as conn:
        profile = scoring.get_user_profile(conn, uid)
        explicit: dict[str, float] = {k.lower(): float(v) for k, v in (profile.get("tag_weights") or {}).items()}
        inferred: dict[str, float] = {k.lower(): float(v) for k, v in (profile.get("inferred_weights") or {}).items()}
        about_text = ((profile.get("preferences") or {}).get("about") or "").strip()

        # 1) Chronological StoryRead rows to compute session-safe dwell times (3s..180s).
        # Quick skips (<3s) and session ends (>180s or last click) are excluded.
        read_rows = conn.execute(
            "SELECT s.id, s.tags, r.read_at, COALESCE(NULLIF(TRIM(f.category), ''), 'Other') AS cat "
            "FROM StoryRead r "
            "JOIN Story s ON s.id = r.story_id "
            "LEFT JOIN Article a ON a.story_id = s.id "
            "LEFT JOIN Feed f ON f.id = a.feed_id "
            "WHERE r.user_id = ? AND r.read_at >= ? "
            "GROUP BY s.id "
            "ORDER BY r.read_at ASC, s.id ASC",
            (uid, cutoff),
        ).fetchall()

        cat_counts: collections.Counter[str] = collections.Counter()
        cat_dwell: collections.Counter[str] = collections.Counter()
        read_tag_counts: collections.Counter[str] = collections.Counter()
        tag_dwells: dict[str, list[float]] = collections.defaultdict(list)
        all_dwells: list[float] = []

        parsed_reads: list[tuple[float | None, str, list[str]]] = []
        for row in read_rows:
            cat = str(row["cat"] or "Other")
            cat_counts[cat] += 1
            try:
                tlist = json.loads(row["tags"] or "[]")
            except (ValueError, TypeError):
                tlist = []
            tags = [str(t or "").strip().lower() for t in tlist if isinstance(t, str) and str(t).strip()] if isinstance(tlist, list) else []
            for tl in tags:
                read_tag_counts[tl] += 1
            parsed_reads.append((_parse_iso_ts(row["read_at"]), cat, tags))

        for i in range(len(parsed_reads) - 1):
            ts, cat, tags = parsed_reads[i]
            nxt_ts = parsed_reads[i + 1][0]
            if ts is None or nxt_ts is None:
                continue
            delta = nxt_ts - ts
            if _MIN_DWELL_S <= delta <= _MAX_DWELL_S:
                all_dwells.append(delta)
                cat_dwell[cat] += delta
                for tl in set(tags):
                    tag_dwells[tl].append(delta)

        # 2) Active corpus tag frequencies over the last `days` (for unused-tag hygiene & semantic matching).
        corpus_tag_counts: collections.Counter[str] = collections.Counter()
        for (raw_tags,) in conn.execute(
            "SELECT tags FROM Story WHERE headline IS NOT NULL AND COALESCE(news_at, created_at) >= ?",
            (cutoff,),
        ).fetchall():
            try:
                tlist = json.loads(raw_tags or "[]")
            except (ValueError, TypeError):
                continue
            if isinstance(tlist, list):
                for t in set(str(x or "").strip().lower() for x in tlist if isinstance(x, str)):
                    if t:
                        corpus_tag_counts[t] += 1

        # 3) Load cached AboutVector directly from DB (instant, never blocks on offline embedder).
        about_vec: np.ndarray | None = None
        if about_text:
            digest = hashlib.sha256(about_text.encode("utf-8")).hexdigest()[:16]
            arow = conn.execute("SELECT embedding FROM AboutVector WHERE digest = ?", (digest,)).fetchone()
            if arow is not None and arow[0]:
                arr = np.frombuffer(arow[0], dtype=np.float32)
                norm = float(np.linalg.norm(arr))
                if arr.size and norm > 0:
                    about_vec = arr / norm

        # Per-tag median dwell for tags with >= 2 valid dwell measurements.
        global_med = float(statistics.median(all_dwells)) if all_dwells else 0.0
        tag_med_dwell: dict[str, tuple[float, int]] = {
            t: (float(statistics.median(ds)), len(ds))
            for t, ds in tag_dwells.items()
            if len(ds) >= 2
        }
        dwell_floor = 8.0

        # Candidate tags for vector loading: explicit + top inferred + top dwell + top 120 active corpus tags.
        top_dwell_tags = [
            t for t, (med, _n) in sorted(tag_med_dwell.items(), key=lambda kv: (kv[1][0], kv[1][1]), reverse=True)
            if t not in explicit and med >= dwell_floor
        ][:15]
        top_corpus_tags = [
            t for t, c in corpus_tag_counts.most_common(150)
            if t not in explicit and c >= 2
        ][:120]
        top_inferred_tags = [
            t for t, w in sorted(inferred.items(), key=lambda kv: abs(kv[1]), reverse=True)[:25]
            if t not in explicit and abs(w) >= 0.2
        ]
        need_vecs = list(dict.fromkeys([*explicit.keys(), *top_inferred_tags, *top_dwell_tags, *top_corpus_tags]))

        vec_map: dict[str, np.ndarray] = {}
        if need_vecs:
            ph = ",".join("?" * len(need_vecs))
            for t, blob in conn.execute(f"SELECT tag, embedding FROM TagVector WHERE tag IN ({ph})", need_vecs).fetchall():
                arr = np.frombuffer(blob, dtype=np.float32)
                norm = float(np.linalg.norm(arr))
                if arr.size and norm > 0:
                    vec_map[str(t)] = arr / norm

    # 4) Semantic profile matching: score active non-explicit tags against AboutVector & positive explicit tags.
    pos_explicit_anchors = [(t, vec_map[t]) for t, w in explicit.items() if w > 0 and t in vec_map]
    profile_matches: dict[str, tuple[float, str, int]] = {}  # tag -> (sim, reason, corpus_stories)
    for t in top_corpus_tags:
        v = vec_map.get(t)
        if v is None:
            continue
        about_sim = float(v @ about_vec) if (about_vec is not None and about_vec.shape == v.shape) else 0.0
        best_tag_sim = 0.0
        best_anchor = ""
        for anchor, av in pos_explicit_anchors:
            if av.shape != v.shape:
                continue
            sc = float(v @ av)
            if sc > best_tag_sim:
                best_tag_sim = sc
                best_anchor = anchor
        best_sim = max(about_sim, best_tag_sim)
        if best_sim >= 0.62:
            if about_sim >= best_tag_sim and about_sim >= 0.55:
                reason = "about"
            elif best_anchor:
                reason = f"#{best_anchor}"
            else:
                reason = ""
            profile_matches[t] = (best_sim, reason, int(corpus_tag_counts.get(t, 0)))

    # 5) Combine up to 52 tags for the 2D PCA map with reserved slots so large
    # explicit tag lists never starve dwell-focus, profile-match, or learned tags.
    pool: dict[str, tuple[float, str]] = {}
    sorted_explicit = sorted(explicit.items(), key=lambda kv: (-abs(kv[1]), kv[0]))
    for t, w in sorted_explicit[:34]:
        pool[t] = (w, "explicit")
    for t in top_dwell_tags[:8]:
        if t not in pool:
            med, _n = tag_med_dwell[t]
            pool[t] = (min(3.5, round(med / 15.0, 2)), "dwell")
    for t, (sc, _reason, _cnt) in sorted(profile_matches.items(), key=lambda kv: kv[1][0], reverse=True)[:6]:
        if t not in pool:
            pool[t] = (round(sc * 2.5, 2), "match")
    for t in top_inferred_tags[:4]:
        if t not in pool:
            pool[t] = (inferred[t], "learned")
    for t, w in sorted_explicit[34:]:
        if len(pool) >= 52:
            break
        if t not in pool:
            pool[t] = (w, "explicit")
    chosen = list(pool.keys())[:52]

    # 6) 2D PCA-initialized t-SNE projection + top semantic constellation edges.
    nodes: list[dict[str, Any]] = []
    edges: list[dict[str, Any]] = []
    tags_with_vecs = [t for t in chosen if t in vec_map]
    if len(tags_with_vecs) >= 3:
        mat = np.stack([vec_map[t] for t in tags_with_vecs], axis=0)
        coords = _project_tsne_2d(mat)

        for idx, t in enumerate(tags_with_vecs):
            w, kind = pool[t]
            med_s, samples = tag_med_dwell.get(t, (0.0, 0))
            pm = profile_matches.get(t)
            nodes.append({
                "tag": t,
                "x": round(float(coords[idx, 0]), 4),
                "y": round(float(coords[idx, 1]), 4),
                "weight": round(float(w), 2),
                "kind": kind,
                "reads": int(read_tag_counts.get(t, 0)),
                "median_sec": round(med_s, 1) if samples else 0,
                "samples": samples,
                "sim": round(pm[0], 3) if pm else 0,
                "reason": pm[1] if pm else "",
            })

        sim = mat @ mat.T
        seen_pairs: set[tuple[int, int]] = set()
        raw_edges: list[tuple[float, int, int]] = []
        for i in range(len(tags_with_vecs)):
            row_sims = [(float(sim[i, j]), j) for j in range(len(tags_with_vecs)) if j != i and sim[i, j] >= 0.70]
            row_sims.sort(reverse=True)
            for sc, j in row_sims[:2]:
                pair = (min(i, j), max(i, j))
                if pair not in seen_pairs:
                    seen_pairs.add(pair)
                    raw_edges.append((sc, pair[0], pair[1]))
        raw_edges.sort(reverse=True)
        edges = [{"a": a, "b": b, "sim": round(sc, 3)} for sc, a, b in raw_edges[:45]]

    # 7) Category mix: prefer real reading dwell time when >= 30s measured; otherwise fallback to read counts.
    total_reads = len(read_rows)
    total_dwell_sec = round(sum(all_dwells))
    categories: list[dict[str, Any]] = []
    categories_mode = "dwell" if total_dwell_sec >= 30 else "reads"
    if categories_mode == "dwell":
        top_cats = cat_dwell.most_common(5)
        other_s = sum(all_dwells) - sum(sec for _, sec in top_cats)
        for name, sec in top_cats:
            categories.append({
                "name": name,
                "seconds": round(sec),
                "count": int(cat_counts.get(name, 0)),
                "pct": round(100.0 * sec / sum(all_dwells), 1),
            })
        if other_s > 1:
            categories.append({
                "name": "Other",
                "seconds": round(other_s),
                "count": 0,
                "pct": round(100.0 * other_s / sum(all_dwells), 1),
            })
    elif total_reads:
        top_cats = cat_counts.most_common(5)
        other_n = total_reads - sum(c for _, c in top_cats)
        for name, cnt in top_cats:
            categories.append({"name": name, "count": cnt, "pct": round(100.0 * cnt / total_reads, 1)})
        if other_n > 0:
            categories.append({"name": "Other", "count": other_n, "pct": round(100.0 * other_n / total_reads, 1)})

    # 8) Smart tag suggestions: combine high dwell time + semantic profile matches + positive votes.
    sugg_map: dict[str, dict[str, Any]] = {}
    for t in top_dwell_tags:
        med_s, samples = tag_med_dwell[t]
        pm = profile_matches.get(t)
        score = (med_s / 10.0) + (pm[0] * 3.0 if pm else 0.0) + max(0.0, inferred.get(t, 0.0))
        sugg_map[t] = {
            "tag": t,
            "source": "dwell",
            "median_sec": round(med_s, 1),
            "samples": samples,
            "sim": round(pm[0], 3) if pm else 0,
            "reason": pm[1] if pm else "",
            "stories": int(corpus_tag_counts.get(t, 0)),
            "reads": int(read_tag_counts.get(t, 0)),
            "score": round(score, 2),
        }
    for t, (sc, reason, cnt) in profile_matches.items():
        if t in sugg_map:
            continue
        med_s, samples = tag_med_dwell.get(t, (0.0, 0))
        score = sc * 4.0 + (med_s / 20.0 if samples else 0.0) + max(0.0, inferred.get(t, 0.0))
        sugg_map[t] = {
            "tag": t,
            "source": "profile",
            "median_sec": round(med_s, 1) if samples else 0,
            "samples": samples,
            "sim": round(sc, 3),
            "reason": reason,
            "stories": cnt,
            "reads": int(read_tag_counts.get(t, 0)),
            "score": round(score, 2),
        }
    for t, w in inferred.items():
        if t not in explicit and w >= 0.6 and t not in sugg_map:
            med_s, samples = tag_med_dwell.get(t, (0.0, 0))
            sugg_map[t] = {
                "tag": t,
                "source": "learned",
                "median_sec": round(med_s, 1) if samples else 0,
                "samples": samples,
                "sim": 0,
                "reason": "",
                "stories": int(corpus_tag_counts.get(t, 0)),
                "reads": int(read_tag_counts.get(t, 0)),
                "score": round(w, 2),
            }
    suggested = sorted(sugg_map.values(), key=lambda x: x["score"], reverse=True)[:10]

    # 9) Tag hygiene for explicit tags: unused tags (0 stories in `days`) + near-duplicate / conflicting pairs.
    unused_tags = sorted(t for t in explicit if corpus_tag_counts.get(t, 0) == 0)[:15]
    explicit_vecs = [(t, explicit[t], vec_map[t]) for t in explicit if t in vec_map]
    overlaps: list[dict[str, Any]] = []
    for i in range(len(explicit_vecs)):
        ta, wa, va = explicit_vecs[i]
        for j in range(i + 1, len(explicit_vecs)):
            tb, wb, vb = explicit_vecs[j]
            if va.shape != vb.shape:
                continue
            sc = float(va @ vb)
            if sc >= 0.85:
                overlaps.append({
                    "a": ta,
                    "b": tb,
                    "sim": round(sc, 3),
                    "conflict": (wa > 0) != (wb > 0),
                })
    overlaps.sort(key=lambda x: (not x["conflict"], -x["sim"]))
    overlaps = overlaps[:6]

    return {
        "days": days,
        "read_count": total_reads,
        "measured_reads": len(all_dwells),
        "total_dwell_sec": total_dwell_sec,
        "median_dwell_sec": round(global_med, 1) if all_dwells else 0,
        "categories_mode": categories_mode,
        "nodes": nodes,
        "edges": edges,
        "categories": categories,
        "suggested_tags": suggested,
        "unused_tags": unused_tags,
        "overlaps": overlaps,
    }
