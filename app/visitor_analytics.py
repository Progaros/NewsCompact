"""Privacy-friendly first-party visitor & interaction analytics (admin dashboard only).

Strictly separate from news ranking and personalization (never read by scoring.py).
Stores only keyed daily-salted session hashes — never raw IP addresses or raw search queries.
"""
from __future__ import annotations

import datetime as dt
import hashlib
import hmac
import ipaddress
import json
import re
import secrets
import threading
import time
from typing import Any

from . import auth, bus, config, db, geoip
from .ratelimit import SlidingWindowLimiter

ALLOWED_EVENTS = frozenset({
    "page_view",
    "story_expand",
    "article_click",
    "story_share",
    "brief_share",
    "chat_open",
    "search",
    "view_toggle",
    "podcast_play",
    "tag_filter",
})

_BOT_RE = re.compile(
    r"bot|crawl|spider|slurp|bingpreview|facebookexternalhit|whatsapp|telegram|"
    r"discordbot|headless|phantom|selenium|playwright|curl|wget|python-requests|httpx|go-http-client|"
    r"uptime|statuscake|zgrab|nikto|nmap|masscan|censys|shodan|ahrefs|semrush|bytespider|dataforseo",
    re.I,
)

_FALLBACK_SALT = secrets.token_bytes(32)


def _salt_key() -> bytes:
    """Stable per-deployment HMAC key (survives restarts so same-day sessions aren't split)."""
    pw = (getattr(config, "AUTH_PASSWORD", "") or "").strip()
    if pw:
        return hashlib.sha256(f"visitor-salt-v1:{pw}".encode()).digest()
    return _FALLBACK_SALT
_RATE_WINDOW_S = 60.0
_RATE_MAX_PER_KEY = 120
_RATE_MAX_PER_IP = 120
_MAX_RATE_BUCKETS = 4000
_PRUNE_INTERVAL_S = 3600.0
_rate_limiter = SlidingWindowLimiter(
    window_s=_RATE_WINDOW_S, max_hits=_RATE_MAX_PER_KEY, max_keys=_MAX_RATE_BUCKETS
)
_rate_buckets = _rate_limiter._buckets  # alias for tests
_rate_lock = threading.Lock()
_last_prune = 0.0
_RETENTION_DAYS = 90


def is_bot(user_agent: str) -> bool:
    return bool(user_agent and _BOT_RE.search(user_agent))


def parse_client(user_agent: str | None) -> str:
    """Parse User-Agent into a compact privacy-friendly label: 'Device · Browser · OS'."""
    ua = (user_agent or "").strip()
    if not ua:
        return ""
    if re.search(r"Edg(?:A|iOS)?/", ua):
        browser = "Edge"
    elif re.search(r"OPR/|Opera", ua):
        browser = "Opera"
    elif "Vivaldi/" in ua:
        browser = "Vivaldi"
    elif "SamsungBrowser/" in ua:
        browser = "Samsung"
    elif re.search(r"(?:Firefox|FxiOS)/", ua):
        browser = "Firefox"
    elif re.search(r"(?:CriOS|Chrome|Chromium)/", ua):
        browser = "Chrome"
    elif "Safari/" in ua:
        browser = "Safari"
    else:
        browser = ""

    if "iPad" in ua:
        os_name = "iPadOS"
    elif "iPhone" in ua or "iPod" in ua:
        os_name = "iOS"
    elif "Android" in ua:
        os_name = "Android"
    elif "Windows" in ua:
        os_name = "Windows"
    elif "Mac OS X" in ua or "Macintosh" in ua:
        os_name = "macOS"
    elif "CrOS" in ua:
        os_name = "ChromeOS"
    elif "Linux" in ua:
        os_name = "Linux"
    else:
        os_name = ""

    if not browser and not os_name:
        return ""

    if "iPad" in ua or "Tablet" in ua or ("Android" in ua and "Mobile" not in ua):
        device = "Tablet"
    elif "Mobile" in ua or "iPhone" in ua or "iPod" in ua or "Android" in ua:
        device = "Mobile"
    else:
        device = "Desktop"

    return " · ".join(p for p in (device, browser or "Other", os_name or "Other") if p)


