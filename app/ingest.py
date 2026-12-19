"""RSS ingestion: concurrent feed fetch, full-text extraction, dedup by URL.

Bodies are normalized by content_quality.clean_body. Full-text extraction
(trafilatura precision → trafilatura recall → BeautifulSoup) only runs for enabled feeds whose
cleaned description is shorter than EXTRACT_MIN_DESC_WORDS and whose link is
an HTML page worth fetching. Disabled feeds still store rows so their volume
stats stay live, but skip the page fetch.
"""
from __future__ import annotations

import concurrent.futures
import datetime as dt
import email.utils
import ipaddress
import json
import logging
import re
import socket
import threading
import urllib.request
from collections.abc import Callable
from contextlib import nullcontext
from typing import Any
from urllib.parse import urlsplit

import feedparser
import httpcore
import httpx

from . import config, content_quality, db, dedup, ingest_plugins

log = logging.getLogger("news.ingest")
# trafilatura logs empty/non-HTML pages at ERROR; ingest handles fallbacks and logs at DEBUG.
logging.getLogger("trafilatura").setLevel(logging.CRITICAL)

_client: httpx.Client | None = None
_client_lock = threading.Lock()


def http() -> httpx.Client:
    """Shared pooled client for feeds (thread-safe); article pages use ``page_http``."""
    with _client_lock:
        return _http_unlocked()


def _http_unlocked() -> httpx.Client:
    global _client
    if _client is None:
        _client = httpx.Client(
            timeout=config.FETCH_TIMEOUT,
            follow_redirects=False,
            headers={"User-Agent": config.USER_AGENT},
            limits=httpx.Limits(max_connections=config.FETCH_CONCURRENCY * 2),
        )
    return _client


def is_http_url(url: str | None) -> bool:
    return bool(url) and url.lower().startswith(("http://", "https://"))


def _is_global(addr: str) -> bool:
    return ipaddress.ip_address(addr.split("%", maxsplit=1)[0]).is_global


def is_public_url(url: str) -> bool:
    """http(s) URL whose host resolves only to global addresses (no LAN, loopback, metadata)."""
    if not is_http_url(url):
        return False
    try:
        host = httpx.URL(url).host
        infos = socket.getaddrinfo(host, None)
    except (httpx.InvalidURL, OSError, UnicodeError):
        return False
    return bool(infos) and all(_is_global(info[4][0]) for info in infos)


class _PublicOnlyBackend(httpcore.SyncBackend):
    """Resolves the host itself, refuses non-global answers and connects to the vetted address.

    Closes the DNS-rebinding gap between ``is_public_url`` and the connect (a second lookup
    could return a LAN address). TLS still verifies the certificate against the hostname.
    """

    def connect_tcp(self, host: str, port: int, timeout: float | None = None,
                    local_address: str | None = None, socket_options: Any = None) -> httpcore.NetworkStream:
        try:
            infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
        except OSError as e:
            raise httpcore.ConnectError(str(e)) from e
        addrs = list(dict.fromkeys(info[4][0] for info in infos))
        if not addrs or not all(_is_global(a) for a in addrs):
            raise httpcore.ConnectError(f"{host} resolves to a non-public address")
        error: Exception | None = None
        for addr in addrs:
            try:
                return super().connect_tcp(addr, port, timeout, local_address, socket_options)
            except httpcore.ConnectError as e:
                error = e
        raise error  # type: ignore[misc]


class _PinnedTransport(httpx.HTTPTransport):
    def __init__(self, **kwargs: Any):
        super().__init__(**kwargs)
        if not hasattr(self._pool, "_network_backend"):  # fail closed if httpx internals change
            raise RuntimeError("httpx transport has no pluggable network backend")
        self._pool._network_backend = _PublicOnlyBackend()


_page_client: httpx.Client | None = None


