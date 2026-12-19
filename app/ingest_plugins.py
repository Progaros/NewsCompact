"""Extensible non-RSS ingest source plugin registry + built-in Hacker News plugin.

Plugins match a ``Feed.xml_url`` (valid HTTP(S) URLs so existing ``/feeds`` UI, API validation,
dedup, page-fetching, and backoff work unchanged) and yield normalized entry dicts for
``app/ingest.py``'s standard article pipeline.
"""
from __future__ import annotations

import datetime as dt
import json
import logging
import re
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from typing import Any
from urllib.parse import parse_qs, quote, urlparse

import httpx

from . import config, db

log = logging.getLogger("news.ingest.plugins")

_HN_API = "https://hacker-news.firebaseio.com/v0"
_HN_LIST_MAP = {
    "": ("topstories", "Hacker News — Top Stories"),
    "news": ("topstories", "Hacker News — Top Stories"),
    "top": ("topstories", "Hacker News — Top Stories"),
    "best": ("beststories", "Hacker News — Best Stories"),
    "newest": ("newstories", "Hacker News — New Stories"),
    "new": ("newstories", "Hacker News — New Stories"),
    "ask": ("askstories", "Hacker News — Ask HN"),
    "show": ("showstories", "Hacker News — Show HN"),
}
_HTML_TAG_RE = re.compile(r"<[^>]+>")


@dataclass(frozen=True)
class IngestPlugin:
    name: str
    label: str
    matches: Callable[[str], bool]
    fetch_entries: Callable[
        [dict[str, Any], int, Callable[[], bool]],
        tuple[list[dict[str, Any]], dict[str, str]],
    ]
    preview_title: Callable[[str], str]
    default_category: str = ""
    site_url: str = ""
    fields: tuple[dict[str, Any], ...] = ()
    build_url: Callable[[dict[str, Any]], str] | None = None


_PLUGINS: list[IngestPlugin] = []


def register_plugin(plugin: IngestPlugin) -> IngestPlugin:
    """Register a custom ingest source plugin (idempotent by ``plugin.name``)."""
    _PLUGINS[:] = [p for p in _PLUGINS if p.name != plugin.name]
    _PLUGINS.append(plugin)
    return plugin


def get_plugin(name: str) -> IngestPlugin | None:
    for p in _PLUGINS:
        if p.name == name:
            return p
    return None


def match_plugin(url: str | None) -> IngestPlugin | None:
    """Return the first plugin matching ``url``, or ``None`` for standard RSS/Atom."""
    raw = (url or "").strip()
    if not raw:
        return None
    for p in _PLUGINS:
        if p.matches(raw):
            return p
    return None


def list_plugins() -> list[dict[str, Any]]:
    return [
        {
            "name": p.name,
            "label": p.label,
            "default_category": p.default_category,
            "fields": list(p.fields),
        }
        for p in _PLUGINS
    ]


# --- Built-in plugin: Hacker News (official Firebase JSON API) ---------------
def _hn_endpoint(url: str) -> tuple[str, str] | None:
    try:
        p = urlparse((url or "").strip())
    except ValueError:
        return None
    if p.scheme not in ("http", "https"):
        return None
    host = (p.hostname or "").lower()
    path = (p.path or "").strip("/").lower()
    if host == "news.ycombinator.com":
        return _HN_LIST_MAP.get(path)
    if host == "hacker-news.firebaseio.com" and path.startswith("v0/") and path.endswith("stories.json"):
        endpoint = path.removeprefix("v0/").removesuffix(".json")
        for ep, label in _HN_LIST_MAP.values():
            if ep == endpoint:
                return ep, label
    return None


_HN_DEFAULT_LIMIT = 100
_HN_DEFAULT_HOURS = 24
_HN_DEFAULT_COMMENTS = 5
_HN_DEFAULT_REPLIES = "2,1,1"
_HN_SUBCOMMENTS_BY_RANK = (2, 1, 1, 0, 0)


def parse_subcomment_spec(spec: str | None, default: tuple[int, ...] = _HN_SUBCOMMENTS_BY_RANK) -> tuple[int, ...]:
    """Parse a comma-separated per-rank subcomment cap like '2,1,1' (empty/'0' -> no subcomments)."""
    if spec is None:
        return default
    raw = str(spec).strip()
    if not raw or raw == "0":
        return ()
    out: list[int] = []
    for part in raw.split(",")[:10]:
        part = part.strip()
        if not part:
            continue
        try:
            out.append(max(0, min(5, int(part))))
        except ValueError:
            continue
    return tuple(out)


def _int_param(qs: dict[str, list[str]], key: str, default: int, lo: int, hi: int) -> int:
    raw = (qs.get(key) or [None])[0]
    if raw is None or not str(raw).strip():
        return default
    try:
        return max(lo, min(hi, int(raw)))
    except ValueError:
        return default


def _hn_config(url: str) -> tuple[str, str, int, int, int, tuple[int, ...]] | None:
    hit = _hn_endpoint(url)
    if not hit:
        return None
    endpoint, label = hit
    qs = parse_qs(urlparse((url or "").strip()).query, keep_blank_values=True)
    limit = _int_param(qs, "limit", _HN_DEFAULT_LIMIT, 1, 500)
    hours = _int_param(qs, "hours", _HN_DEFAULT_HOURS, 0, 720)
    comments = _int_param(qs, "comments", _HN_DEFAULT_COMMENTS, 0, 10)
    replies_raw = qs["replies"][0] if "replies" in qs else None
    replies = parse_subcomment_spec(replies_raw)
    return endpoint, label, limit, hours, comments, replies


def _hn_matches(url: str) -> bool:
    return _hn_endpoint(url) is not None


def _hn_preview_title(url: str) -> str:
    cfg = _hn_config(url)
    if not cfg:
        return "Hacker News"
    _ep, label, limit, hours, _comments, _replies = cfg
    suffix = f"Top {limit}, {hours}h" if hours > 0 else f"Top {limit}"
    return f"{label} ({suffix})"


def _strip_hn_html(raw: str | None) -> str:
    if not raw:
        return ""
    try:
        from bs4 import BeautifulSoup

        return BeautifulSoup(raw, "html.parser").get_text(" ", strip=True)
    except Exception:
        return _HTML_TAG_RE.sub(" ", raw).strip()


def _known_urls(urls: list[str]) -> set[str]:
    if not urls:
        return set()
    try:
        with db.get_conn() as conn:
            lj = json.dumps(urls)
            return {
                row[0] for row in conn.execute(
                    "SELECT url FROM Article WHERE url IN (SELECT value FROM json_each(?)) "
                    "UNION "
                    "SELECT url FROM ArticleTombstone WHERE url IN (SELECT value FROM json_each(?))",
                    (lj, lj),
                )
            }
    except Exception:
        return set()


