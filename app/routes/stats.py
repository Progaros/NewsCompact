"""Model usage statistics (/stats, /api/stats)."""
from __future__ import annotations

from fastapi import APIRouter, HTTPException, Query, Request

from .. import stats
from ..web import current_user

router = APIRouter()

_PUBLIC_DAYS = (7, 30, 90)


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
