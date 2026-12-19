"""Stories (ranked list, detail, read marks) and the heads-up brief."""
from __future__ import annotations

import threading
import time
from typing import Literal

from fastapi import APIRouter, HTTPException, Query, Request

from .. import clustering, config, db, diversity, heads_up, pipeline, scoring, stories, translate
from ..ratelimit import SlidingWindowLimiter
from ..web import client_ip, current_user, private, require_uid

router = APIRouter()

_ANON_MAX_STORIES = 200  # signed-out visitors: bounded work per request
_MAX_KEEP_IDS = 200
_ANON_STORIES_SEM = threading.Semaphore(4)
_ANON_STORIES_TIMEOUT = 2.0
_ANON_SEARCH_WINDOW = 60.0
_ANON_SEARCH_MAX = 20
_ANON_SEARCH_MAX_IPS = 2000
_anon_search_limiter = SlidingWindowLimiter(
    window_s=_ANON_SEARCH_WINDOW, max_hits=_ANON_SEARCH_MAX, max_keys=_ANON_SEARCH_MAX_IPS
)
_anon_searches = _anon_search_limiter._buckets  # alias for test cleanup
_HEADS_UP_COOLDOWN_S = 60.0
_heads_up_lock = threading.Lock()
_heads_up_last: dict[int, float] = {}
# Seconds since the click, for clicks queued offline and sent later (0 = now).
_Age = Query(0.0, ge=0, le=config.OFFLINE_MARK_MAX_HOURS * 3600)


def _check_anon_search_rate(ip: str) -> None:
    if not _anon_search_limiter.allow(ip, window_s=_ANON_SEARCH_WINDOW, max_hits=_ANON_SEARCH_MAX):
        raise HTTPException(429, "too many search requests — try again shortly",
                            headers={"Retry-After": "10"})


@router.get("/api/stories")
def list_stories(request: Request, limit: int = Query(50, ge=1, le=1000), archived: bool = False,
                 q: str = Query("", max_length=100), tag: str = Query("", max_length=80),
                 hide_read: bool = False, keep: str = Query("", max_length=4000),
                 view: Literal["personal", "default"] = "personal",
                 lang: str = Query("", max_length=8)):
    """``hide_read`` drops stories marked read (not those updated since) and applies the read-state
    score factor; without it ("Show read") read stories rank at their own score. ``keep`` = ids read
    during this page visit: exempt from both.

    ``view=personal`` (signed-in only) ranks with the user's interests and settings.
    ``q`` searches words for everyone, and meaning too when signed in (costs an Ollama call).
    """
    user = current_user(request)
    uid = user["id"] if user else None
    if uid is None:
        limit = min(limit, _ANON_MAX_STORIES)
    personal = uid is not None and view == "personal"
    eff_hide_read = hide_read and personal
    if personal and keep:
        keep_ids = frozenset(int(x) for x in keep.split(",")[:_MAX_KEEP_IDS] if x.strip().isdigit())
    else:
        keep_ids = frozenset()
    query = q.strip()
    tag_clean = tag.strip().casefold()
    cache_key = (uid, personal, archived, query.casefold() if uid is None else query,
                 tag_clean, eff_hide_read, keep_ids)
    # Cache non-query rankings for everyone, plus anonymous keyword queries (no LLM call) in the
    # isolated anonymous cache so repeated queries do not recompute.
    use_cache = (not query) or (uid is None)
    cached = scoring.rank_cache_get(cache_key) if use_cache else None
    if cached is None and uid is None:
        if query:
            _check_anon_search_rate(client_ip(request))
        if not _ANON_STORIES_SEM.acquire(timeout=_ANON_STORIES_TIMEOUT):
            raise HTTPException(503, "server busy — try again shortly", headers={"Retry-After": "1"})
        try:
            cached = scoring.rank_cache_get(cache_key) if use_cache else None
            with db.get_conn() as conn:
                if cached is not None:
                    ranked, hidden = cached
                else:
                    ranked, hidden = _compute_stories(conn, scoring.DEFAULT_PROFILE, archived=archived,
                                                      query=query, tag_clean=tag_clean, personal=False,
                                                      uid=None, keep_ids=keep_ids, hide_read=False)
                    if use_cache:
                        scoring.rank_cache_set(cache_key, (ranked, hidden))
                return _stories_response(conn, scoring.DEFAULT_PROFILE, ranked, hidden, limit, personal, uid, lang=lang)
        finally:
            _ANON_STORIES_SEM.release()
    with db.get_conn() as conn:
        profile = scoring.get_user_profile(conn, uid) if personal else scoring.DEFAULT_PROFILE
        if cached is not None:
            ranked, hidden = cached
        else:
            ranked, hidden = _compute_stories(conn, profile, archived=archived, query=query,
                                              tag_clean=tag_clean, personal=personal, uid=uid,
                                              keep_ids=keep_ids, hide_read=eff_hide_read)
            if use_cache:
                scoring.rank_cache_set(cache_key, (ranked, hidden))
        return _stories_response(conn, profile, ranked, hidden, limit, personal, uid, lang=lang)