def _hn_fetch_entries(
    feed: dict[str, Any],
    limit: int,
    should_stop: Callable[[], bool],
) -> tuple[list[dict[str, Any]], dict[str, str]]:
    cfg = _hn_config(feed["xml_url"])
    if not cfg:
        raise ValueError(f"unsupported Hacker News URL: {feed['xml_url']}")
    endpoint, _label, cfg_limit, max_hours, max_comments, sub_plan = cfg
    cap = cfg_limit or max(1, int(limit or _HN_DEFAULT_LIMIT))
    cutoff_ts = (
        (dt.datetime.now(dt.UTC) - dt.timedelta(hours=max_hours)).timestamp()
        if max_hours > 0
        else 0.0
    )
    timeout = httpx.Timeout(min(15.0, float(getattr(config, "FETCH_TIMEOUT_SECONDS", 15.0))), connect=8.0)
    headers = {"User-Agent": config.USER_AGENT, "Accept": "application/json"}

    with httpx.Client(timeout=timeout, headers=headers) as client:
        r = client.get(f"{_HN_API}/{endpoint}.json")
        r.raise_for_status()
        ids = r.json()
        if not isinstance(ids, list):
            return [], {}
        target_ids = [int(i) for i in ids[:cap]]

        def _fetch_item(item_id: int) -> dict[str, Any] | None:
            if should_stop():
                return None
            try:
                ir = client.get(f"{_HN_API}/item/{item_id}.json")
                ir.raise_for_status()
                obj = ir.json()
                return obj if isinstance(obj, dict) else None
            except Exception as e:
                log.debug("HN item %s fetch failed: %s", item_id, e)
                return None

        # Fetch top-N story metadata concurrently so Top-100 completes in ~2-3s.
        workers = min(8, max(1, len(target_ids)))
        with ThreadPoolExecutor(max_workers=workers) as pool:
            raw_items = list(pool.map(_fetch_item, target_ids))

        candidates: list[tuple[dict[str, Any], str, str, str | None]] = []
        for item in raw_items:
            if not item or item.get("deleted") or item.get("dead"):
                continue
            title = str(item.get("title") or "").strip()
            if not title:
                continue
            ts = item.get("time")
            if cutoff_ts and isinstance(ts, (int, float)) and ts < cutoff_ts:
                continue
            item_id = int(item.get("id") or 0)
            hn_url = f"https://news.ycombinator.com/item?id={item_id}"
            link = str(item.get("url") or "").strip() or hn_url
            published = (
                dt.datetime.fromtimestamp(int(ts), tz=dt.UTC).strftime("%Y-%m-%d %H:%M:%S")
                if isinstance(ts, (int, float)) and ts > 0
                else None
            )
            candidates.append((item, title, link, published))

        # Skip comment fetches for URLs already ingested so repeated polls of Top-100 stay fast.
        known = _known_urls([link for _, _, link, _ in candidates])
        entries: list[dict[str, Any]] = []
        for item, title, link, published in candidates:
            if should_stop():
                break
            if link in known:
                continue
            author = str(item.get("by") or "").strip() or None
            body = _strip_hn_html(item.get("text"))
            comments: list[str] = []
            if max_comments > 0:
                top_kids = [int(k) for k in (item.get("kids") or [])[:max_comments]]
                for rank, kid in enumerate(top_kids):
                    if should_stop():
                        break
                    c = _fetch_item(kid)
                    if not (c and not c.get("deleted") and not c.get("dead") and c.get("text")):
                        continue
                    ctext = _strip_hn_html(c["text"])[:400]
                    if not ctext:
                        continue
                    who = str(c.get("by") or "anon")
                    comments.append(f"- {who}: {ctext}")
                    sub_cap = sub_plan[rank] if rank < len(sub_plan) else 0
                    if sub_cap > 0:
                        for sub_kid in (c.get("kids") or [])[:sub_cap]:
                            if should_stop():
                                break
                            sc = _fetch_item(int(sub_kid))
                            if sc and not sc.get("deleted") and not sc.get("dead") and sc.get("text"):
                                sctext = _strip_hn_html(sc["text"])[:300]
                                if sctext:
                                    swho = str(sc.get("by") or "anon")
                                    comments.append(f"  - {swho}: {sctext}")
            parts: list[str] = []
            if body:
                parts.append(body)
            if comments:
                parts.append("Top comments:\n" + "\n".join(comments))
            item_id = int(item.get("id") or 0)
            hn_url = f"https://news.ycombinator.com/item?id={item_id}" if item_id > 0 else ""
            entries.append({
                "title": title,
                "link": link,
                "discussion_url": hn_url if (hn_url and hn_url != link) else None,
                "author": author,
                "summary": "\n\n".join(parts),
                "published": published,
                "hero_image": None,
            })
    return entries, {}


def _hn_build_url(params: dict[str, Any]) -> str:
    kind = str(params.get("list") or "top").strip().lower()
    if kind not in ("top", "best", "new", "ask", "show"):
        kind = "top"
    try:
        lim = max(1, min(500, int(params.get("limit", _HN_DEFAULT_LIMIT))))
    except (TypeError, ValueError):
        lim = _HN_DEFAULT_LIMIT
    try:
        hrs = max(0, min(720, int(params.get("hours", _HN_DEFAULT_HOURS))))
    except (TypeError, ValueError):
        hrs = _HN_DEFAULT_HOURS
    try:
        cmt = max(0, min(10, int(params.get("comments", _HN_DEFAULT_COMMENTS))))
    except (TypeError, ValueError):
        cmt = _HN_DEFAULT_COMMENTS
    replies_raw = params.get("replies")
    replies_plan = parse_subcomment_spec(_HN_DEFAULT_REPLIES if replies_raw is None else str(replies_raw))
    replies_str = ",".join(str(x) for x in replies_plan) if replies_plan else "0"
    return f"https://news.ycombinator.com/{kind}?limit={lim}&hours={hrs}&comments={cmt}&replies={replies_str}"


register_plugin(IngestPlugin(
    name="hackernews",
    label="Hacker News",
    matches=_hn_matches,
    fetch_entries=_hn_fetch_entries,
    preview_title=_hn_preview_title,
    default_category="Hacker News",
    site_url="https://news.ycombinator.com",
    fields=(
        {
            "name": "list",
            "label": "List",
            "type": "select",
            "default": "top",
            "options": [
                ["top", "Top"],
                ["best", "Best"],
                ["new", "New"],
                ["ask", "Ask HN"],
                ["show", "Show HN"],
            ],
        },
        {"name": "limit", "label": "Limit", "type": "number", "default": _HN_DEFAULT_LIMIT, "min": 1, "max": 500},
        {"name": "hours", "label": "Window (h)", "type": "number", "default": _HN_DEFAULT_HOURS, "min": 0, "max": 720},
        {"name": "comments", "label": "Comments", "type": "number", "default": _HN_DEFAULT_COMMENTS, "min": 0, "max": 10},
        {
            "name": "replies",
            "label": "Subcomments",
            "type": "text",
            "default": _HN_DEFAULT_REPLIES,
            "placeholder": "2,1,1",
            "title": "Subcomments per top comment rank (2,1,1 = #1:+2, #2:+1, #3:+1, rest 0; 0 = none)",
        },
    ),
    build_url=_hn_build_url,
))


