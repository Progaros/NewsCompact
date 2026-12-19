"""Experimental media / outlet analysis endpoints (/outlets, /api/outlets/*)."""
from __future__ import annotations

from fastapi import APIRouter, HTTPException, Query, Request

from .. import media_analysis
from ..web import current_user, require_uid

router = APIRouter()

_ALLOWED_DAYS = (7, 30, 90)


def _check_days(days: int) -> int:
    if days not in _ALLOWED_DAYS:
        raise HTTPException(422, "days must be 7, 30, or 90")
    return days


@router.get("/api/outlets")
def list_outlets(days: int = Query(30)):
    return media_analysis.outlets_overview(days=_check_days(days))


@router.post("/api/outlets/sample")
def sample_outlets(request: Request, count: int = Query(5, ge=1, le=15)):
    # Admin-only (enforced by _ADMIN_PREFIXES in app/api.py).
    require_uid(request)
    return media_analysis.run(max_articles=count, respect_budget=False)


@router.get("/api/outlets/{outlet:path}")
def get_outlet(outlet: str, request: Request, days: int = Query(30), lang: str = Query("", max_length=8)):
    signed_in = current_user(request) is not None
    data = media_analysis.outlet_detail(outlet, days=_check_days(days), include_private=signed_in, lang=lang)
    if data is None:
        raise HTTPException(404, "outlet not found")
    return data
