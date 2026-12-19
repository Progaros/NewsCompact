"""List-level rerank: MMR over the top of a ranked feed, so one topic or outlet can't fill the first screen.

    pick next = argmax  λ · (score · outlet_decay^n)/top_score - (1 - λ) · max similarity above

Similarity of two stories = max(rescaled cosine of their story vectors, StoryLink relation),
where a story vector is the normalized, content-class-weighted mean of its newest original
article vectors. Single-outlet stories also decay by DIVERSITY_OUTLET_DECAY for each earlier
single-outlet story from the same outlet (multi-outlet stories are not penalized).
Only the first DIVERSITY_POOL stories move, and only among themselves.
"""
from __future__ import annotations

import json
import sqlite3
import threading
from collections import OrderedDict
from typing import Any

try:
    import numpy as np
except ImportError:
    np = None  # type: ignore[assignment]

from . import config, db
from .clustering import dot, normalize

_PER_STORY = 8
# How much an article's text says about the story (title-only / broken bodies say little).
_SUFFICIENCY = {"ok": 1.0, "thin": 0.55, "broken": 0.1, "empty": 0.0}
_VEC_CACHE_MAX = 15000
_POINT_LOOKUP_THRESHOLD = 2000
_vec_cache: OrderedDict[tuple[str, int, tuple[tuple[int, float], ...]], list[float]] = OrderedDict()
_vec_lock = threading.Lock()


def _member_sig(picked: list[tuple[int, float]]) -> str:
    return ",".join(f"{aid}:{w:g}" for aid, w in picked)


def _fetch_article_vectors(conn: sqlite3.Connection, need_ids: list[int]) -> dict[int, list[float]]:
    if not need_ids:
        return {}
    if len(need_ids) <= _POINT_LOOKUP_THRESHOLD:
        # vec0 only uses its rowid index on equality lookups; IN(json_each) does a full table scan.
        out: dict[int, list[float]] = {}
        for aid in need_ids:
            row = conn.execute(
                f"SELECT embedding FROM {db.VECTOR_TABLE} WHERE article_id = ?", (aid,)
            ).fetchone()
            if row is not None:
                out[aid] = normalize(db.unpack_floats(bytes(row[0])))
        return out
    return {
        aid: normalize(db.unpack_floats(bytes(blob)))
        for aid, blob in conn.execute(
            f"SELECT article_id, embedding FROM {db.VECTOR_TABLE} "
            "WHERE article_id IN (SELECT value FROM json_each(?))",
            (json.dumps(need_ids),),
        )
    }


def _weighted_mean(picked: list[tuple[int, float]], raw_vecs: dict[int, list[float]]) -> list[float] | None:
    if np is not None:
        vecs = [(raw_vecs[aid], w) for aid, w in picked if aid in raw_vecs]
        if not vecs:
            return None
        mat = np.asarray([v for v, _ in vecs], dtype=np.float32)
        weights = np.asarray([w for _, w in vecs], dtype=np.float32)
        acc = weights @ mat
        norm = float(np.linalg.norm(acc)) or 1.0
        return (acc / norm).tolist()
    acc: list[float] | None = None
    for aid, w in picked:
        v = raw_vecs.get(aid)
        if v is None:
            continue
        acc = [w * x for x in v] if acc is None else [a + w * x for a, x in zip(acc, v)]
    return normalize(acc) if acc is not None else None