def _iso_to_utc_str(raw: str | None) -> str | None:
    if not raw:
        return None
    try:
        s = str(raw).strip().replace("Z", "+00:00")
        d = dt.datetime.fromisoformat(s)
        if d.tzinfo is not None:
            d = d.astimezone(dt.UTC).replace(tzinfo=None)
        return d.strftime("%Y-%m-%d %H:%M:%S")
    except ValueError:
        return None


def _plugin_timeout() -> httpx.Timeout:
    return httpx.Timeout(min(15.0, float(getattr(config, "FETCH_TIMEOUT_SECONDS", 15.0))), connect=8.0)


# --- Built-in plugin: GitHub Releases ----------------------------------------
_GH_REPO_RE = re.compile(r"^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}$")


def _gh_parse(url: str) -> tuple[str, int, bool] | None:
    try:
        p = urlparse((url or "").strip())
    except ValueError:
        return None
    if p.scheme not in ("http", "https") or (p.hostname or "").lower() != "github.com":
        return None
    parts = [s for s in p.path.strip("/").split("/") if s]
    if len(parts) != 3 or parts[2].lower() != "releases":
        return None
    repo = f"{parts[0]}/{parts[1]}"
    if not _GH_REPO_RE.fullmatch(repo):
        return None
    qs = parse_qs(p.query)
    lim = _int_param(qs, "limit", 15, 1, 50)
    prereleases = _int_param(qs, "prereleases", 0, 0, 1) == 1
    return repo, lim, prereleases


def _gh_build_url(params: dict[str, Any]) -> str:
    raw = str(params.get("repo") or "").strip().removeprefix("https://github.com/").removeprefix("http://github.com/").strip("/")
    parts = raw.split("/")
    repo = f"{parts[0]}/{parts[1]}" if len(parts) >= 2 else ""
    if not _GH_REPO_RE.fullmatch(repo):
        raise ValueError("GitHub repo must be in 'owner/repo' format (e.g. ggml-org/llama.cpp)")
    try:
        lim = max(1, min(50, int(params.get("limit", 15))))
    except (TypeError, ValueError):
        lim = 15
    pre = 1 if str(params.get("prereleases", "0")) == "1" else 0
    return f"https://github.com/{repo}/releases?limit={lim}&prereleases={pre}"


def _gh_fetch_entries(
    feed: dict[str, Any], limit: int, should_stop: Callable[[], bool]
) -> tuple[list[dict[str, Any]], dict[str, str]]:
    parsed = _gh_parse(feed["xml_url"])
    if not parsed:
        raise ValueError(f"unsupported GitHub releases URL: {feed['xml_url']}")
    repo, cfg_limit, include_pre = parsed
    cap = cfg_limit or max(1, min(50, int(limit or 15)))
    fetch_n = cap if include_pre else min(50, cap * 2)
    headers = {"User-Agent": config.USER_AGENT, "Accept": "application/vnd.github+json"}
    with httpx.Client(timeout=_plugin_timeout(), headers=headers) as client:
        r = client.get(f"https://api.github.com/repos/{repo}/releases?per_page={fetch_n}")
        r.raise_for_status()
        items = r.json()
    if not isinstance(items, list):
        return [], {}
    entries: list[dict[str, Any]] = []
    for rel in items:
        if should_stop() or len(entries) >= cap:
            break
        if not isinstance(rel, dict) or rel.get("draft"):
            continue
        if rel.get("prerelease") and not include_pre:
            continue
        tag = str(rel.get("tag_name") or "").strip()
        name = str(rel.get("name") or "").strip()
        title = f"{repo} {tag}: {name}" if name and name != tag else f"{repo} release {tag or name}".strip()
        link = str(rel.get("html_url") or "").strip()
        if not link or not title:
            continue
        author = str((rel.get("author") or {}).get("login") or "").strip() or None
        body = str(rel.get("body") or "").strip()[:4000]
        pub = _iso_to_utc_str(rel.get("published_at") or rel.get("created_at"))
        entries.append({"title": title, "link": link, "author": author, "summary": body, "published": pub, "hero_image": None})
    return entries, {}


register_plugin(IngestPlugin(
    name="github_releases",
    label="GitHub Releases",
    matches=lambda u: _gh_parse(u) is not None,
    fetch_entries=_gh_fetch_entries,
    preview_title=lambda u: f"GitHub Releases — {(_gh_parse(u) or ('',))[0]}",
    default_category="Tech",
    site_url="https://github.com",
    fields=(
        {"name": "repo", "label": "Repository", "type": "text", "default": "", "placeholder": "owner/repo", "title": "GitHub repository in owner/repo format"},
        {"name": "limit", "label": "Limit", "type": "number", "default": 15, "min": 1, "max": 50},
        {"name": "prereleases", "label": "Prereleases", "type": "select", "default": "0", "options": [["0", "Stable only"], ["1", "Include pre"]]},
    ),
    build_url=_gh_build_url,
))


# --- Built-in plugin: Lobste.rs ----------------------------------------------
_LOB_TAG_RE = re.compile(r"^[a-z0-9_-]{1,40}$")


def _lob_parse(url: str) -> tuple[str, str, int, int, tuple[int, ...]] | None:
    try:
        p = urlparse((url or "").strip())
    except ValueError:
        return None
    if p.scheme not in ("http", "https") or (p.hostname or "").lower() != "lobste.rs":
        return None
    path = p.path.strip("/").lower()
    if path in ("", "hottest", "hottest.json"):
        endpoint, label = "hottest", "Lobste.rs — Hottest"
    elif path in ("newest", "newest.json"):
        endpoint, label = "newest", "Lobste.rs — Newest"
    elif path.startswith("t/"):
        tag = path.removeprefix("t/").removesuffix(".json").strip("/")
        if not _LOB_TAG_RE.fullmatch(tag):
            return None
        endpoint, label = f"t/{tag}", f"Lobste.rs — #{tag}"
    else:
        return None
    qs = parse_qs(p.query, keep_blank_values=True)
    lim = _int_param(qs, "limit", 25, 1, 50)
    cmt = _int_param(qs, "comments", 5, 0, 10)
    replies_raw = qs["replies"][0] if "replies" in qs else None
    replies = parse_subcomment_spec(replies_raw)
    return endpoint, label, lim, cmt, replies


