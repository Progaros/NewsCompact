"""User administration (admins only, enforced by the middleware in app/api.py)."""
from __future__ import annotations

import logging
import re
from pathlib import Path
from typing import Any, Literal

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel, Field

from .. import config, db, geoip, jobs, scoring, sysconfig, tag_merge, tts, users, visitor_analytics
from ..web import client_ip, require_uid

router = APIRouter()
log = logging.getLogger("news.admin")

_USER_NAME = r"^[A-Za-z0-9][A-Za-z0-9._-]{1,39}$"


class UserCreate(BaseModel):
    name: str = Field(pattern=_USER_NAME)
    password: str = Field(min_length=8, max_length=1024)
    is_admin: bool = False


class UserUpdate(BaseModel):
    is_admin: bool | None = None
    password: str | None = Field(None, min_length=8, max_length=1024)


@router.get("/api/admin/users")
def list_users():
    return {"users": users.list_users()}


@router.post("/api/admin/users")
def create_user(body: UserCreate):
    try:
        return {"users": users.create(body.name, body.password, body.is_admin)}
    except ValueError as e:
        raise HTTPException(409, str(e)) from None


@router.patch("/api/admin/users/{user_id}")
def update_user(user_id: int, body: UserUpdate, request: Request):
    try:
        result = users.update(
            user_id,
            require_uid(request),
            is_admin=body.is_admin,
            password=body.password,
            keep_token=request.cookies.get(config.AUTH_COOKIE),
        )
    except ValueError as e:
        raise HTTPException(409, str(e)) from None
    if result is None:
        raise HTTPException(404, "user not found")
    return {"users": result}


@router.delete("/api/admin/users/{user_id}")
def delete_user(user_id: int, request: Request):
    try:
        result = users.delete(user_id, require_uid(request))
    except ValueError as e:
        raise HTTPException(409, str(e)) from None
    if result is None:
        raise HTTPException(404, "user not found")
    return {"users": result}


class AliasReview(BaseModel):
    alias: str = Field(min_length=1, max_length=120)
    canonical: str = Field(min_length=1, max_length=120)
    status: Literal["approved", "rejected"]


@router.get("/api/admin/tag-aliases")
def list_tag_aliases(status: Literal["pending", "approved", "rejected"] = "pending",
                     limit: int = Query(50, ge=1, le=200)):
    with db.get_conn() as conn:
        counts = dict(conn.execute("SELECT status, count(*) FROM TagAlias GROUP BY status"))
        rows = [
            dict(r) for r in conn.execute(
                "SELECT alias, canonical, status, similarity, relation, confidence, method, created_at "
                "FROM TagAlias WHERE status = ? ORDER BY COALESCE(confidence, 0) DESC, COALESCE(similarity, 0) DESC "
                "LIMIT ?", (status, limit),
            )
        ]
    return {
        "counts": {k: counts.get(k, 0) for k in ("pending", "approved", "rejected")},
        "aliases": rows,
    }


@router.post("/api/admin/tag-aliases/review")
def review_tag_alias(body: AliasReview):
    with db.get_conn() as conn:
        try:
            changed = tag_merge.review(conn, body.alias, body.status, body.canonical)
        except ValueError as e:
            raise HTTPException(400, str(e)) from None
    if not changed:
        raise HTTPException(404, "tag alias not found")
    return {"ok": True, "changed": changed}


class AliasBatchReview(BaseModel):
    items: list[AliasReview] = Field(min_length=1, max_length=200)


@router.post("/api/admin/tag-aliases/review-batch")
def review_tag_alias_batch(body: AliasBatchReview):
    changed = 0
    with db.get_conn() as conn:
        for item in body.items:
            try:
                changed += tag_merge.review(conn, item.alias, item.status, item.canonical)
            except ValueError:
                continue
    return {"ok": True, "changed": changed}


@router.get("/api/admin/visitors")
def get_visitor_analytics(
    request: Request,
    days: int = Query(30, ge=1, le=90),
    exclude_me: bool = False,
    exclude_ip: str = Query("", max_length=500),
):
    uid = require_uid(request)
    ip = client_ip(request)
    ips = [s.strip() for s in exclude_ip.split(",") if s.strip()][:20]
    return visitor_analytics.admin_summary(
        days=days,
        exclude_ips=ips,
        exclude_user_id=uid if exclude_me else None,
        exclude_current_ip=exclude_me,
        current_ip=ip,
    )


@router.delete("/api/admin/visitors")
def prune_visitor_analytics(older_than_days: int = Query(30, ge=1, le=365)):
    deleted = visitor_analytics.prune(days=older_than_days)
    return {"ok": True, "deleted": deleted}


# --- System settings (3-tier: Code < Env < DB) ------------------------------
class SystemSettingsUpdate(BaseModel):
    updates: dict[str, Any] = Field(min_length=1, max_length=60)


@router.get("/api/admin/system")
def get_system_settings():
    with db.get_conn() as conn:
        items = sysconfig.get_all(conn)
    return {"settings": items, "mmdb": geoip.mmdb_status()}


@router.put("/api/admin/system")
def put_system_settings(body: SystemSettingsUpdate):
    with db.get_conn() as conn:
        try:
            items = sysconfig.set_many(conn, body.updates)
        except ValueError as e:
            raise HTTPException(400, str(e)) from None
    scoring.invalidate_ranking_cache()
    return {"ok": True, "settings": items, "mmdb": geoip.mmdb_status()}