def mask_ip(ip: str | None) -> str:
    """Anonymize an IP to a coarse network prefix (IPv4 /24, IPv6 /48) for visitor grouping & self-exclusion."""
    raw = (ip or "").strip()
    if not raw:
        return ""
    if "/" in raw:
        try:
            net = ipaddress.ip_network(raw, strict=False)
            raw = str(net.network_address)
        except ValueError:
            return ""
    try:
        addr = ipaddress.ip_address(raw)
    except ValueError:
        return ""
    if isinstance(addr, ipaddress.IPv6Address):
        if addr.ipv4_mapped is not None:
            addr = addr.ipv4_mapped
        else:
            return str(ipaddress.IPv6Network(f"{addr}/48", strict=False))
    return str(ipaddress.IPv4Network(f"{addr}/24", strict=False))


def session_hash(raw_sid: str, ip: str, ua: str) -> str:
    """Daily-rotated keyed hash so sessions can be counted without storing IPs or cross-day tracking."""
    day = dt.datetime.now(dt.UTC).strftime("%Y-%m-%d")
    basis = raw_sid.strip()[:64] if raw_sid and raw_sid.strip() else f"{ip}|{ua[:80]}"
    return hmac.new(_salt_key(), f"{day}:{basis}".encode(), hashlib.sha256).hexdigest()[:16]


def _check_rate(key: str, limit: int = _RATE_MAX_PER_KEY) -> bool:
    _rate_limiter.max_keys = _MAX_RATE_BUCKETS
    return _rate_limiter.allow(key, window_s=_RATE_WINDOW_S, max_hits=limit)


def _clean_page(page: str) -> str:
    p = (page or "/").strip().split("?", 1)[0].split("#", 1)[0][:120]
    if not p.startswith("/"):
        p = "/" + p
    # Collapse share tokens so private tokens never appear in analytics.
    if p.startswith("/p/"):
        return "/p/<token>"
    return p


_FORBIDDEN_META_SUBSTR = ("query", "password", "token", "secret", "email", "text")


def _clean_meta(meta: dict[str, Any] | None) -> str:
    if not isinstance(meta, dict):
        return "{}"
    safe: dict[str, Any] = {}
    for k, v in list(meta.items())[:8]:
        ks = str(k)[:32]
        kl = ks.lower()
        if kl == "q" or any(bad in kl for bad in _FORBIDDEN_META_SUBSTR):
            continue  # never persist raw search queries, emails, or secrets
        if isinstance(v, (int, float, bool)):
            safe[ks] = v
        elif isinstance(v, str):
            safe[ks] = v[:80]
    return json.dumps(safe, ensure_ascii=False)


def record_events(
    events: list[dict[str, Any]],
    *,
    sid: str,
    ip: str,
    ua: str,
    user_id: int | None,
) -> int:
    """Validate and persist a small batch of visitor events. Returns number stored."""
    global _last_prune
    if not events or is_bot(ua):
        return 0
    # Rate-limit by normalized client IP first so rotating client-chosen sid cannot bypass limits.
    ip_key = f"ip:{auth._throttle_ip_key(ip)}"
    if not _check_rate(ip_key, _RATE_MAX_PER_IP):
        return 0
    sh = session_hash(sid, ip, ua)
    if not _check_rate(f"sh:{sh}", _RATE_MAX_PER_KEY):
        return 0
    ip_prefix = mask_ip(ip)
    client_info = parse_client(ua)
    rows = []
    for ev in events[:20]:
        etype = str(ev.get("type") or "").strip()
        if etype not in ALLOWED_EVENTS:
            continue
        page = _clean_page(str(ev.get("page") or "/"))
        target = str(ev.get("target") or "").strip()[:120]
        meta = _clean_meta(ev.get("meta"))
        rows.append((sh, ip_prefix, client_info, user_id, 1 if user_id is not None else 0, etype, page, target, meta))
    if not rows:
        return 0
    now = time.monotonic()
    do_prune = False
    with _rate_lock:
        if now - _last_prune >= _PRUNE_INTERVAL_S:
            _last_prune = now
            do_prune = True
    with db.get_conn() as conn:
        conn.executemany(
            "INSERT INTO VisitorEvent (session_hash, ip_prefix, client_info, user_id, is_signed_in, event_type, page, target, meta) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            rows,
        )
    if do_prune:
        def _bg_prune() -> None:
            try:
                prune(_RETENTION_DAYS)
            except Exception:
                pass
        threading.Thread(target=_bg_prune, daemon=True, name="visitor-prune").start()
    return len(rows)