def _lob_build_url(params: dict[str, Any]) -> str:
    tag = str(params.get("tag") or "").strip().lower().lstrip("#")
    if tag:
        if not _LOB_TAG_RE.fullmatch(tag):
            raise ValueError("Lobste.rs tag must contain only letters, digits, '-' or '_'")
        path = f"t/{tag}"
    else:
        kind = str(params.get("list") or "hottest").strip().lower()
        path = "newest" if kind == "newest" else "hottest"
    try:
        lim = max(1, min(50, int(params.get("limit", 25))))
    except (TypeError, ValueError):
        lim = 25
    try:
        cmt = max(0, min(10, int(params.get("comments", 5))))
    except (TypeError, ValueError):
        cmt = 5
    replies_raw = params.get("replies")
    replies_plan = parse_subcomment_spec(_HN_DEFAULT_REPLIES if replies_raw is None else str(replies_raw))
    replies_str = ",".join(str(x) for x in replies_plan) if replies_plan else "0"
    return f"https://lobste.rs/{path}?limit={lim}&comments={cmt}&replies={replies_str}"


def _lob_fetch_entries(
    feed: dict[str, Any], limit: int, should_stop: Callable[[], bool]
) -> tuple[list[dict[str, Any]], dict[str, str]]:
    parsed = _lob_parse(feed["xml_url"])
    if not parsed:
        raise ValueError(f"unsupported Lobste.rs URL: {feed['xml_url']}")
    endpoint, _label, cfg_limit, max_comments, sub_plan = parsed
    cap = cfg_limit or max(1, min(50, int(limit or 25)))
    headers = {"User-Agent": config.USER_AGENT, "Accept": "application/json"}
    with httpx.Client(timeout=_plugin_timeout(), headers=headers) as client:
        r = client.get(f"https://lobste.rs/{endpoint}.json")
        r.raise_for_status()
        items = r.json()
        if not isinstance(items, list):
            return [], {}
        sliced = [it for it in items[:cap] if isinstance(it, dict)]
        links = [str(it.get("url") or it.get("comments_url") or "").strip() for it in sliced]
        known = _known_urls([u for u in links if u])
        entries: list[dict[str, Any]] = []
        for it in sliced:
            if should_stop():
                break
            title = str(it.get("title") or "").strip()
            link = str(it.get("url") or it.get("comments_url") or "").strip()
            if not title or not link or link in known:
                continue
            author = str(it.get("submitter_user") or "").strip() or None
            body = _strip_hn_html(it.get("description_plain") or it.get("description"))
            pub = _iso_to_utc_str(it.get("created_at"))
            comments: list[str] = []
            short_id = str(it.get("short_id") or "").strip()
            if max_comments > 0 and short_id and int(it.get("comment_count") or 0) > 0:
                try:
                    cr = client.get(f"https://lobste.rs/s/{quote(short_id, safe='')}.json")
                    if cr.status_code == 200:
                        detail = cr.json()
                        raw_cmts = [c for c in (detail.get("comments") or []) if isinstance(c, dict) and not c.get("is_deleted")]
                        top_cmts = [c for c in raw_cmts if int(c.get("indent_level") or 0) == 1][:max_comments]
                        by_parent: dict[str, list[dict[str, Any]]] = {}
                        for c in raw_cmts:
                            pid = str(c.get("parent_comment") or "")
                            if pid:
                                by_parent.setdefault(pid, []).append(c)
                        for rank, c in enumerate(top_cmts):
                            ctext = _strip_hn_html(c.get("comment_plain") or c.get("comment"))[:400]
                            if not ctext:
                                continue
                            who = str(c.get("commenting_user") or "anon")
                            comments.append(f"- {who}: {ctext}")
                            sub_cap = sub_plan[rank] if rank < len(sub_plan) else 0
                            for sc in by_parent.get(str(c.get("short_id") or ""), [])[:sub_cap]:
                                sctext = _strip_hn_html(sc.get("comment_plain") or sc.get("comment"))[:300]
                                if sctext:
                                    comments.append(f"  - {sc.get('commenting_user') or 'anon'}: {sctext}")
                except Exception as e:
                    log.debug("Lobste.rs comments fetch failed for %s: %s", short_id, e)
            parts = [p for p in (body, "Top comments:\n" + "\n".join(comments) if comments else "") if p]
            disc = str(it.get("comments_url") or (f"https://lobste.rs/s/{quote(short_id, safe='')}" if short_id else "")).strip()
            entries.append({
                "title": title, "link": link, "discussion_url": disc if (disc and disc != link) else None,
                "author": author, "summary": "\n\n".join(parts), "published": pub, "hero_image": None,
            })
    return entries, {}


register_plugin(IngestPlugin(
    name="lobsters",
    label="Lobste.rs",
    matches=lambda u: _lob_parse(u) is not None,
    fetch_entries=_lob_fetch_entries,
    preview_title=lambda u: (_lob_parse(u) or ("", "Lobste.rs"))[1],
    default_category="Tech",
    site_url="https://lobste.rs",
    fields=(
        {"name": "list", "label": "List", "type": "select", "default": "hottest", "options": [["hottest", "Hottest"], ["newest", "Newest"]]},
        {"name": "tag", "label": "Tag (opt.)", "type": "text", "default": "", "placeholder": "optional tag", "title": "Optional Lobste.rs tag (overrides List)"},
        {"name": "limit", "label": "Limit", "type": "number", "default": 25, "min": 1, "max": 50},
        {"name": "comments", "label": "Comments", "type": "number", "default": 5, "min": 0, "max": 10},
        {"name": "replies", "label": "Subcomments", "type": "text", "default": _HN_DEFAULT_REPLIES, "placeholder": "2,1,1", "title": "Subcomments per top comment rank (2,1,1 = #1:+2, #2:+1, #3:+1; 0 = none)"},
    ),
    build_url=_lob_build_url,
))


# --- Built-in plugin: Bluesky (public ATProto AppView API) -------------------
_BSKY_HANDLE_RE = re.compile(r"^[a-zA-Z0-9.-]{3,120}$")


def _bsky_parse(url: str) -> tuple[str, int] | None:
    try:
        p = urlparse((url or "").strip())
    except ValueError:
        return None
    if p.scheme not in ("http", "https") or (p.hostname or "").lower() != "bsky.app":
        return None
    parts = [s for s in p.path.strip("/").split("/") if s]
    if len(parts) != 2 or parts[0].lower() != "profile":
        return None
    handle = parts[1].lstrip("@").lower()
    if not _BSKY_HANDLE_RE.fullmatch(handle) or "." not in handle:
        return None
    qs = parse_qs(p.query)
    return handle, _int_param(qs, "limit", 20, 1, 50)