def page_http() -> httpx.Client:
    """Client for untrusted article/search-result pages: connects only to vetted public addresses.

    Behind an environment proxy the proxy connects (and resolves), so the shared client is
    used and only the ``is_public_url`` pre-check applies.
    """
    global _page_client
    with _client_lock:
        if _page_client is None:
            if urllib.request.getproxies():
                _page_client = _http_unlocked()
            else:
                _page_client = httpx.Client(
                    transport=_PinnedTransport(limits=httpx.Limits(max_connections=config.FETCH_CONCURRENCY * 2)),
                    timeout=config.FETCH_TIMEOUT,
                    headers={"User-Agent": config.USER_AGENT},
                    trust_env=False,
                )
        return _page_client


# Pages with no extractable article text (media, JS apps, bot walls).
_NO_FETCH_HOSTS = ("reddit.com", "redd.it", "youtube.com", "youtu.be", "x.com", "twitter.com",
                   "instagram.com", "tiktok.com", "imgur.com")


_ingest_executor: concurrent.futures.ThreadPoolExecutor | None = None
_ingest_executor_workers: int = 0
_ingest_executor_lock = threading.Lock()


def _get_ingest_executor() -> concurrent.futures.ThreadPoolExecutor:
    global _ingest_executor, _ingest_executor_workers
    workers = max(1, int(config.FETCH_CONCURRENCY))
    with _ingest_executor_lock:
        if _ingest_executor is None or _ingest_executor_workers != workers:
            old = _ingest_executor
            _ingest_executor = concurrent.futures.ThreadPoolExecutor(
                max_workers=workers, thread_name_prefix="ingest",
            )
            _ingest_executor_workers = workers
            if old is not None:
                old.shutdown(wait=False)
        return _ingest_executor


def close_clients() -> None:
    """Close pooled HTTP clients and the ingest thread pool on shutdown."""
    global _client, _page_client, _ingest_executor, _ingest_executor_workers
    with _ingest_executor_lock:
        ex, _ingest_executor, _ingest_executor_workers = _ingest_executor, None, 0
    if ex is not None:
        ex.shutdown(wait=False)
    with _client_lock:
        c, pc = _client, _page_client
        _client = _page_client = None
    for client in {x for x in (c, pc) if x is not None}:
        try:
            client.close()
        except Exception:
            pass


def _worth_fetching(url: str | None) -> bool:
    if not is_http_url(url):
        return False
    try:
        host = (httpx.URL(url).host or "").lower()
    except httpx.InvalidURL:
        return False
    return not any(host == h or host.endswith("." + h) for h in _NO_FETCH_HOSTS)


_MAX_PAGE_BYTES = 5 * 1024 * 1024  # a stray video/image link must not be read into memory
_MAX_REDIRECTS = 5


def _read_capped(r: httpx.Response) -> bytes | None:
    """The decoded body of a streamed response, or None once it exceeds _MAX_PAGE_BYTES."""
    try:
        if int(r.headers.get("content-length") or 0) > _MAX_PAGE_BYTES:
            return None
    except ValueError:
        pass
    body = bytearray()
    for chunk in r.iter_bytes():
        body += chunk
        if len(body) > _MAX_PAGE_BYTES:
            return None
    return bytes(body)


def fetch_page_text(url: str) -> str:
    """Fetch an article page and extract its text ("" for non-HTML, oversized or non-public targets).

    Article links come from feed content (anyone can post a link on a subscribed
    subreddit), so every hop must resolve to a public address — otherwise LAN
    pages could be fetched and end up in public story summaries.
    """
    for _ in range(_MAX_REDIRECTS + 1):
        if not is_public_url(url):
            log.info("skip page fetch for non-public URL %s", url)
            return ""
        with page_http().stream("GET", url, follow_redirects=False) as r:
            if r.is_redirect:
                url = str(r.next_request.url) if r.next_request else ""
                continue
            r.raise_for_status()
            if "html" not in r.headers.get("content-type", "html").lower():
                return ""
            body = _read_capped(r)
            if body is None:
                return ""
            html = body.decode(r.encoding or "utf-8", errors="replace")
        return extract_content(html, url)
    return ""


