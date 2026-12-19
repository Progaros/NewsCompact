"""Static pages (HTML shells; data comes from the JSON API)."""
from __future__ import annotations

import functools
import html
import re
from pathlib import Path

from fastapi import APIRouter, Request
from fastapi import Path as FastPath
from fastapi.responses import HTMLResponse, RedirectResponse

from .. import config, db, share, stories
from ..web import NO_CACHE, current_user
from .share import SHARE_TOKEN

FRONTEND = Path(__file__).resolve().parent.parent / "frontend"

router = APIRouter()

_I18N_TEXT_RE = re.compile(r'(data-i18n="([a-zA-Z0-9_.-]+)"[^>]*>)([^<]*)(</)')
_I18N_PH_RE = re.compile(r'(data-i18n-placeholder="([a-zA-Z0-9_.-]+)"[^>]*?\bplaceholder=")([^"]*)(")')
_BODY_CLASS_RE = re.compile(r'<body(\s+class="([^"]*)")?>')


@functools.lru_cache(maxsize=1)
def _de_dict() -> dict[str, str]:
    """Parse the German dictionary from common.js once (single source of truth for SSR i18n)."""
    try:
        js = (FRONTEND / "common.js").read_text(encoding="utf-8")
        m = re.search(r"\bde:\s*\{(.*?)\n\s*\},", js, re.S)
        if not m:
            return {}
        return dict(re.findall(r'"([a-zA-Z0-9_.-]+)"\s*:\s*"((?:[^"\\]|\\.)*)"', m.group(1)))
    except OSError:
        return {}


def _request_ui_lang(request: Request | None) -> str:
    if request is not None:
        raw = (request.headers.get("accept-language") or "").strip().lower()
        if raw:
            first = raw.split(",", 1)[0].split(";", 1)[0].strip().split("-", 1)[0]
            if first in ("de", "en"):
                return first
    def_lang = (config.USER_LANGUAGE or "").strip().lower()
    return def_lang if def_lang in ("de", "en") else "en"


def _analytics_tag() -> str:
    if not config.ANALYTICS_SCRIPT_URL:
        return ""
    site = (f' data-website-id="{html.escape(config.ANALYTICS_WEBSITE_ID)}"'
            if config.ANALYTICS_WEBSITE_ID else "")
    return f'  <script async defer src="{html.escape(config.ANALYTICS_SCRIPT_URL)}"{site}></script>\n'


def _default_theme() -> str:
    t = (config.DEFAULT_THEME or "").strip().lower()
    return t if t in config.VALID_THEMES else "nordic-slate"


def _default_tint() -> str:
    t = (config.DEFAULT_TINT or "").strip().lower()
    return t if t in config.VALID_TINTS else "default"


def _html_attrs(html_lang: str = "en") -> str:
    theme = _default_theme()
    tint = _default_tint()
    tint_attr = f' data-tint="{tint}"' if tint != "default" else ""
    max_w = html.escape((config.UI_MAX_WIDTH or "1440px").strip())
    tr_en = "1" if config.TRANSLATION_ENABLED else "0"
    tr_tg = html.escape(",".join(config.TRANSLATION_TARGETS or []))
    def_lang = html.escape((config.USER_LANGUAGE or "").strip().lower())
    lang = html_lang if html_lang in ("de", "en") else (def_lang if def_lang in ("de", "en") else "en")
    return (
        f'<html lang="{lang}" data-theme="{theme}" data-default-theme="{theme}"'
        f'{tint_attr} data-default-tint="{tint}" data-default-lang="{def_lang}" '
        f'data-max-width="{max_w}" data-translation-enabled="{tr_en}" '
        f'data-translation-targets="{tr_tg}">'
    )


def _page(name: str, request: Request | None = None) -> HTMLResponse:
    page = (FRONTEND / name).read_text(encoding="utf-8")
    ui_lang = _request_ui_lang(request)
    page = page.replace('<html lang="en">', _html_attrs(ui_lang), 1)
    signed_in = request is not None and current_user(request) is not None
    if not signed_in:
        def _add_unsigned(m: re.Match[str]) -> str:
            existing = (m.group(2) or "").strip()
            cls = f"{existing} unsigned-in".strip()
            return f'<body class="{cls}">'
        page = _BODY_CLASS_RE.sub(_add_unsigned, page, count=1)
    if ui_lang == "de":
        de = _de_dict()
        if de:
            page = _I18N_TEXT_RE.sub(
                lambda m: f"{m.group(1)}{html.escape(de[m.group(2)])}{m.group(4)}" if m.group(2) in de else m.group(0),
                page,
            )
            page = _I18N_PH_RE.sub(
                lambda m: f"{m.group(1)}{html.escape(de[m.group(2)], quote=True)}{m.group(4)}" if m.group(2) in de else m.group(0),
                page,
            )
    tag = _analytics_tag()
    if tag:
        page = page.replace("</head>", tag + "</head>", 1)
    return HTMLResponse(page, headers=NO_CACHE)