def story_vectors(conn: sqlite3.Connection, story_ids: list[int]) -> dict[int, list[float]]:
    if not story_ids:
        return {}
    members: dict[int, list[tuple[int, float]]] = {}
    for aid, sid, cls in conn.execute(
        "SELECT id, story_id, content_class FROM Article WHERE story_id IN (SELECT value FROM json_each(?)) "
        "AND duplicate_of IS NULL ORDER BY story_id, created_at DESC, id DESC", (json.dumps(story_ids),)
    ):
        w = _SUFFICIENCY.get(cls or "", 0.5)
        picked = members.setdefault(sid, [])
        if w > 0 and len(picked) < _PER_STORY:
            picked.append((aid, w))
    db_key = str(config.DB_PATH)
    out: dict[int, list[float]] = {}
    missing: dict[int, tuple[tuple[str, int, tuple[tuple[int, float], ...]], str, list[tuple[int, float]]]] = {}
    with _vec_lock:
        for sid, picked in members.items():
            ckey = (db_key, sid, tuple(picked))
            hit = _vec_cache.get(ckey)
            if hit is not None:
                _vec_cache.move_to_end(ckey)
                out[sid] = hit
            else:
                missing[sid] = (ckey, _member_sig(picked), picked)
    if missing:
        computed: dict[tuple[str, int, tuple[tuple[int, float], ...]], list[float]] = {}
        # Check persisted StoryVector table first (B-tree PK lookup, avoids vec0 full scan).
        still_missing: dict[int, tuple[tuple[str, int, tuple[tuple[int, float], ...]], str, list[tuple[int, float]]]] = {}
        stored: dict[int, tuple[str, bytes]] = {}
        try:
            for sid, sig, blob in conn.execute(
                "SELECT story_id, sig, embedding FROM StoryVector "
                "WHERE story_id IN (SELECT value FROM json_each(?))",
                (json.dumps(list(missing)),),
            ):
                stored[sid] = (sig, bytes(blob))
        except sqlite3.OperationalError:
            stored = {}
        for sid, entry in missing.items():
            ckey, sig, _ = entry
            hit_db = stored.get(sid)
            if hit_db is not None and hit_db[0] == sig:
                vec = db.unpack_floats(hit_db[1])
                out[sid] = vec
                computed[ckey] = vec
            else:
                still_missing[sid] = entry
        if still_missing:
            need_ids = list({aid for _, _, picked in still_missing.values() for aid, _ in picked})
            raw_vecs = _fetch_article_vectors(conn, need_ids)
            to_persist: list[tuple[int, str, bytes]] = []
            for sid, (ckey, _sig, picked) in still_missing.items():
                used = [(aid, w) for aid, w in picked if aid in raw_vecs]
                vec = _weighted_mean(used, raw_vecs) if used else None
                if vec is not None:
                    out[sid] = vec
                    computed[ckey] = vec
                    to_persist.append((sid, _member_sig(used), db.pack_floats(vec)))
            if to_persist:
                try:
                    conn.executemany(
                        "INSERT OR REPLACE INTO StoryVector (story_id, sig, embedding) VALUES (?, ?, ?)",
                        to_persist,
                    )
                except sqlite3.OperationalError:
                    pass
        if computed:
            with _vec_lock:
                for ckey, vec in computed.items():
                    _vec_cache[ckey] = vec
                    _vec_cache.move_to_end(ckey)
                while len(_vec_cache) > _VEC_CACHE_MAX:
                    _vec_cache.popitem(last=False)
    return out


def single_outlets(conn: sqlite3.Connection, story_ids: list[int]) -> dict[int, str]:
    """``{story_id: outlet_key}`` for stories covered by exactly one distinct outlet."""
    from .scoring import outlet_key

    outlet_of = {fid: outlet_key(site, xml) or f"feed:{fid}"
                 for fid, site, xml in conn.execute("SELECT id, site_url, xml_url FROM Feed")}
    seen: dict[int, set[str]] = {}
    for sid, fid in conn.execute(
        "SELECT DISTINCT story_id, feed_id FROM Article "
        "WHERE story_id IN (SELECT value FROM json_each(?))",
        (json.dumps(story_ids),),
    ):
        seen.setdefault(sid, set()).add(outlet_of.get(fid) or f"feed:{fid}")
    return {sid: next(iter(outs)) for sid, outs in seen.items() if len(outs) == 1}


def link_similarity(conn: sqlite3.Connection, story_ids: list[int]) -> dict[tuple[int, int], float]:
    """``{(a, b): similarity}`` (a < b) from verifier links between the given stories."""
    ids = json.dumps(story_ids)
    out = {}
    for a, b, relation in conn.execute(
        "SELECT a, b, relation FROM StoryLink WHERE a IN (SELECT value FROM json_each(?)) "
        "AND b IN (SELECT value FROM json_each(?))", (ids, ids)
    ):
        sim = config.DIVERSITY_LINK_SIM.get(relation, 0.0)
        if sim > out.get((a, b), 0.0):
            out[(a, b)] = sim
    return out