def fetch(url: str, etag: str | None = None, last_modified: str | None = None) -> httpx.Response:
    headers = {}
    # Validators a server sent with non-ASCII bytes can't be sent back (httpx encodes headers as ASCII).
    if etag and etag.isascii():
        headers["If-None-Match"] = etag
    if last_modified and last_modified.isascii():
        headers["If-Modified-Since"] = last_modified
    try:
        return _fetch(url, headers)
    except httpx.HTTPStatusError as e:
        # Bot walls answer the browser UA with a 403 (Wikimedia) or a 302 without Location (FAZ)
        # but serve an identifiable feed reader.
        if (e.response.status_code not in (301, 302, 303, 307, 308, 403)
                or e.request.headers.get("User-Agent") == config.FEED_USER_AGENT):
            raise
        return _fetch(url, {**headers, "User-Agent": config.FEED_USER_AGENT})


def _is_allowed_local_feed_host(url: str) -> bool:
    """True only when ``url``'s host is explicitly listed in ``config.LOCAL_FEED_HOSTS``."""
    if not config.LOCAL_FEED_HOSTS or not is_http_url(url):
        return False
    try:
        host = (httpx.URL(url).host or "").lower()
    except httpx.InvalidURL:
        return False
    return bool(host) and any(host == h.lower() for h in config.LOCAL_FEED_HOSTS)


def _fetch(url: str, headers: dict[str, str]) -> httpx.Response:
    cur = url
    for _ in range(_MAX_REDIRECTS + 1):
        if not is_http_url(cur):
            raise ValueError(f"blocked non-http URL: {cur}")
        local_allowed = _is_allowed_local_feed_host(cur)
        if not local_allowed and not is_public_url(cur):
            raise ValueError(f"blocked non-public feed URL: {cur}")
        client = http() if local_allowed else page_http()
        with client.stream("GET", cur, headers=headers, follow_redirects=False) as r:
            if r.status_code != 304 and r.is_redirect:
                if r.next_request is None:
                    r.raise_for_status()
                nxt = str(r.next_request.url)
                if not is_http_url(nxt) or (not _is_allowed_local_feed_host(nxt) and not is_public_url(nxt)):
                    raise ValueError(f"blocked redirect to non-public URL: {nxt}")
                cur = nxt
                continue
            body = b""
            if r.status_code != 304:
                r.raise_for_status()
                body = _read_capped(r)
                if body is None:
                    raise ValueError("feed response exceeds size limit")
            # The body is already decoded: drop the headers that described the wire encoding. Raw bytes,
            # because a decoded non-ASCII value (a "‚" in Permissions-Policy) can't be re-encoded.
            kept = [(k, v) for k, v in r.headers.raw
                    if k.lower() not in (b"content-encoding", b"content-length", b"transfer-encoding")]
            return httpx.Response(r.status_code, headers=kept, content=body, request=r.request)
    raise ValueError("too many redirects")


# --- text extraction -------------------------------------------------------
def is_link_list(text: str) -> bool:
    """Mostly bullet lines: a related-articles widget, not the article (identical on every page)."""
    lines = [ln for ln in text.splitlines() if ln.strip()]
    bullets = sum(ln.lstrip().startswith(("- ", "* ", "• ")) for ln in lines)
    return bullets >= 5 and bullets * 2 >= len(lines)


def _usable(text: str | None) -> bool:
    return bool(text) and len(text.split()) >= config.EXTRACT_MIN_DESC_WORDS and not is_link_list(text)