def _compute_stories(conn, profile, *, archived: bool, query: str, tag_clean: str, personal: bool,
                     uid: int | None, keep_ids: frozenset[int], hide_read: bool):
    story_vecs: dict[int, list[float]] = {}
    ranked = scoring.ranked_stories(conn, profile, archived=archived, query=query, tag=tag_clean,
                                    personal=personal, user_id=uid, keep=keep_ids, diverse=False,
                                    semantic=uid is not None, reader=hide_read,
                                    vectors_out=story_vecs)
    hidden = 0
    if hide_read and personal and not archived:
        visible = [i for i in ranked if i["read"] != "read" or i["story"]["id"] in keep_ids]
        hidden, ranked = len(ranked) - len(visible), visible
    if not archived and not query:
        ranked = diversity.rerank(conn, ranked, vectors=story_vecs or None)
    return ranked, hidden


def _apply_translation(payload: dict, tr: dict[str, str] | None, target_lang: str,
                       trans_map: dict[int, dict[str, str]] | None = None) -> dict:
    if tr:
        payload["headline"] = tr["headline"]
        payload["summary"] = tr["summary"]
        payload["translated_lang"] = target_lang
    if trans_map and payload.get("related"):
        payload["related"] = [
            {**r, "headline": trans_map[r["id"]]["headline"]} if r["id"] in trans_map else r
            for r in payload["related"]
        ]
    return payload


def _stories_response(conn, profile, ranked, hidden: int, limit: int, personal: bool, uid: int | None,
                      *, lang: str = ""):
    page = ranked[:limit]
    exclude = scoring.excluded_feeds(profile)
    ids = [i["story"]["id"] for i in page]
    arts = stories.articles_by_story(conn, ids, exclude)
    related = clustering.related_stories(conn, ids, exclude=exclude)
    target_lang = translate.norm_lang(lang) if (lang and lang.lower() != "mix" and config.TRANSLATION_ENABLED) else ""
    if target_lang:
        rel_ids = {r["id"] for rels in related.values() for r in rels}
        trans = translate.translations_for_stories(conn, list(set(ids) | rel_ids), target_lang)
    else:
        trans = {}
    totals = pipeline.list_counts(conn)
    return {
        "count": len(ranked),
        "hidden_read": hidden,
        "pending": totals["pending"],
        "last_article": totals["last_article"],
        "latest": totals["latest_news"],
        "active_days": config.STORY_ACTIVE_DAYS,
        "view": "personal" if personal else "default",
        "lang": target_lang or "mix",
        "stories": [
            _apply_translation(
                private(stories.story_payload(i, arts[i["story"]["id"]], related[i["story"]["id"]]),
                        uid is not None),
                trans.get(i["story"]["id"]),
                target_lang,
                trans,
            )
            for i in page
        ],
    }


@router.get("/api/stories/pulse")
def stories_pulse(since: str = Query("", max_length=32)):
    """Cheap poll target: how many stories got news after ``since`` (a news_at value) and the queue size."""
    with db.get_conn() as conn:
        new, latest = conn.execute("SELECT count(*), MAX(news_at) FROM Story WHERE headline IS NOT NULL "
                                   "AND news_at > ?", (since,)).fetchone() if since else (0, None)
        pending = pipeline.pending_count(conn)
    return {"new": new, "latest": latest, "pending": pending}


