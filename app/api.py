"""FastAPI app: authorization + security middleware, routers (app/routes/), static frontend."""
from __future__ import annotations

import asyncio
import logging
import re
import time
from contextlib import asynccontextmanager
from urllib.parse import urlsplit

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles

from . import auth, bus, chat_jobs, config, db, heads_up, ingest, llm, podcast, reports, searchngx, tts, worker
from .routes import ROUTERS
from .routes.pages import FRONTEND
from .web import is_https

_ADMIN_PREFIXES = ("/feeds", "/api/feeds", "/api/refresh", "/api/reports", "/api/admin", "/admin", "/api/outlets/sample")
_SIGNED_IN_PAGES = ("/feeds", "/admin", "/list", "/chats", "/settings")  # browsers are sent to / instead of a JSON 401
_REDACT_PATH_TOKEN = re.compile(r"(/api/podcasts/feed/|/api/share/|/p/)[^/.?\s\"']+")
_CTRL_CHARS = re.compile(r"[\x00-\x1f\x7f]+")
_perf_log = logging.getLogger("news.http")
_SLOW_INFO_MS = 500.0
_SLOW_WARN_MS = 2000.0


def _safe_log_path(path: str) -> str:
    return _CTRL_CHARS.sub("", _REDACT_PATH_TOKEN.sub(r"\1<token>", path))


def _admin_only(path: str) -> bool:
    """Shared-instance management: feeds, refresh, ntfy reports, user administration."""
    return any(path == p or path.startswith(p + "/") for p in _ADMIN_PREFIXES)


def _is_public(request: Request) -> bool:
    """Read-only paths reachable without a session (chat history is not public)."""
    path = request.url.path
    if path in ("/", "/podcasts", "/favicon.ico", "/api/auth/login", "/api/auth/session") or path.startswith("/static/"):
        return True
    if request.method == "POST" and path == "/api/visitor-events":
        return True
    if request.method != "GET":
        return False
    if path in ("/analytics", "/outlets", "/stats",
                "/api/stories", "/api/heads-up", "/api/health", "/api/podcasts/public",
                "/api/outlets", "/api/stats", "/api/analytics/overview"):
        return True
    if path.startswith("/api/outlets/") and path != "/api/outlets/sample":
        return True
    if path.startswith(("/s/", "/p/", "/api/share/", "/api/podcasts/feed/", "/api/podcasts/public/")):
        return True
    return path.startswith("/api/stories/") and "/chat" not in path and not path.endswith("/rank")


_ANALYTICS_ORIGIN = ("{0.scheme}://{0.netloc}".format(urlsplit(config.ANALYTICS_SCRIPT_URL))
                     if config.ANALYTICS_SCRIPT_URL else "")
_EXTRA_SRC = f" {_ANALYTICS_ORIGIN}" if _ANALYTICS_ORIGIN else ""
_SECURITY_HEADERS = {
    "Content-Security-Policy": (
        f"default-src 'self'; script-src 'self'{_EXTRA_SRC}; style-src 'self'; img-src 'self' data: https:; "
        f"media-src 'self' blob:; connect-src 'self'{_EXTRA_SRC}; object-src 'none'; base-uri 'none'; "
        "form-action 'self'; frame-ancestors 'none'"
    ),
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
}


_LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1"}


def _allowed_host(request: Request) -> bool:
    """When PUBLIC_BASE names a public host, reject requests with an unrecognized Host header."""
    pub = urlsplit(config.PUBLIC_BASE)
    if not pub.hostname or pub.hostname.lower() in _LOOPBACK_HOSTS:
        return True
    host = (request.headers.get("host") or "").strip().lower()
    if not host:
        return False
    allowed = {
        pub.netloc.lower(),
        pub.hostname.lower(),
        f"127.0.0.1:{config.PORT}",
        f"localhost:{config.PORT}",
        "127.0.0.1",
        "localhost",
    }
    return host in allowed