def _bsky_build_url(params: dict[str, Any]) -> str:
    handle = str(params.get("handle") or "").strip().lstrip("@").lower()
    if not _BSKY_HANDLE_RE.fullmatch(handle) or "." not in handle:
        raise ValueError("Bluesky handle must look like 'user.bsky.social'")
    try:
        lim = max(1, min(50, int(params.get("limit", 20))))
    except (TypeError, ValueError):
        lim = 20
    return f"https://bsky.app/profile/{handle}?limit={lim}"


def _bsky_fetch_entries(
    feed: dict[str, Any], limit: int, should_stop: Callable[[], bool]
) -> tuple[list[dict[str, Any]], dict[str, str]]:
    parsed = _bsky_parse(feed["xml_url"])
    if not parsed:
        raise ValueError(f"unsupported Bluesky URL: {feed['xml_url']}")
    handle, cfg_limit = parsed
    cap = cfg_limit or max(1, min(50, int(limit or 20)))
    headers = {"User-Agent": config.USER_AGENT, "Accept": "application/json"}
    api_url = f"https://public.api.bsky.app/xrpc/app.bsky.feed.getAuthorFeed?actor={quote(handle, safe='')}&limit={cap}&filter=posts_no_replies"
    with httpx.Client(timeout=_plugin_timeout(), headers=headers) as client:
        r = client.get(api_url)
        r.raise_for_status()
        data = r.json()
    entries: list[dict[str, Any]] = []
    for item in data.get("feed") or []:
        if should_stop():
            break
        post = (item or {}).get("post") or {}
        rec = post.get("record") or {}
        text = str(rec.get("text") or "").strip()
        embed = post.get("embed") or {}
        ext = embed.get("external") if isinstance(embed, dict) else None
        ext_uri = str((ext or {}).get("uri") or "").strip()
        ext_title = str((ext or {}).get("title") or "").strip()
        ext_desc = str((ext or {}).get("description") or "").strip()
        uri = str(post.get("uri") or "")
        rkey = uri.rsplit("/", 1)[-1] if "/" in uri else ""
        post_url = f"https://bsky.app/profile/{handle}/post/{rkey}" if rkey else ""
        link = ext_uri if ext_uri.startswith(("http://", "https://")) else post_url
        title = ext_title or (" ".join(text.split())[:140] if text else "")
        if not title or not link:
            continue
        author = str((post.get("author") or {}).get("displayName") or handle)
        summary = "\n\n".join(p for p in (text, ext_desc) if p)
        pub = _iso_to_utc_str(rec.get("createdAt") or post.get("indexedAt"))
        entries.append({
            "title": title, "link": link, "discussion_url": post_url if (post_url and post_url != link) else None,
            "author": author, "summary": summary, "published": pub, "hero_image": None,
        })
    return entries, {}


register_plugin(IngestPlugin(
    name="bluesky",
    label="Bluesky",
    matches=lambda u: _bsky_parse(u) is not None,
    fetch_entries=_bsky_fetch_entries,
    preview_title=lambda u: f"Bluesky — @{(_bsky_parse(u) or ('',))[0]}",
    default_category="Social",
    site_url="https://bsky.app",
    fields=(
        {"name": "handle", "label": "Handle", "type": "text", "default": "", "placeholder": "user.bsky.social", "title": "Public Bluesky handle (e.g. user.bsky.social)"},
        {"name": "limit", "label": "Limit", "type": "number", "default": 20, "min": 1, "max": 50},
    ),
    build_url=_bsky_build_url,
))


# --- Built-in plugin: Mastodon (public Hashtag or Account JSON API) ----------
_MASTO_HOST_RE = re.compile(r"^[a-z0-9.-]{3,120}$")
_MASTO_TOKEN_RE = re.compile(r"^[a-zA-Z0-9_.-]{1,80}$")
_MASTO_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")


def _is_ip_literal(host: str) -> bool:
    import ipaddress

    try:
        ipaddress.ip_address(host.strip("[]"))
        return True
    except ValueError:
        return False


def _masto_parse(url: str) -> tuple[str, str, str, int] | None:
    try:
        p = urlparse((url or "").strip())
    except ValueError:
        return None
    if p.scheme != "https":
        return None
    host = (p.hostname or "").lower()
    if not _MASTO_HOST_RE.fullmatch(host) or "." not in host:
        return None
    parts = [s for s in p.path.strip("/").split("/") if s]
    qs = parse_qs(p.query)
    if "masto" not in qs:
        return None
    lim = _int_param(qs, "limit", 20, 1, 40)
    if len(parts) == 2 and parts[0].lower() == "tags" and _MASTO_TOKEN_RE.fullmatch(parts[1]):
        return host, "tag", parts[1].lower(), lim
    if len(parts) == 1 and parts[0].startswith("@") and _MASTO_TOKEN_RE.fullmatch(parts[0][1:]):
        return host, "account", parts[0][1:], lim
    return None


def _masto_build_url(params: dict[str, Any]) -> str:
    host = str(params.get("instance") or "mastodon.social").strip().lower().removeprefix("https://").removeprefix("http://").strip("/")
    if not _MASTO_HOST_RE.fullmatch(host) or "." not in host or _is_ip_literal(host):
        raise ValueError("Mastodon instance must be a valid public domain (e.g. mastodon.social)")
    target = str(params.get("target") or "").strip()
    try:
        lim = max(1, min(40, int(params.get("limit", 20))))
    except (TypeError, ValueError):
        lim = 20
    if target.startswith("@"):
        acct = target[1:].strip()
        if not _MASTO_TOKEN_RE.fullmatch(acct):
            raise ValueError("Invalid Mastodon account name")
        return f"https://{host}/@{acct}?masto=1&limit={lim}"
    tag = target.lstrip("#").strip().lower()
    if not _MASTO_TOKEN_RE.fullmatch(tag):
        raise ValueError("Target must be #hashtag or @account")
    return f"https://{host}/tags/{tag}?masto=1&limit={lim}"