@router.get("/api/stories/{story_id}")
def get_story(story_id: int, request: Request, view: Literal["personal", "default"] = "personal",
              include_rank: bool = False, lang: str = Query("", max_length=8)):
    user = current_user(request)
    uid = user["id"] if user else None
    with db.get_conn() as conn:
        resolved = stories.resolve_id(conn, story_id)
        payload = stories.load_story(conn, resolved, uid, personal=view == "personal")
        if payload is None:
            raise HTTPException(404, "story not found")
        if include_rank and uid is not None:
            payload["rank"] = stories.story_ranks(conn, resolved, uid)
        target_lang = translate.norm_lang(lang) if (lang and lang.lower() != "mix" and config.TRANSLATION_ENABLED) else ""
        if target_lang:
            rel_ids = [r["id"] for r in (payload.get("related") or [])]
            trans = translate.translations_for_stories(conn, [resolved, *rel_ids], target_lang)
            _apply_translation(payload, trans.get(resolved), target_lang, trans)
    return private(payload, uid is not None)


@router.get("/api/stories/{story_id}/rank")
def get_story_rank(story_id: int, request: Request):
    uid = require_uid(request)
    with db.get_conn() as conn:
        resolved = stories.resolve_id(conn, story_id)
        if not stories.exists(conn, resolved):
            raise HTTPException(404, "story not found")
        return {"rank": stories.story_ranks(conn, resolved, uid)}


@router.post("/api/stories/{story_id}/read")
def mark_read(story_id: int, request: Request, age: float = _Age):
    uid = require_uid(request)
    with db.get_conn() as conn:
        if not stories.mark_read(conn, uid, story_id, age):
            raise HTTPException(404, "story not found")
    scoring.invalidate_ranking_cache(uid)
    return {"ok": True, "read": "read"}


@router.delete("/api/stories/{story_id}/read")
def mark_unread(story_id: int, request: Request, age: float = _Age):
    uid = require_uid(request)
    with db.get_conn() as conn:
        stories.mark_unread(conn, uid, story_id, age)
    scoring.invalidate_ranking_cache(uid)
    return {"ok": True, "read": None}


@router.get("/api/heads-up")
def get_heads_up(request: Request, view: Literal["personal", "default"] = "default"):
    """Never waits for the LLM: returns the saved brief (regenerated by schedule or Regenerate button)."""
    user = current_user(request)
    key = heads_up.user_key(user["id"]) if view == "personal" and user else heads_up.DEFAULT
    st = heads_up.status(key)
    empty = "Generating the brief…" if st["generating"] else "No brief yet — click Regenerate or enable the Heads-up schedule in Settings."
    return {**st, "text": st["text"] or empty, "has_brief": bool(st["text"]),
            "view": "default" if key == heads_up.DEFAULT else "personal"}


@router.post("/api/heads-up/refresh")
def refresh_heads_up(
    request: Request,
    view: Literal["personal", "default", "both"] = "personal",
    max_stories: int = Query(5, ge=3, le=30),
):
    """Explicitly trigger background regeneration of the brief (signed-in users)."""
    uid = require_uid(request)
    user = current_user(request)
    is_admin = bool(user and user.get("is_admin"))
    if view in ("default", "both") and not is_admin:
        raise HTTPException(403, "only admins can regenerate the public 'For everyone' brief")
    if not is_admin:
        now = time.monotonic()
        with _heads_up_lock:
            last = _heads_up_last.get(uid, 0.0)
            wait = _HEADS_UP_COOLDOWN_S - (now - last)
            if last and wait > 0:
                raise HTTPException(429, "brief was refreshed recently — try again shortly",
                                    headers={"Retry-After": str(int(wait) + 1)})
            _heads_up_last[uid] = now
    if view == "both":
        st_personal = heads_up.request_refresh(heads_up.user_key(uid), max_stories=max_stories)
        st_default = heads_up.request_refresh(heads_up.DEFAULT, max_stories=max_stories)
        return {**st_personal, "text": st_personal["text"] or "Generating the brief…",
                "has_brief": bool(st_personal["text"]), "view": "both",
                "default_generating": st_default["generating"]}
    key = heads_up.user_key(uid) if view == "personal" else heads_up.DEFAULT
    st = heads_up.request_refresh(key, max_stories=max_stories)
    return {**st, "text": st["text"] or "Generating the brief…", "has_brief": bool(st["text"]),
            "view": "default" if key == heads_up.DEFAULT else "personal"}
