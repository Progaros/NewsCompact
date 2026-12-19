"""Scheduled ntfy reports: preview and send now (admins)."""
from __future__ import annotations

from fastapi import APIRouter, Body, HTTPException, Request

from .. import config, reports
from ..web import require_uid
from ._schemas import PodcastOptionsOptional

router = APIRouter()


def _report_kind(kind: str) -> str:
    if kind not in reports.KINDS:
        raise HTTPException(404, "unknown report")
    return kind


@router.get("/api/reports/{kind}")
def preview_report(kind: str, request: Request):
    return {"text": reports.render(_report_kind(kind), fresh=False, user_id=require_uid(request))}


_REPORT_BODY = Body(default=None)


@router.post("/api/reports/{kind}/send")
def send_report(kind: str, request: Request, body: PodcastOptionsOptional | None = _REPORT_BODY):
    k = _report_kind(kind)
    if k != "podcast" and not config.HEADS_UP_NTFY_URL:
        raise HTTPException(409, "ntfy is not configured (NEWS_HEADS_UP_NTFY_URL)")
    opts = body or PodcastOptionsOptional()
    sent, text = reports.send(
        k,
        require_uid(request),
        duration_minutes=opts.duration_minutes,
        language=opts.language,
        style=opts.style,
        fmt=opts.format,
        daypart=opts.daypart,
        view=opts.view,
        max_stories=opts.max_stories,
        fact_check=opts.fact_check,
        notify=opts.notify,
        script_only=opts.script_only,
    )
    if not sent:
        raise HTTPException(502, text or "no report text")
    return {"ok": True, "text": text}