def extract_content(html: str, url: str) -> str:
    """Best-effort article text via the extraction fallback chain ("" if nothing usable)."""
    if not html or not html.strip():
        return ""
    try:
        from trafilatura import extract

        for opts in ({"favor_precision": True}, {"favor_recall": True}):
            text = extract(html, url=url, no_fallback=False, **opts)
            if _usable(text):
                return text.strip()
    except Exception as e:
        log.debug("trafilatura failed for %s: %s", url, e)
    try:
        from bs4 import BeautifulSoup

        soup = BeautifulSoup(html, "html.parser")
        for tag in soup(["script", "style", "nav", "aside", "form", "header", "footer"]):
            tag.decompose()
        container = soup.find("article") or soup.find("main") or soup
        paras = (p.get_text(" ", strip=True) for p in container.find_all("p"))
        text = "\n".join(p for p in paras if len(p.split()) >= 25)
        if not text and container is not soup:
            paras = (p.get_text(" ", strip=True) for p in soup.find_all("p"))
            text = "\n".join(p for p in paras if len(p.split()) >= 25)
        return text
    except Exception as e:
        log.debug("bs4 failed for %s: %s", url, e)
    return ""


def _strip_html(text: str) -> str:
    if "<" not in text or ">" not in text:
        return text
    try:
        from bs4 import BeautifulSoup

        return BeautifulSoup(text, "html.parser").get_text(" ", strip=True)
    except Exception:
        return re.sub(r"<[^>]+>", " ", text)


def _entry_description(entry: Any) -> str:
    """Longest of description and ``<content:encoded>`` (often the full article behind a teaser)."""
    texts = [_strip_html(entry.get("description") or entry.get("summary") or "").strip()]
    texts += [_strip_html(c.get("value") or "").strip() for c in entry.get("content") or []]
    return max(texts, key=lambda t: len(t.split()))


def _published_utc(entry: Any) -> str | None:
    """Entry date normalized to naive UTC (feeds mix +0000/+0200/... offsets)."""
    parsed = entry.get("published_parsed") or entry.get("updated_parsed")
    if parsed:  # feedparser already converted to UTC
        return dt.datetime(*parsed[:6]).strftime("%Y-%m-%d %H:%M:%S")
    raw = entry.get("published") or entry.get("updated")
    if not raw:
        return None
    try:
        d = email.utils.parsedate_to_datetime(raw)
    except (TypeError, ValueError):
        return None
    if d.tzinfo is not None:
        d = d.astimezone(dt.UTC).replace(tzinfo=None)
    return d.strftime("%Y-%m-%d %H:%M:%S")


def _retention_cutoff() -> str | None:
    if config.RETENTION_DAYS <= 0:
        return None
    cutoff = dt.datetime.now(dt.UTC) - dt.timedelta(days=config.RETENTION_DAYS)
    return cutoff.strftime("%Y-%m-%d %H:%M:%S")


_REDDIT_THREAD_RE = re.compile(
    r"https?://(?:www\.|old\.|new\.|np\.)?reddit\.com/r/[A-Za-z0-9_]+/comments/[A-Za-z0-9]+(?:/[^\s\"'<>)]*)?"
)


def _discussion_url(entry: Any, link: str | None) -> str | None:
    """Extract an optional community/discussion URL (RSS <comments>, aggregator <guid>, or Reddit permalink)."""
    comments = (entry.get("comments") or "").strip()
    if comments and comments != link and is_http_url(comments):
        return comments
    gid = (entry.get("id") or "").strip()
    if gid and gid != link and is_http_url(gid):
        low = gid.lower()
        if "reddit.com/" in low or "news.ycombinator.com/item" in low or "lobste.rs/s/" in low:
            return gid
    raw_parts = [entry.get("description") or "", entry.get("summary") or ""]
    raw_parts += [c.get("value") or "" for c in entry.get("content") or [] if isinstance(c, dict)]
    for blob in raw_parts:
        m = _REDDIT_THREAD_RE.search(blob)
        if m and m.group(0) != link:
            return m.group(0)
    return None


def _hero_image(entry: Any) -> str | None:
    for enc in entry.get("enclosures") or []:
        url = enc.get("url") or enc.get("href")
        if is_http_url(url) and (enc.get("type") or "image").startswith("image"):
            return url
    return None


