"""Per-user Follow-a-Story / AI Alert watch endpoints."""
from __future__ import annotations

from typing import Literal

from fastapi import APIRouter, HTTPException, Query, Request
from pydantic import BaseModel, Field

from .. import config, db, translate, watches
from ..web import current_user, require_uid

router = APIRouter(prefix="/api/watches")


class WatchCreate(BaseModel):
    kind: Literal["story", "entity", "condition"]
    story_id: int | None = None
    entity: str | None = Field(default=None, max_length=120)
    condition: str = Field(default="", max_length=500)
    min_sig: int = Field(default=2, ge=1, le=3)
    notify: bool = False


class WatchPatch(BaseModel):
    enabled: bool | None = None
    condition: str | None = Field(default=None, max_length=500)
    min_sig: int | None = Field(default=None, ge=1, le=3)
    notify: bool | None = None


@router.get("")
def get_watches(request: Request, limit: int = Query(30, ge=1, le=100), lang: str = Query("", max_length=8)):
    uid = require_uid(request)
    target_lang = translate.norm_lang(lang) if (lang and lang.lower() != "mix" and config.TRANSLATION_ENABLED) else ""
    with db.get_conn() as conn:
        w_list = watches.list_watches(conn, uid)
        a_list = watches.list_alerts(conn, uid, limit=limit)
        if target_lang:
            sids = {int(w["story_id"]) for w in w_list if w.get("story_id") is not None}
            sids |= {int(a["story_id"]) for a in a_list if a.get("story_id") is not None}
            if sids:
                trans = translate.translations_for_stories(conn, list(sids), target_lang)
                for w in w_list:
                    sid = w.get("story_id")
                    if sid is not None and int(sid) in trans:
                        w["story_headline"] = trans[int(sid)]["headline"]
                for a in a_list:
                    sid = a.get("story_id")
                    if sid is not None and int(sid) in trans:
                        a["headline"] = trans[int(sid)]["headline"]
        return {
            "watches": w_list,
            "alerts": a_list,
            "unread_count": watches.unread_alert_count(conn, uid),
        }


@router.post("", status_code=201)
def post_watch(request: Request, body: WatchCreate):
    uid = require_uid(request)
    user = current_user(request)
    if body.notify and not (user and user.get("is_admin")):
        raise HTTPException(status_code=403, detail="ntfy notifications are admins only")
    with db.get_conn() as conn:
        try:
            item = watches.create_watch(
                conn,
                uid,
                kind=body.kind,
                story_id=body.story_id,
                entity=body.entity,
                condition=body.condition,
                min_sig=body.min_sig,
                notify=body.notify,
            )
        except LookupError as e:
            raise HTTPException(status_code=404, detail=str(e)) from e
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e)) from e
    return item


@router.patch("/{watch_id}")
def patch_watch(request: Request, watch_id: int, body: WatchPatch):
    uid = require_uid(request)
    user = current_user(request)
    if body.notify and not (user and user.get("is_admin")):
        raise HTTPException(status_code=403, detail="ntfy notifications are admins only")
    with db.get_conn() as conn:
        try:
            item = watches.update_watch(
                conn, uid, watch_id,
                enabled=body.enabled, condition=body.condition, min_sig=body.min_sig, notify=body.notify,
            )
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e)) from e
    if item is None:
        raise HTTPException(status_code=404, detail="watch not found")
    return item


@router.delete("/{watch_id}")
def delete_watch(request: Request, watch_id: int):
    uid = require_uid(request)
    with db.get_conn() as conn:
        if not watches.delete_watch(conn, uid, watch_id):
            raise HTTPException(status_code=404, detail="watch not found")
    return {"ok": True}


@router.post("/alerts/seen")
def post_alerts_seen(request: Request):
    uid = require_uid(request)
    with db.get_conn() as conn:
        n = watches.mark_alerts_seen(conn, uid)
    return {"marked": n}


@router.post("/alerts/{alert_id}/seen")
def post_single_alert_seen(alert_id: int, request: Request):
    uid = request.state.user["id"]
    with db.get_conn() as conn:
        ok = watches.mark_alert_seen(conn, uid, alert_id)
    if not ok:
        raise HTTPException(status_code=404, detail="alert not found")
    return {"ok": True}