def _masto_fetch_entries(
    feed: dict[str, Any], limit: int, should_stop: Callable[[], bool]
) -> tuple[list[dict[str, Any]], dict[str, str]]:
    from . import ingest

    parsed = _masto_parse(feed["xml_url"])
    if not parsed:
        raise ValueError(f"unsupported Mastodon URL: {feed['xml_url']}")
    host, kind, target, cfg_limit = parsed
    if _is_ip_literal(host):
        raise ValueError(f"blocked IP literal Mastodon host: {host}")
    base = f"https://{host}"
    if not ingest.is_public_url(base):
        raise ValueError(f"blocked non-public Mastodon host: {host}")
    cap = cfg_limit or max(1, min(40, int(limit or 20)))

    # Route through ingest.fetch() so connections use DNS-pinned _PinnedTransport,
    # redirect checks, and the 5 MB response cap (closing DNS-rebinding TOCTOU).
    if kind == "tag":
        r = ingest.fetch(f"{base}/api/v1/timelines/tag/{quote(target, safe='')}?limit={cap}")
        statuses = json.loads(r.content)
    else:
        lr = ingest.fetch(f"{base}/api/v1/accounts/lookup?acct={quote(target, safe='')}")
        aid = str((json.loads(lr.content) or {}).get("id") or "").strip()
        if not aid or not _MASTO_ID_RE.fullmatch(aid):
            return [], {}
        r = ingest.fetch(f"{base}/api/v1/accounts/{aid}/statuses?limit={cap}&exclude_replies=true")
        statuses = json.loads(r.content)
    if not isinstance(statuses, list):
        return [], {}
    entries: list[dict[str, Any]] = []
    for st in statuses:
        if should_stop():
            break
        if not isinstance(st, dict):
            continue
        text = _strip_hn_html(st.get("content"))
        card = st.get("card") if isinstance(st.get("card"), dict) else None
        card_url = str((card or {}).get("url") or "").strip()
        card_title = str((card or {}).get("title") or "").strip()
        post_url = str(st.get("url") or st.get("uri") or "").strip()
        link = card_url if card_url.startswith(("http://", "https://")) else post_url
        title = card_title or (" ".join(text.split())[:140] if text else "")
        if not title or not link:
            continue
        acct = st.get("account") or {}
        author = str(acct.get("display_name") or acct.get("acct") or "").strip() or None
        pub = _iso_to_utc_str(st.get("created_at"))
        entries.append({
            "title": title, "link": link, "discussion_url": post_url if (post_url and post_url != link) else None,
            "author": author, "summary": text[:4000], "published": pub, "hero_image": None,
        })
    return entries, {}


register_plugin(IngestPlugin(
    name="mastodon",
    label="Mastodon",
    matches=lambda u: _masto_parse(u) is not None,
    fetch_entries=_masto_fetch_entries,
    preview_title=lambda u: (
        f"Mastodon — {'#' if (_masto_parse(u) or ('', '', '', 0))[1] == 'tag' else '@'}{(_masto_parse(u) or ('', '', '', 0))[2]} ({(_masto_parse(u) or ('',))[0]})"
    ),
    default_category="Social",
    site_url="https://mastodon.social",
    fields=(
        {"name": "instance", "label": "Instance", "type": "text", "default": "mastodon.social", "placeholder": "mastodon.social", "title": "Public Mastodon server domain"},
        {"name": "target", "label": "#Tag / @User", "type": "text", "default": "", "placeholder": "#tag or @user", "title": "Hashtag (#tag) or public account (@user)"},
        {"name": "limit", "label": "Limit", "type": "number", "default": 20, "min": 1, "max": 40},
    ),
    build_url=_masto_build_url,
))


# --- Built-in plugin: CISA KEV (Known Exploited Vulnerabilities) -------------
_CISA_KEV_URL = "https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json"


def _cisa_parse(url: str) -> tuple[int, int] | None:
    try:
        p = urlparse((url or "").strip())
    except ValueError:
        return None
    if p.scheme not in ("http", "https") or (p.hostname or "").lower() not in ("www.cisa.gov", "cisa.gov"):
        return None
    if "known-exploited-vulnerabilities" not in p.path.lower():
        return None
    qs = parse_qs(p.query)
    return _int_param(qs, "limit", 25, 1, 100), _int_param(qs, "days", 30, 1, 365)


def _cisa_build_url(params: dict[str, Any]) -> str:
    try:
        lim = max(1, min(100, int(params.get("limit", 25))))
    except (TypeError, ValueError):
        lim = 25
    try:
        days = max(1, min(365, int(params.get("days", 30))))
    except (TypeError, ValueError):
        days = 30
    return f"https://www.cisa.gov/known-exploited-vulnerabilities-catalog?limit={lim}&days={days}"


def _cisa_fetch_entries(
    feed: dict[str, Any], limit: int, should_stop: Callable[[], bool]
) -> tuple[list[dict[str, Any]], dict[str, str]]:
    parsed = _cisa_parse(feed["xml_url"])
    if not parsed:
        raise ValueError(f"unsupported CISA KEV URL: {feed['xml_url']}")
    cfg_limit, max_days = parsed
    cap = cfg_limit or max(1, min(100, int(limit or 25)))
    cutoff_day = (dt.datetime.now(dt.UTC) - dt.timedelta(days=max_days)).strftime("%Y-%m-%d")
    headers = {"User-Agent": config.USER_AGENT, "Accept": "application/json"}
    with httpx.Client(timeout=_plugin_timeout(), headers=headers) as client:
        r = client.get(_CISA_KEV_URL)
        r.raise_for_status()
        data = r.json()
    vulns = [v for v in (data.get("vulnerabilities") or []) if isinstance(v, dict)]
    recent = [v for v in vulns if str(v.get("dateAdded") or "") >= cutoff_day]
    recent.sort(key=lambda v: str(v.get("dateAdded") or ""), reverse=True)
    entries: list[dict[str, Any]] = []
    for v in recent[:cap]:
        if should_stop():
            break
        cve = str(v.get("cveID") or "").strip()
        vendor = str(v.get("vendorProject") or "").strip()
        product = str(v.get("product") or "").strip()
        vname = str(v.get("vulnerabilityName") or "").strip()
        if not cve:
            continue
        title = f"CISA KEV: {cve} — {vendor} {product}" + (f" ({vname})" if vname else "")
        link = f"https://nvd.nist.gov/vuln/detail/{quote(cve, safe='')}"
        desc = str(v.get("shortDescription") or "").strip()
        action = str(v.get("requiredAction") or "").strip()
        due = str(v.get("dueDate") or "").strip()
        ransom = str(v.get("knownRansomwareCampaignUse") or "").strip()
        parts = [desc]
        if action:
            parts.append(f"Required action: {action}")
        meta_bits = [b for b in (f"Due: {due}" if due else "", f"Ransomware use: {ransom}" if ransom else "") if b]
        if meta_bits:
            parts.append(" · ".join(meta_bits))
        date_added = str(v.get("dateAdded") or "").strip()
        pub = f"{date_added} 00:00:00" if re.fullmatch(r"\d{4}-\d{2}-\d{2}", date_added) else None
        entries.append({"title": title[:240], "link": link, "author": "CISA", "summary": "\n\n".join(p for p in parts if p), "published": pub, "hero_image": None})
    return entries, {}