# --- feeds -----------------------------------------------------------------
def ingest_feed(feed: dict[str, Any], should_stop: Callable[[], bool] = lambda: False) -> int:
    """Fetch one feed (RSS/Atom or registered source plugin) and store new entries."""
    if should_stop():
        return 0
    plugin = ingest_plugins.match_plugin(feed["xml_url"])
    resp_headers: dict[str, str] = {}
    entries: list[dict[str, Any]] = []
    not_modified = False
    try:
        if plugin is not None:
            entries, resp_headers = plugin.fetch_entries(feed, config.MAX_ITEMS_PER_FEED, should_stop)
        else:
            r = fetch(feed["xml_url"], feed.get("etag"), feed.get("last_modified"))
            resp_headers = {
                "etag": r.headers.get("ETag") or "",
                "last_modified": r.headers.get("Last-Modified") or "",
            }
            if r.status_code == 304:
                not_modified = True
            else:
                parsed = feedparser.parse(r.content, resolve_relative_uris=False, sanitize_html=False)
                entries = [
                    {
                        "title": (e.get("title") or "").strip(),
                        "link": (e.get("link") or "").strip() or None,
                        "discussion_url": _discussion_url(e, (e.get("link") or "").strip() or None),
                        "author": e.get("author"),
                        "summary": _entry_description(e),
                        "published": _published_utc(e),
                        "hero_image": _hero_image(e),
                    }
                    for e in parsed.entries[: config.MAX_ITEMS_PER_FEED]
                ]
    except Exception as e:
        error = str(e)
        if isinstance(e, httpx.HTTPStatusError) and e.response.status_code == 403:
            error = "HTTP 403: publisher refused the feed reader. Check the RSS URL and publisher access requirements."
        log.warning("feed fetch error %s: %s", feed["xml_url"], error)
        failures = (feed.get("fetch_failures") or 0) + 1
        # Steeper backoff for persistent 403/404/410, DNS, or blocked-URL failures so dead feeds don't stall every cycle.
        err_low = error.lower()
        persistent = (
            "http 403" in err_low or "http 404" in err_low or "http 410" in err_low
            or "blocked non-public" in err_low or "no address associated" in err_low
            or "name or service not known" in err_low
        )
        base_wait = max(config.WORKER_INTERVAL_SECONDS, 1800) if persistent else config.WORKER_INTERVAL_SECONDS
        wait = min(base_wait * 2 ** (failures - 1), config.FEED_BACKOFF_MAX_HOURS * 3600)
        with db.get_conn() as conn:
            conn.execute("UPDATE Feed SET last_error = ?, fetch_failures = ?, next_fetch_at = datetime('now', ?) "
                         "WHERE id = ?", (error[:300], failures, f"+{int(wait)} seconds", feed["id"]))
        return 0

    new = 0
    too_old = _retention_cutoff()
    if not not_modified:
        # Batch-prefetch already-known URLs (Article + ArticleTombstone) in one DB round trip.
        candidate_links = list({
            (e.get("link") or "").strip() for e in entries if (e.get("link") or "").strip()
        })
        known_urls: set[str] = set()
        if candidate_links:
            with db.get_conn() as conn:
                lj = json.dumps(candidate_links)
                known_urls = {
                    row[0] for row in conn.execute(
                        "SELECT url FROM Article WHERE url IN (SELECT value FROM json_each(?)) "
                        "UNION "
                        "SELECT url FROM ArticleTombstone WHERE url IN (SELECT value FROM json_each(?))",
                        (lj, lj),
                    )
                }
        for entry in entries:
            if should_stop():
                return new  # Feed row (ETag) untouched: the rest comes with the next run
            link = (entry.get("link") or "").strip() or None
            title = (entry.get("title") or "").strip()
            if not link and not title:
                continue
            if link and link in known_urls:
                continue
            published = entry.get("published")
            if published and too_old and published < too_old:
                continue  # would be deleted by retention right away
            ukey, tkey = dedup.url_key(link), dedup.title_key(title)
            with db.get_conn() as conn:
                original = dedup.find_original(conn, ukey, tkey)
            if link:
                known_urls.add(link)
            # Fetch full-text page outside any DB connection so network I/O never holds SQLite.
            content = content_quality.clean_body(entry.get("summary") or "")
            post, comments = content_quality.split_post(content)
            satire = content_quality.is_satire(link, title, content)
            if (not satire and feed["enabled"] and original is None and _worth_fetching(link)
                    and len(post.split()) < config.EXTRACT_MIN_DESC_WORDS):
                try:
                    page = content_quality.clean_body(fetch_page_text(link))
                    if page:
                        content = f"{page}\n\n{comments}" if comments else page
                        satire = content_quality.is_satire(link, title, content)
                except Exception as e:
                    log.debug("page fetch failed %s: %s", link, e)
            cclass = "satire" if satire else content_quality.classify(content)
            raw_disc = (entry.get("discussion_url") or "").strip()
            disc_url = raw_disc if (raw_disc and raw_disc != link and is_http_url(raw_disc)) else None
            with db.get_conn() as conn:
                cur = conn.execute(
                    "INSERT OR IGNORE INTO Article (feed_id, title, url, discussion_url, author, content_raw, "
                    "content_class, hero_image_url, published_date, created_at, url_key, title_key, "
                    "duplicate_of) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    (feed["id"], title, link, disc_url, entry.get("author"), content,
                     cclass, entry.get("hero_image"),
                     published, db.utcnow(), ukey, tkey, original),
                )
                new += cur.rowcount
                if cur.rowcount and original is None:
                    # Feeds are fetched concurrently: another feed may have stored the same copy meanwhile.
                    first = dedup.find_original(conn, ukey, tkey)
                    if first is not None and first != cur.lastrowid:
                        conn.execute("UPDATE Article SET duplicate_of = ? WHERE id = ?", (first, cur.lastrowid))

    with db.get_conn() as conn:
        conn.execute(
            "UPDATE Feed SET last_fetched_at = ?, etag = ?, last_modified = ?, last_error = NULL, "
            "fetch_failures = 0, next_fetch_at = NULL WHERE id = ?",
            (db.utcnow(), resp_headers.get("etag") or feed.get("etag"),
             resp_headers.get("last_modified") or feed.get("last_modified"), feed["id"]),
        )
    return new


