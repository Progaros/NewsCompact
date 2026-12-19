"""Pipeline monitoring: /analytics#articles table, health, live events (SSE), manual refresh."""
from __future__ import annotations

import asyncio

from fastapi import APIRouter, Query, Request
from fastapi.responses import JSONResponse, StreamingResponse

from .. import bus, db, health, pipeline, worker
from ..web import NO_CACHE, current_user

router = APIRouter()

_SSE_MAX_CLIENTS = 50  # each stream holds a connection


@router.get("/api/articles")
def list_articles(limit: int = Query(100, ge=1, le=5000), offset: int = Query(0, ge=0, le=500000),
                  order: str = "newest",
                  status: str = Query("", pattern="^(|assigned|pending|skipped|dead|duplicate)$"),
                  q: str = Query("", max_length=100)):
    result = pipeline.article_list(limit=limit, offset=offset, order=order, status=status, query=q.strip())
    return {"count": result["count"], "order": order, "offset": offset, "worker": worker.status,
            "articles": result["articles"]}


@router.get("/api/health")
def health_status(request: Request):
    """Liveness for everyone; pipeline counts and worker state only for signed-in users."""
    if current_user(request) is None:
        return {"ok": True}
    with db.get_conn() as conn:
        totals = pipeline.counts(conn)
    drift = health.report_cached()
    return {"ok": True, "articles": totals["articles"], "stories": totals["stories"], "pending": totals["pending"],
            "dead_letter": totals["dead_letter"], "drift_status": drift["status"],
            "alerts_count": len(drift["alerts"]), "worker": worker.status}


@router.get("/api/health/drift")
def health_drift(request: Request, days: int = Query(7, ge=1, le=90)):
    """Feed-health degradation and clustering-drift indicators (signed-in users)."""
    data = health.report_cached(days=days)
    user = current_user(request)
    if not (user and user.get("is_admin")):
        data = {
            **data,
            "feeds": [{**f, "last_error": None} for f in data.get("feeds", [])],
        }
    return data


@router.post("/api/refresh")
def refresh():
    return worker.refresh()


@router.get("/api/events")
async def events(request: Request):
    if bus.subscriber_count() >= _SSE_MAX_CLIENTS:
        return JSONResponse(status_code=503, content={"detail": "too many live connections"})

    async def stream():
        q = bus.subscribe()
        try:
            yield bus.sse({"type": "hello"})
            while not await request.is_disconnected():
                try:
                    record = await asyncio.wait_for(q.get(), timeout=15)
                except TimeoutError:
                    yield ": keepalive\n\n"
                    continue
                if record is None:  # server shutting down
                    break
                yield bus.sse(record)
        finally:
            bus.unsubscribe(q)

    # X-Accel-Buffering: nginx would otherwise buffer the stream.
    return StreamingResponse(stream(), media_type="text/event-stream",
                             headers={**NO_CACHE, "X-Accel-Buffering": "no"})