register_plugin(IngestPlugin(
    name="cisa_kev",
    label="CISA KEV",
    matches=lambda u: _cisa_parse(u) is not None,
    fetch_entries=_cisa_fetch_entries,
    preview_title=lambda u: f"CISA Known Exploited Vulnerabilities ({(_cisa_parse(u) or (25, 30))[1]}d)",
    default_category="Security & Privacy",
    site_url="https://www.cisa.gov/known-exploited-vulnerabilities-catalog",
    fields=(
        {"name": "limit", "label": "Limit", "type": "number", "default": 25, "min": 1, "max": 100},
        {"name": "days", "label": "Window (d)", "type": "number", "default": 30, "min": 1, "max": 365},
    ),
    build_url=_cisa_build_url,
))


# --- Built-in plugin: YouTube (Official Atom RSS + youtube-transcript-api) ---
_YT_CHANNEL_ID_RE = re.compile(r"^UC[A-Za-z0-9_-]{20,30}$")
_YT_PLAYLIST_ID_RE = re.compile(r"^(?:PL|UU|FL|RD)[A-Za-z0-9_-]{10,48}$")
_YT_HANDLE_RE = re.compile(r"^[A-Za-z0-9._-]{2,60}$")
_YT_VIDEO_ID_RE = re.compile(r"^[A-Za-z0-9_-]{11}$")
_YT_HTML_CID_RE = re.compile(r'"(?:channelId|externalId)":"(UC[A-Za-z0-9_-]{20,30})"')
_YT_HTML_CANON_RE = re.compile(r"youtube\.com/channel/(UC[A-Za-z0-9_-]{20,30})")


def _yt_parse(url: str) -> tuple[str, str, int, bool] | None:
    """Return ``(kind, id_val, limit, include_shorts)`` for YouTube plugin URLs."""
    try:
        p = urlparse((url or "").strip())
    except ValueError:
        return None
    if p.scheme not in ("http", "https") or (p.hostname or "").lower() not in ("www.youtube.com", "youtube.com"):
        return None
    if p.path.rstrip("/") != "/feeds/videos.xml":
        return None
    qs = parse_qs(p.query)
    if "yt_plugin" not in qs:
        return None
    lim = _int_param(qs, "limit", 10, 1, 30)
    include_shorts = (qs.get("shorts") or ["0"])[0] == "1"
    cid = ((qs.get("channel_id") or [""])[0] or "").strip()
    pid = ((qs.get("playlist_id") or [""])[0] or "").strip()
    if cid and _YT_CHANNEL_ID_RE.fullmatch(cid):
        return "channel_id", cid, lim, include_shorts
    if pid and _YT_PLAYLIST_ID_RE.fullmatch(pid):
        return "playlist_id", pid, lim, include_shorts
    return None


def _yt_resolve_handle(handle: str) -> str:
    clean = handle.lstrip("@").strip()
    if not _YT_HANDLE_RE.fullmatch(clean):
        raise ValueError("Invalid YouTube handle (expected e.g. @channel)")
    headers = {"User-Agent": config.USER_AGENT, "Cookie": "SOCS=CAI", "Accept-Language": "de-DE,de;q=0.9,en;q=0.8"}
    with httpx.Client(timeout=_plugin_timeout(), headers=headers, follow_redirects=True) as client:
        r = client.get(f"https://www.youtube.com/@{quote(clean, safe='')}")
        r.raise_for_status()
        html = r.text
    m = _YT_HTML_CID_RE.search(html) or _YT_HTML_CANON_RE.search(html)
    if not m:
        raise ValueError(f"Could not resolve YouTube channel ID for @{clean}")
    return m.group(1)


def _yt_build_url(params: dict[str, Any]) -> str:
    raw = str(params.get("channel") or "").strip()
    if not raw:
        raise ValueError("YouTube channel (@handle, UC... ID, playlist PL..., or URL) is required")
    try:
        lim = max(1, min(30, int(params.get("limit", 10))))
    except (TypeError, ValueError):
        lim = 10
    shorts = "1" if str(params.get("shorts") or "0").strip() in ("1", "true", "yes") else "0"

    kind, id_val = "", ""
    if raw.startswith(("http://", "https://")):
        p = urlparse(raw)
        if (p.hostname or "").lower() not in ("www.youtube.com", "youtube.com", "m.youtube.com"):
            raise ValueError("URL must be a youtube.com channel or playlist URL")
        qs = parse_qs(p.query)
        parts = [s for s in p.path.strip("/").split("/") if s]
        if "channel_id" in qs and _YT_CHANNEL_ID_RE.fullmatch(qs["channel_id"][0]):
            kind, id_val = "channel_id", qs["channel_id"][0]
        elif "playlist_id" in qs and _YT_PLAYLIST_ID_RE.fullmatch(qs["playlist_id"][0]):
            kind, id_val = "playlist_id", qs["playlist_id"][0]
        elif "list" in qs and _YT_PLAYLIST_ID_RE.fullmatch(qs["list"][0]):
            kind, id_val = "playlist_id", qs["list"][0]
        elif len(parts) >= 2 and parts[0] == "channel" and _YT_CHANNEL_ID_RE.fullmatch(parts[1]):
            kind, id_val = "channel_id", parts[1]
        elif parts and parts[0].startswith("@"):
            kind, id_val = "channel_id", _yt_resolve_handle(parts[0])
        else:
            raise ValueError("Unsupported YouTube URL — use @handle, /channel/UC..., or playlist URL")
    elif _YT_CHANNEL_ID_RE.fullmatch(raw):
        kind, id_val = "channel_id", raw
    elif _YT_PLAYLIST_ID_RE.fullmatch(raw):
        kind, id_val = "playlist_id", raw
    else:
        kind, id_val = "channel_id", _yt_resolve_handle(raw)

    return f"https://www.youtube.com/feeds/videos.xml?{kind}={quote(id_val, safe='')}&yt_plugin=1&limit={lim}&shorts={shorts}"