def ingest_all(on_new: Callable[[], None] | None = None,
               should_stop: Callable[[], bool] = lambda: False) -> int:
    """Fetch all enabled feeds concurrently (failing ones wait out their backoff); ``on_new``
    fires whenever a feed stored new articles. ``should_stop`` ends the run early: the process
    can't exit before the pool's queued feeds are done. Disabled feeds are not fetched at all."""
    with db.get_conn() as conn:
        sql = ("SELECT * FROM Feed WHERE enabled = 1 "
               "AND (next_fetch_at IS NULL OR next_fetch_at <= datetime('now')) ORDER BY id")
        if config.MAX_FEEDS_PER_RUN > 0:
            sql += f" LIMIT {int(config.MAX_FEEDS_PER_RUN)}"
        feeds = [dict(r) for r in conn.execute(sql)]

    per_host = config.FETCH_PER_HOST_CONCURRENCY
    host_sems: dict[str, threading.Semaphore] = {}
    if per_host > 0:
        for f in feeds:
            host = (urlsplit(f["xml_url"]).hostname or "").lower()
            if host and host not in host_sems:
                host_sems[host] = threading.Semaphore(per_host)

    def _run_feed(f: dict[str, Any]) -> int:
        host = (urlsplit(f["xml_url"]).hostname or "").lower()
        sem = host_sems.get(host)
        with (sem if sem is not None else nullcontext()):
            return ingest_feed(f, should_stop)

    total = 0
    ex = _get_ingest_executor()
    futures = {ex.submit(_run_feed, f): f for f in feeds}
    for fut in concurrent.futures.as_completed(futures):
        try:
            n = fut.result()
        except Exception as e:
            log.warning("ingest error for %s: %s", futures[fut]["title"], e)
            continue
        total += n
        if n and on_new:
            on_new()
    return total