@router.delete("/api/admin/system/{key}")
def reset_system_setting(key: str):
    with db.get_conn() as conn:
        try:
            items = sysconfig.reset_key(conn, key)
        except ValueError as e:
            raise HTTPException(400, str(e)) from None
    scoring.invalidate_ranking_cache()
    return {"ok": True, "settings": items}


@router.delete("/api/admin/system")
def reset_all_system_settings():
    with db.get_conn() as conn:
        items = sysconfig.reset_all(conn)
    scoring.invalidate_ranking_cache()
    return {"ok": True, "settings": items}


# --- TTS voice discovery & preview ------------------------------------------
class TtsPreviewRequest(BaseModel):
    voice: str = Field(min_length=1, max_length=120)
    text: str = Field(min_length=1, max_length=500)
    lang: str = Field("de", max_length=8)


@router.get("/api/admin/tts/voices")
def get_tts_voices():
    info = tts.list_voices()
    return {
        **info,
        "selected": {
            "solo": config.TTS_VOICE_SOLO,
            "host1": config.TTS_VOICE_HOST1,
            "host2": config.TTS_VOICE_HOST2,
        },
        "tts_url_configured": bool(config.TTS_URL),
    }


@router.post("/api/admin/tts/preview")
def post_tts_preview(body: TtsPreviewRequest):
    try:
        audio, ctype = tts.preview_voice(body.voice, body.text, lang=body.lang)
    except ValueError as e:
        raise HTTPException(400, str(e)) from None
    except Exception:
        log.exception("TTS voice preview failed for voice=%s", body.voice)
        raise HTTPException(502, "TTS preview failed — check server logs") from None
    return Response(content=audio, media_type=ctype, headers={"Cache-Control": "no-store"})


# --- Persistent triggerable jobs --------------------------------------------
@router.get("/api/admin/jobs")
def get_admin_jobs():
    return {"jobs": jobs.list_jobs(), "mmdb": geoip.mmdb_status()}


@router.post("/api/admin/jobs/{job_name}/run")
def run_admin_job(job_name: str):
    try:
        res = jobs.trigger(job_name)
    except KeyError:
        raise HTTPException(404, "unknown job") from None
    return {**res, "jobs": jobs.list_jobs()}


# --- Live server logs (admin-only, secret-redacted tail) --------------------
_LOG_REDACT_RE = re.compile(
    r"((?:[?&](?:token|key|api_key|secret|password)=)|(?:(?:Bearer|Basic)\s+))[^&\s'\"<>]+",
    re.IGNORECASE,
)
_LOG_USERINFO_RE = re.compile(r"(https?://)[^/\s@]+@", re.IGNORECASE)
_LOG_PATH_TOKEN_RE = re.compile(r"(/(?:api/podcasts/feed|api/share|p)/)[^/\s.?&#'\"]+")
_LOG_TAIL_BYTES = 512 * 1024


def _redact_log_line(line: str) -> str:
    s = _LOG_REDACT_RE.sub(r"\1<redacted>", line)
    s = _LOG_USERINFO_RE.sub(r"\1<redacted>@", s)
    return _LOG_PATH_TOKEN_RE.sub(r"\1<redacted>", s)


def _read_log_tail(path: Path, max_bytes: int = _LOG_TAIL_BYTES) -> list[str]:
    size = path.stat().st_size
    with path.open("rb") as f:
        start = max(0, size - max_bytes)
        if start > 0:
            f.seek(start)
        raw = f.read().decode("utf-8", errors="replace")
    lines = raw.splitlines()
    if start > 0 and len(lines) > 1:
        lines = lines[1:]  # drop partial first line
    return lines


@router.get("/api/admin/logs")
def get_admin_logs(
    lines: int = Query(300, ge=10, le=2000),
    level: Literal["", "warning", "error"] = "",
    q: str = Query("", max_length=100),
):
    raw_path = (config.LOG_FILE or "").strip()
    if not raw_path:
        return JSONResponse(
            {"configured": False, "file": "", "total": 0, "lines": []},
            headers={"Cache-Control": "no-store"},
        )
    path = Path(raw_path)
    if not path.is_absolute():
        path = config.BASE_DIR / path
    if not path.is_file():
        return JSONResponse(
            {"configured": True, "file": path.name, "total": 0, "lines": []},
            headers={"Cache-Control": "no-store"},
        )
    all_lines = _read_log_tail(path)
    needle = q.strip().lower()
    filtered: list[str] = []
    for ln in all_lines:
        safe_ln = _redact_log_line(ln)
        if level == "error" and " ERROR " not in safe_ln and " CRITICAL " not in safe_ln and "Traceback" not in safe_ln:
            continue
        if level == "warning" and " WARNING " not in safe_ln and " ERROR " not in safe_ln and " CRITICAL " not in safe_ln:
            continue
        if needle and needle not in safe_ln.lower():
            continue
        filtered.append(safe_ln)
    tail = filtered[-lines:]
    return JSONResponse(
        {"configured": True, "file": path.name, "total": len(filtered), "lines": tail},
        headers={"Cache-Control": "no-store"},
    )