def _yt_fetch_transcript(video_id: str) -> tuple[str | None, str | None]:
    """Fetch transcript via ``youtube-transcript-api`` with optional proxy/Webshare + detailed logging."""
    if not config.YT_TRANSCRIPT_ENABLED or not _YT_VIDEO_ID_RE.fullmatch(video_id):
        return None, None
    try:
        import youtube_transcript_api as yta  # type: ignore[import-not-found]
    except ImportError:
        log.warning("youtube transcript skipped video=%s: youtube-transcript-api not installed", video_id)
        return None, None

    langs = config.YT_TRANSCRIPT_LANGS or ["de", "en"]
    proxy_mode = "direct"
    proxy_cfg = None
    if config.YT_WEBSHARE_USER and config.YT_WEBSHARE_PASS:
        proxy_mode = "webshare"
        try:
            from youtube_transcript_api.proxies import WebshareProxyConfig  # type: ignore[import-not-found]

            proxy_cfg = WebshareProxyConfig(
                proxy_username=quote(config.YT_WEBSHARE_USER, safe=""),
                proxy_password=quote(config.YT_WEBSHARE_PASS, safe=""),
            )
        except ImportError:
            log.warning("youtube transcript: WebshareProxyConfig unavailable in installed youtube-transcript-api")
    elif config.YT_PROXY_URL:
        proxy_mode = "http_proxy"
        try:
            from youtube_transcript_api.proxies import GenericProxyConfig  # type: ignore[import-not-found]

            proxy_cfg = GenericProxyConfig(http_url=config.YT_PROXY_URL, https_url=config.YT_PROXY_URL)
        except ImportError:
            proxy_cfg = {"http": config.YT_PROXY_URL, "https": config.YT_PROXY_URL}

    try:
        api_cls = yta.YouTubeTranscriptApi
        if hasattr(api_cls, "fetch"):
            inst = api_cls(proxy_config=proxy_cfg) if proxy_cfg is not None and not isinstance(proxy_cfg, dict) else api_cls()
            fetched = inst.fetch(video_id, languages=langs)
            snippets = list(fetched)
            lang_used = getattr(fetched, "language_code", None)
            text = " ".join(str(getattr(s, "text", "") or "").strip() for s in snippets)
        else:
            kw: dict[str, Any] = {"languages": langs}
            if isinstance(proxy_cfg, dict):
                kw["proxies"] = proxy_cfg
            snippets = api_cls.get_transcript(video_id, **kw)
            lang_used = langs[0] if langs else None
            text = " ".join(str((s or {}).get("text") or "").strip() for s in snippets)
        clean = " ".join(text.split())
        if not clean:
            log.info("youtube transcript empty video=%s proxy=%s", video_id, proxy_mode)
            return None, lang_used
        if len(clean) > config.YT_TRANSCRIPT_MAX_CHARS:
            clean = clean[: config.YT_TRANSCRIPT_MAX_CHARS].rsplit(" ", 1)[0] + "…"
        log.info("youtube transcript ok video=%s lang=%s chars=%d proxy=%s", video_id, lang_used or "?", len(clean), proxy_mode)
        return clean, lang_used
    except Exception as e:
        msg = re.sub(r"([a-z][a-z0-9+.-]*://)[^/\s@]+@", r"\1<redacted>@", str(e), flags=re.I)
        for secret in (config.YT_PROXY_URL, config.YT_WEBSHARE_PASS, config.YT_WEBSHARE_USER):
            if secret:
                msg = msg.replace(secret, "<redacted>")
                for part in re.split(r"[#?@/:\s]+", secret):
                    if len(part) >= 4:
                        msg = msg.replace(part, "<redacted>")
        log.warning("youtube transcript failed video=%s proxy=%s err=%s: %s", video_id, proxy_mode, type(e).__name__, msg[:240])
        return None, None


def _yt_existing_urls(feed_id: int | None) -> set[str]:
    if not feed_id:
        return set()
    try:
        with db.get_conn() as conn:
            return {r[0] for r in conn.execute("SELECT url FROM Article WHERE feed_id = ?", (feed_id,)) if r[0]}
    except Exception:
        return set()


def _yt_fetch_entries(
    feed: dict[str, Any], limit: int, should_stop: Callable[[], bool]
) -> tuple[list[dict[str, Any]], dict[str, str]]:
    import feedparser

    parsed = _yt_parse(feed["xml_url"])
    if not parsed:
        raise ValueError(f"unsupported YouTube plugin URL: {feed['xml_url']}")
    kind, id_val, cfg_limit, include_shorts = parsed
    cap = cfg_limit or max(1, min(30, int(limit or 10)))
    atom_url = f"https://www.youtube.com/feeds/videos.xml?{kind}={quote(id_val, safe='')}"
    headers = {"User-Agent": config.USER_AGENT, "Accept": "application/atom+xml, application/xml"}
    with httpx.Client(timeout=_plugin_timeout(), headers=headers) as client:
        r = client.get(atom_url)
        r.raise_for_status()
        parsed_feed = feedparser.parse(r.content)

    existing = _yt_existing_urls(feed.get("id"))
    entries: list[dict[str, Any]] = []
    skipped_shorts = 0
    tr_ok = 0
    tr_fail = 0
    for item in parsed_feed.entries or []:
        if should_stop() or len(entries) >= cap:
            break
        link = str(item.get("link") or "").strip()
        title = str(item.get("title") or "").strip()
        if not link or not title:
            continue
        if not include_shorts and "/shorts/" in link.lower():
            skipped_shorts += 1
            continue
        vid = str(item.get("yt_videoid") or "").strip()
        if not vid:
            qs = parse_qs(urlparse(link).query)
            vid = (qs.get("v") or [""])[0]
        desc = _strip_hn_html(item.get("summary") or item.get("description") or "")
        author = str(item.get("author") or "").strip() or None
        pub = _iso_to_utc_str(item.get("published") or item.get("updated"))
        thumbs = item.get("media_thumbnail") or []
        hero = str(thumbs[0].get("url") or "").strip() if thumbs and isinstance(thumbs[0], dict) else None

        parts = [desc] if desc else []
        if vid and link not in existing:
            tr_text, _ = _yt_fetch_transcript(vid)
            if tr_text:
                tr_ok += 1
                parts.append(f"Transcript:\n{tr_text}")
            else:
                tr_fail += 1
        entries.append({
            "title": title[:240],
            "link": link,
            "author": author,
            "summary": "\n\n".join(p for p in parts if p),
            "published": pub,
            "hero_image": hero or None,
        })
    log.info(
        "youtube poll %s=%s: %d entries (shorts_skipped=%d, transcripts_ok=%d, transcripts_failed=%d)",
        kind, id_val, len(entries), skipped_shorts, tr_ok, tr_fail,
    )
    return entries, {}


register_plugin(IngestPlugin(
    name="youtube",
    label="YouTube",
    matches=lambda u: _yt_parse(u) is not None,
    fetch_entries=_yt_fetch_entries,
    preview_title=lambda u: f"YouTube — {(_yt_parse(u) or ('', '', 0, False))[1]}",
    default_category="Video",
    site_url="https://www.youtube.com",
    fields=(
        {"name": "channel", "label": "Channel / Playlist", "type": "text", "default": "", "placeholder": "@channel or UC…", "title": "YouTube @handle, channel URL, channel ID (UC…), or playlist ID (PL…)"},
        {"name": "limit", "label": "Limit", "type": "number", "default": 10, "min": 1, "max": 30},
        {"name": "shorts", "label": "Shorts", "type": "select", "default": "0", "options": [["0", "Skip Shorts"], ["1", "Include Shorts"]]},
    ),
    build_url=_yt_build_url,
))