def _same_origin(request: Request) -> bool:
    """Browsers send Origin on cross-site writes; non-browser clients usually send none."""
    origin = request.headers.get("origin") or request.headers.get("referer")
    if not origin:
        return True
    if origin == "null":  # sandboxed iframes, data: URLs, privacy-redirected requests
        return False
    parsed = urlsplit(origin)
    if not parsed.scheme or not parsed.netloc:
        return False
    req_scheme = "https" if is_https(request) else "http"
    if parsed.scheme.lower() != req_scheme:
        return False
    allowed: set[tuple[str, str]] = set()
    pub = urlsplit(config.PUBLIC_BASE)
    if pub.scheme and pub.netloc:
        allowed.add((pub.scheme.lower(), pub.netloc.lower()))
    host = (request.headers.get("host") or "").strip().lower()
    if host and _allowed_host(request):
        allowed.add((req_scheme, host))
    return (parsed.scheme.lower(), parsed.netloc.lower()) in allowed


@asynccontextmanager
async def lifespan(_app: FastAPI):
    db.init_db()
    podcast.cleanup_stale()
    if not auth.login_configured():
        raise RuntimeError("no login configured: set NEWS_AUTH_PASSWORD (or give an admin a password)")
    worker.start()
    reports.start_scheduler()
    heads_up.start_scheduler()
    try:
        yield
    finally:
        bus.close_all()
        chat_jobs.stop_all()
        heads_up.stop_scheduler()
        reports.stop_scheduler()
        tts.shutdown()
        await asyncio.to_thread(worker.stop)
        llm.close_clients()
        ingest.close_clients()
        searchngx.close_client()
        reports.close_client()


def create_app() -> FastAPI:
    app = FastAPI(title="AI News Aggregator", lifespan=lifespan, docs_url=None, redoc_url=None,
                  openapi_url=None)

    @app.middleware("http")
    async def auth_middleware(request: Request, call_next):
        path = request.url.path
        token = request.cookies.get(config.AUTH_COOKIE)
        static = path.startswith("/static/") or path == "/favicon.ico"
        user = request.state.user = (None if static or not token
                                     else await asyncio.to_thread(auth.current_user, token))
        if not _is_public(request):
            if user is None:
                if request.url.path in _SIGNED_IN_PAGES:
                    return RedirectResponse("/", status_code=303)
                return JSONResponse(status_code=401, content={"detail": "unauthenticated"})
            if _admin_only(request.url.path) and not user["is_admin"]:
                if request.url.path in _SIGNED_IN_PAGES:
                    return RedirectResponse("/", status_code=303)
                return JSONResponse(status_code=403, content={"detail": "admins only"})
        return await call_next(request)

    @app.middleware("http")
    async def security_middleware(request: Request, call_next):
        if not _allowed_host(request):
            resp = JSONResponse(status_code=400, content={"detail": "invalid host header"})
        # Cross-site writes (CSRF); same-site covers sibling subdomains, which share the Lax cookie.
        elif request.method not in ("GET", "HEAD", "OPTIONS") and (
                not _same_origin(request)
                or request.headers.get("sec-fetch-site") in ("cross-site", "same-site")):
            resp = JSONResponse(status_code=403, content={"detail": "cross-origin request rejected"})
        # SameSite=Lax still sends the cookie on cross-site top-level GETs (e.g. /api/feeds/preview).
        elif (request.url.path.startswith("/api/") and not _is_public(request)
                and request.headers.get("sec-fetch-site") == "cross-site"):
            resp = JSONResponse(status_code=403, content={"detail": "cross-site request rejected"})
        else:
            resp = await call_next(request)
        resp.headers.update(_SECURITY_HEADERS)
        if is_https(request):
            resp.headers["Strict-Transport-Security"] = "max-age=31536000"
        if request.url.path.startswith("/static/"):
            resp.headers["Cache-Control"] = "no-cache"
        return resp

    @app.middleware("http")
    async def timing_middleware(request: Request, call_next):
        path = request.url.path
        if path == "/api/events" or path.startswith("/static/"):
            return await call_next(request)
        t0 = time.perf_counter()
        resp = await call_next(request)
        ms = (time.perf_counter() - t0) * 1000.0
        if ms >= _SLOW_WARN_MS:
            _perf_log.warning("slow request %s %s status=%d ms=%.0f",
                              request.method, _safe_log_path(path), resp.status_code, ms)
        elif ms >= _SLOW_INFO_MS:
            _perf_log.info("slow request %s %s status=%d ms=%.0f",
                           request.method, _safe_log_path(path), resp.status_code, ms)
        return resp

    for router in ROUTERS:
        app.include_router(router)
    app.mount("/static", StaticFiles(directory=FRONTEND), name="static")
    return app


app = create_app()
