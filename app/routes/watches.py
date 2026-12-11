"""Per-user Follow-a-Story / AI Alert watch endpoints."""
from __future__ import annotations

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field

from .. import db, watches

router = APIRouter(prefix="/api/watches")


class WatchCreate(BaseModel):
    kind: str
    story_id: int | None = None
    entity: str | None = None
    condition: str = ""
    min_sig: int = Field(default=2, ge=1, le=3)


class WatchPatch(BaseModel):
    enabled: bool | None = None
    condition: str | None = None
    min_sig: int | None = Field(default=None, ge=1, le=3)


@router.get("")
def get_watches(request: Request, limit: int = 30):
    uid = request.state.user["id"]
    with db.get_conn() as conn:
        return {
            "watches": watches.list_watches(conn, uid),
            "alerts": watches.list_alerts(conn, uid, limit=limit),
        }


@router.post("", status_code=201)
def post_watch(request: Request, body: WatchCreate):
    uid = request.state.user["id"]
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
            )
        except LookupError as e:
            raise HTTPException(status_code=404, detail=str(e))
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e))
    return item


@router.patch("/{watch_id}")
def patch_watch(request: Request, watch_id: int, body: WatchPatch):
    uid = request.state.user["id"]
    with db.get_conn() as conn:
        try:
            item = watches.update_watch(
                conn, uid, watch_id,
                enabled=body.enabled, condition=body.condition, min_sig=body.min_sig,
            )
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e))
    if item is None:
        raise HTTPException(status_code=404, detail="watch not found")
    return item


@router.delete("/{watch_id}")
def delete_watch(request: Request, watch_id: int):
    uid = request.state.user["id"]
    with db.get_conn() as conn:
        if not watches.delete_watch(conn, uid, watch_id):
            raise HTTPException(status_code=404, detail="watch not found")
    return {"ok": True}


@router.post("/alerts/seen")
def post_alerts_seen(request: Request):
    uid = request.state.user["id"]
    with db.get_conn() as conn:
        n = watches.mark_alerts_seen(conn, uid)
    return {"marked": n}