def rerank(conn: sqlite3.Connection, items: list[dict[str, Any]], *,
           vectors: dict[int, list[float]] | None = None) -> list[dict[str, Any]]:
    """MMR over ``items[:DIVERSITY_POOL]`` (sorted by ``display``); a story pushed down for
    resembling one above gets ``relevance.similar_to = {id, headline, sim}``."""
    lam = config.DIVERSITY_LAMBDA
    outlet_decay = config.DIVERSITY_OUTLET_DECAY
    use_outlet_decay = 0.0 < outlet_decay < 1.0
    pool, rest = items[:config.DIVERSITY_POOL], items[config.DIVERSITY_POOL:]
    if len(pool) < 3 or (lam >= 1 and not use_outlet_decay):
        return items
    ids = [i["story"]["id"] for i in pool]
    if lam < 1:
        if vectors is not None:
            missing = [sid for sid in ids if sid not in vectors]
            vecs = {**vectors, **(story_vectors(conn, missing) if missing else {})}
        else:
            vecs = story_vectors(conn, ids)
    else:
        vecs = {}
    links = link_similarity(conn, ids) if lam < 1 else {}
    singles = single_outlets(conn, ids) if use_outlet_decay else {}
    floor = config.DIVERSITY_SIM_FLOOR

    cos_idx: dict[int, int] = {}
    cos_mat = None
    if lam < 1 and floor < 1 and np is not None and len(vecs) >= 8:
        vec_ids = [sid for sid in ids if sid in vecs]
        if len(vec_ids) >= 8:
            cos_idx = {sid: idx for idx, sid in enumerate(vec_ids)}
            mat = np.asarray([vecs[sid] for sid in vec_ids], dtype=np.float32)
            cos_mat = mat @ mat.T

    def similarity(a: int, b: int) -> float:
        sim = links.get((min(a, b), max(a, b)), 0.0)
        if cos_mat is not None:
            ia, ib = cos_idx.get(a), cos_idx.get(b)
            if ia is not None and ib is not None:
                sim = max(sim, (float(cos_mat[ia, ib]) - floor) / (1 - floor))
            return sim
        va, vb = vecs.get(a), vecs.get(b)
        if va is not None and vb is not None and floor < 1:
            sim = max(sim, (dot(va, vb) - floor) / (1 - floor))
        return sim

    closest: dict[int, tuple[float, dict[str, Any] | None]] = {sid: (0.0, None) for sid in ids}
    outlet_counts: dict[str, int] = {}
    rank = {sid: n for n, sid in enumerate(ids)}
    remaining, placed = list(pool), []
    while remaining:
        # Proportional diversity penalty keeps lambda balanced down the entire pool (even as
        # freshness decays), and recent-window positional decay avoids permanently banishing topics.
        def mmr_key(i: dict[str, Any]) -> float:
            sid = i["story"]["id"]
            outlet = singles.get(sid)
            eff = i["display"] * (outlet_decay ** outlet_counts.get(outlet, 0)) if outlet else i["display"]
            sim = closest[sid][0]
            return eff * (1.0 - (1.0 - lam) * sim)

        best = max(remaining, key=mmr_key)
        remaining.remove(best)
        bsid = best["story"]["id"]
        sim, above = closest[bsid]
        if above is not None and sim >= 0.05 and len(placed) > rank[bsid]:
            best["relevance"]["similar_to"] = {"id": above["story"]["id"], "headline": above["story"]["headline"],
                                               "sim": round(sim, 2)}
        placed.append(best)
        if bsid in singles:
            o = singles[bsid]
            outlet_counts[o] = outlet_counts.get(o, 0) + 1
        if lam < 1:
            for other in remaining:
                oid = other["story"]["id"]
                s = similarity(bsid, oid)
                if s > closest[oid][0]:
                    closest[oid] = (s, best)
    return placed + rest