def prune(days: int = _RETENTION_DAYS) -> int:
    days = max(1, min(365, int(days)))
    cutoff = (dt.datetime.now(dt.UTC).replace(tzinfo=None) - dt.timedelta(days=days)).strftime("%Y-%m-%d %H:%M:%S")
    with db.get_conn() as conn:
        cur = conn.execute("DELETE FROM VisitorEvent WHERE event_at < ?", (cutoff,))
        return cur.rowcount


def admin_summary(
    days: int = 30,
    *,
    exclude_ips: list[str] | None = None,
    exclude_user_id: int | None = None,
    exclude_current_ip: bool = False,
    current_ip: str = "",
) -> dict[str, Any]:
    """Aggregate visitor & interaction metrics for the admin dashboard."""
    days = max(1, min(90, int(days)))
    today = dt.datetime.now(dt.UTC).date()
    start_day = today - dt.timedelta(days=days - 1)
    since = f"{start_day.isoformat()} 00:00:00"
    day_keys = [(start_day + dt.timedelta(days=i)).isoformat() for i in range(days)]

    your_prefix = mask_ip(current_ip)
    ex_set: list[str] = []
    seen_ex: set[str] = set()
    for raw in exclude_ips or []:
        m = mask_ip(raw)
        if m and m not in seen_ex:
            seen_ex.add(m)
            ex_set.append(m)
    if exclude_current_ip and your_prefix and your_prefix not in seen_ex:
        seen_ex.add(your_prefix)
        ex_set.append(your_prefix)

    where_clauses = ["e.event_at >= ?"]
    params: list[Any] = [since]
    if exclude_user_id is not None:
        where_clauses.append("(e.user_id IS NULL OR e.user_id != ?)")
        params.append(int(exclude_user_id))
    if ex_set:
        ph = ",".join("?" * len(ex_set))
        where_clauses.append(f"(e.ip_prefix = '' OR e.ip_prefix NOT IN ({ph}))")
        params.extend(ex_set)
    where_sql = " AND ".join(where_clauses)
    p = tuple(params)

    with db.get_conn() as conn:
        totals_row = conn.execute(
            "SELECT "
            "  COUNT(*) AS total_events, "
            "  SUM(CASE WHEN e.event_type = 'page_view' THEN 1 ELSE 0 END) AS page_views, "
            "  SUM(CASE WHEN e.event_type != 'page_view' THEN 1 ELSE 0 END) AS interactions, "
            "  COUNT(DISTINCT e.session_hash) AS unique_sessions, "
            "  COUNT(DISTINCT CASE WHEN e.is_signed_in = 1 THEN e.session_hash END) AS signed_in_sessions, "
            "  COUNT(DISTINCT CASE WHEN e.user_id IS NOT NULL THEN 'u:' || e.user_id "
            "                      WHEN e.ip_prefix != '' OR e.client_info != '' THEN 'ip:' || e.ip_prefix || '|' || e.client_info "
            "                      ELSE 's:' || e.session_hash END) AS unique_visitors "
            f"FROM VisitorEvent e WHERE {where_sql}",
            p,
        ).fetchone()

        daily_rows = conn.execute(
            "SELECT substr(e.event_at, 1, 10) AS day, "
            "  COUNT(DISTINCT e.session_hash) AS sessions, "
            "  SUM(CASE WHEN e.event_type = 'page_view' THEN 1 ELSE 0 END) AS page_views, "
            "  SUM(CASE WHEN e.event_type != 'page_view' THEN 1 ELSE 0 END) AS interactions "
            f"FROM VisitorEvent e WHERE {where_sql} GROUP BY day",
            p,
        ).fetchall()

        type_rows = conn.execute(
            "SELECT e.event_type, COUNT(*) AS count, COUNT(DISTINCT e.session_hash) AS sessions "
            f"FROM VisitorEvent e WHERE {where_sql} GROUP BY e.event_type ORDER BY count DESC",
            p,
        ).fetchall()

        page_rows = conn.execute(
            "SELECT e.page, COUNT(*) AS views, COUNT(DISTINCT e.session_hash) AS sessions "
            f"FROM VisitorEvent e WHERE {where_sql} AND e.event_type = 'page_view' "
            "GROUP BY e.page ORDER BY views DESC LIMIT 20",
            p,
        ).fetchall()

        story_rows = conn.execute(
            "SELECT CAST(e.target AS INTEGER) AS story_id, s.headline, "
            "  SUM(CASE WHEN e.event_type = 'story_expand' THEN 1 ELSE 0 END) AS expands, "
            "  SUM(CASE WHEN e.event_type = 'article_click' THEN 1 ELSE 0 END) AS clicks, "
            "  SUM(CASE WHEN e.event_type = 'chat_open' THEN 1 ELSE 0 END) AS chats, "
            "  SUM(CASE WHEN e.event_type = 'story_share' THEN 1 ELSE 0 END) AS shares, "
            "  COUNT(*) AS total "
            "FROM VisitorEvent e LEFT JOIN Story s ON s.id = CAST(e.target AS INTEGER) "
            f"WHERE {where_sql} AND e.event_type IN ('story_expand', 'article_click', 'chat_open', 'story_share') "
            "  AND e.target != '' AND e.target NOT GLOB '*[^0-9]*' "
            "GROUP BY story_id ORDER BY total DESC LIMIT 15",
            p,
        ).fetchall()

        visitor_rows = conn.execute(
            "SELECT "
            "  CASE WHEN e.user_id IS NOT NULL THEN 'user:' || e.user_id "
            "       WHEN e.ip_prefix != '' OR e.client_info != '' THEN 'anon:' || e.ip_prefix || '|' || e.client_info "
            "       ELSE 'anon:legacy' END AS vkey, "
            "  e.user_id, u.name AS user_name, COALESCE(u.is_admin, 0) AS is_admin, "
            "  SUBSTR(MAX(CASE WHEN e.ip_prefix != '' THEN e.event_at || '|' || e.ip_prefix ELSE '' END), 21) AS ip_prefix, "
            "  SUBSTR(MAX(CASE WHEN e.client_info != '' THEN e.event_at || '|' || e.client_info ELSE '' END), 21) AS client_info, "
            "  COUNT(DISTINCT e.session_hash) AS sessions, "
            "  COUNT(DISTINCT substr(e.event_at, 1, 10)) AS days_active, "
            "  SUM(CASE WHEN e.event_type = 'page_view' THEN 1 ELSE 0 END) AS page_views, "
            "  SUM(CASE WHEN e.event_type != 'page_view' THEN 1 ELSE 0 END) AS interactions, "
            "  COUNT(*) AS total, "
            "  MAX(e.event_at) AS last_seen "
            "FROM VisitorEvent e LEFT JOIN AppUser u ON u.id = e.user_id "
            f"WHERE {where_sql} "
            "GROUP BY vkey ORDER BY total DESC, last_seen DESC LIMIT 30",
            p,
        ).fetchall()

        hour_rows = conn.execute(
            "SELECT CAST(substr(e.event_at, 12, 2) AS INTEGER) AS hr, COUNT(*) AS count "
            f"FROM VisitorEvent e WHERE {where_sql} GROUP BY hr",
            p,
        ).fetchall()

        live_cutoff = (dt.datetime.now(dt.UTC) - dt.timedelta(minutes=5)).strftime("%Y-%m-%d %H:%M:%S")
        live_row = conn.execute(
            "SELECT COUNT(*) AS recent_events, "
            "  COUNT(DISTINCT e.session_hash) AS active_sessions, "
            "  COUNT(DISTINCT CASE WHEN e.user_id IS NOT NULL THEN 'u:' || e.user_id "
            "                      WHEN e.ip_prefix != '' THEN 'p:' || e.ip_prefix || '|' || e.client_info "
            "                      ELSE 's:' || e.session_hash END) AS active_visitors "
            f"FROM VisitorEvent e WHERE {where_sql} AND e.event_at >= ?",
            (*p, live_cutoff),
        ).fetchone()

    daily_map = {d: {"day": d, "sessions": 0, "page_views": 0, "interactions": 0} for d in day_keys}
    for r in daily_rows:
        if r["day"] in daily_map:
            daily_map[r["day"]] = {
                "day": r["day"],
                "sessions": int(r["sessions"] or 0),
                "page_views": int(r["page_views"] or 0),
                "interactions": int(r["interactions"] or 0),
            }

    hourly = [0] * 24
    for r in hour_rows:
        hr = int(r["hr"] or 0)
        if 0 <= hr < 24:
            hourly[hr] = int(r["count"] or 0)

    uniq = int(totals_row["unique_sessions"] or 0)
    signed = int(totals_row["signed_in_sessions"] or 0)

    visitors = []
    for r in visitor_rows:
        if r["user_id"] is not None:
            kind = "admin" if r["is_admin"] else "user"
            label = r["user_name"] or f"user#{r['user_id']}"
        else:
            kind = "anon"
            label = r["ip_prefix"] or "Anonymous (legacy)"
        ip_pref = r["ip_prefix"] or ""
        geo = geoip.classify_ip(ip_pref) if ip_pref else {"country_code": "", "asn": "", "as_name": "", "label": "", "network_type": ""}
        visitors.append({
            "visitor": label,
            "kind": kind,
            "ip_prefix": ip_pref,
            "network_label": geo["label"],
            "network_type": geo["network_type"],
            "country_code": geo["country_code"],
            "asn": geo["asn"],
            "as_name": geo["as_name"],
            "client_info": r["client_info"] or "",
            "days_active": int(r["days_active"] or 0),
            "sessions": int(r["sessions"] or 0),
            "page_views": int(r["page_views"] or 0),
            "interactions": int(r["interactions"] or 0),
            "total": int(r["total"] or 0),
            "last_seen": r["last_seen"] or "",
            "is_live": bool(r["last_seen"] and r["last_seen"] >= live_cutoff),
        })

    return {
        "days": days,
        "your_ip_prefix": your_prefix,
        "live": {
            "window_minutes": 5,
            "active_visitors": int(live_row["active_visitors"] or 0),
            "active_sessions": int(live_row["active_sessions"] or 0),
            "recent_events": int(live_row["recent_events"] or 0),
            "sse_tabs": bus.subscriber_count(),
        },
        "filters": {
            "exclude_me": exclude_user_id is not None or exclude_current_ip,
            "exclude_ips": ex_set,
        },
        "totals": {
            "total_events": int(totals_row["total_events"] or 0),
            "page_views": int(totals_row["page_views"] or 0),
            "interactions": int(totals_row["interactions"] or 0),
            "unique_sessions": uniq,
            "unique_visitors": int(totals_row["unique_visitors"] or 0),
            "signed_in_sessions": signed,
            "signed_in_pct": round(100.0 * signed / uniq, 1) if uniq else 0.0,
        },
        "daily_series": [daily_map[d] for d in day_keys],
        "by_visitor": visitors,
        "by_event_type": [
            {"event_type": r["event_type"], "count": int(r["count"]), "sessions": int(r["sessions"])}
            for r in type_rows
        ],
        "top_pages": [
            {"page": r["page"], "views": int(r["views"]), "sessions": int(r["sessions"])}
            for r in page_rows
        ],
        "top_stories": [
            {
                "story_id": int(r["story_id"]),
                "headline": r["headline"] or f"Story #{r['story_id']}",
                "expands": int(r["expands"] or 0),
                "clicks": int(r["clicks"] or 0),
                "chats": int(r["chats"] or 0),
                "shares": int(r["shares"] or 0),
                "total": int(r["total"] or 0),
            }
            for r in story_rows
        ],
        "hourly_utc": hourly,
    }
