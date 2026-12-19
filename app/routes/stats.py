"""Model usage, corpus analytics, and visitor event endpoints (/api/stats, /api/analytics, /api/events)."""
from __future__ import annotations

from typing import Any

from fastapi import APIRouter, HTTPException, Query, Request
from pydantic import BaseModel, Field

from .. import analytics, stats, visitor_analytics
from ..web import client_ip, current_user

router = APIRouter()

_PUBLIC_DAYS = (7, 30, 90)


class VisitorEventItem(BaseModel):
    type: str = Field(min_length=1, max_length=32)
    page: str = Field(default="/", max_length=160)
    target: str = Field(default="", max_length=120)
    meta: dict[str, Any] = Field(default_factory=dict)


class VisitorEventBatch(BaseModel):
    sid: str = Field(default="", max_length=64)
    events: list[VisitorEventItem] = Field(min_length=1, max_length=20)


@router.get("/api/stats")
def get_stats(request: Request, days: int = Query(30, ge=1, le=365)):
    signed_in = current_user(request) is not None
    if not signed_in and days not in _PUBLIC_DAYS:
        raise HTTPException(422, "days must be 7, 30, or 90")
    data = stats.summary(days=days)
    if not signed_in:
        return {
            "days": data["days"],
            "series": data["series"],
            "llm": data["llm"],
            "embedding": data["embedding"],
        }
    return data


@router.get("/api/analytics/overview")
def get_analytics_overview(request: Request, days: int = Query(30, ge=1, le=365), lang: str = Query("", max_length=8)):
    signed_in = current_user(request) is not None
    if not signed_in and days not in _PUBLIC_DAYS:
        raise HTTPException(422, "days must be 7, 30, or 90")
    return analytics.overview(days=days, lang=lang)


@router.post("/api/visitor-events")
def post_visitor_events(body: VisitorEventBatch, request: Request):
    user = current_user(request)
    stored = visitor_analytics.record_events(
        [e.model_dump() for e in body.events],
        sid=body.sid,
        ip=client_ip(request),
        ua=request.headers.get("user-agent") or "",
        user_id=user["id"] if user else None,
    )
    return {"ok": True, "stored": stored}