def _trim_meta(text: str, limit: int = 200) -> str:
    s = " ".join((text or "").split())
    if len(s) <= limit:
        return s
    cut = s[:limit]
    sp = cut.rfind(" ")
    return (cut[:sp] if sp > limit // 2 else cut).rstrip(" ,;:-") + "…"


def _share_page(title: str, description: str = "") -> HTMLResponse:
    theme = _default_theme()
    page = (FRONTEND / "share.html").read_text(encoding="utf-8")
    page = page.replace('<html lang="en">', f'<html lang="en" data-theme="{theme}" data-default-theme="{theme}">', 1)
    t_esc = html.escape(title)
    d_esc = html.escape(_trim_meta(description, 220))
    meta = [
        '  <meta property="og:type" content="article" />',
        f'  <meta property="og:title" content="{t_esc}" />',
        '  <meta name="twitter:card" content="summary" />',
        f'  <meta name="twitter:title" content="{t_esc}" />',
    ]
    if d_esc:
        meta.extend([
            f'  <meta name="description" content="{d_esc}" />',
            f'  <meta property="og:description" content="{d_esc}" />',
            f'  <meta name="twitter:description" content="{d_esc}" />',
        ])
    page = page.replace("<title>Shared — AI News Aggregator</title>", f"<title>{t_esc}</title>", 1)
    inject = "\n".join(meta) + "\n" + _analytics_tag()
    page = page.replace("</head>", inject + "</head>", 1)
    return HTMLResponse(page, headers=NO_CACHE)


@router.get("/")
def index_page(request: Request):
    return _page("index.html", request)


# Browsers ask for /favicon.ico on pages without an icon link (raw JSON, images).
@router.get("/favicon.ico")
def favicon():
    return RedirectResponse("/static/logo.svg", status_code=301)


@router.get("/feeds")
def feeds_page(request: Request):
    return _page("feeds.html", request)


@router.get("/list")
def list_page():
    return RedirectResponse("/analytics#articles", status_code=303)


@router.get("/chats")
def chats_page(request: Request):
    return _page("chats.html", request)


@router.get("/admin")
def admin_page():
    return RedirectResponse("/settings#users", status_code=303)


@router.get("/settings")
def settings_page(request: Request):
    return _page("settings.html", request)


@router.get("/stats")
def stats_page():
    return RedirectResponse("/analytics#usage", status_code=303)


@router.get("/podcasts")
def podcasts_page(request: Request):
    return _page("podcasts.html", request)


@router.get("/outlets")
def outlets_page(outlet: str = ""):
    from urllib.parse import urlencode
    suffix = f"?{urlencode({'outlet': outlet})}#outlets" if outlet else "#outlets"
    return RedirectResponse(f"/analytics{suffix}", status_code=303)


@router.get("/analytics")
def analytics_page(request: Request):
    return _page("analytics.html", request)


@router.get("/s/{story_id}")
def shared_story_page(story_id: int):
    with db.get_conn() as conn:
        sid = stories.resolve_id(conn, story_id)
        row = conn.execute(
            "SELECT s.headline, s.summary, "
            "(SELECT COUNT(DISTINCT COALESCE(NULLIF(f.site_url, ''), f.xml_url)) "
            " FROM Article a JOIN Feed f ON f.id = a.feed_id WHERE a.story_id = s.id) AS outlets "
            "FROM Story s WHERE s.id = ?",
            (sid,),
        ).fetchone()
    if not row or not row["headline"]:
        return _share_page("Story — NewsCompact")
    outlets = int(row["outlets"] or 0)
    src_lbl = f" ({outlets} {'source' if outlets == 1 else 'sources'})" if outlets else ""
    return _share_page(f"{row['headline']}{src_lbl} — NewsCompact", row["summary"] or "")


@router.get("/p/{token}")
def shared_snapshot_page(token: str = FastPath(pattern=SHARE_TOKEN)):
    link = share.get(token)
    if not link:
        return _share_page("Shared link — NewsCompact")
    if link.get("kind") == "brief":
        date_str = (link.get("generated_at") or link.get("created_at") or "")[:10]
        snippet = _trim_meta(link.get("text") or "", 72)
        prefix = f"Quick Heads Up ({date_str})" if date_str else "Quick Heads Up"
        title = f"{prefix}: {snippet} — NewsCompact" if snippet else f"{prefix} — NewsCompact"
        return _share_page(title, link.get("text") or "")
    headline = link.get("headline") or "Story chat"
    q = _trim_meta(link.get("question") or "", 64)
    title = f"Q&A on {headline}: {q} — NewsCompact" if q else f"Q&A on {headline} — NewsCompact"
    return _share_page(title, link.get("answer") or "")
