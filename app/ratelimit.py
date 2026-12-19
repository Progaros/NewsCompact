"""Shared in-memory sliding-window IP rate limiter."""
from __future__ import annotations

import ipaddress
import threading
import time
from collections.abc import Callable


def normalize_ip_key(ip: str) -> str:
    """Group IPv6 clients by /64 subnet so rotating interface IDs share one bucket."""
    try:
        addr = ipaddress.ip_address(ip)
    except ValueError:
        return ip
    if addr.version == 6:
        return str(ipaddress.ip_network(f"{addr}/64", strict=False))
    return str(addr)


class SlidingWindowLimiter:
    """Thread-safe bounded sliding-window rate limiter keyed by IP / subnet."""

    def __init__(
        self,
        *,
        window_s: float,
        max_hits: int,
        max_keys: int = 2048,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self.window_s = window_s
        self.max_hits = max_hits
        self.max_keys = max_keys
        self._clock = clock
        self._buckets: dict[str, list[float]] = {}
        self._lock = threading.Lock()

    def _prune_locked(self, now: float) -> None:
        cutoff = now - self.window_s
        stale = [k for k, ts in self._buckets.items() if not ts or ts[-1] <= cutoff]
        for k in stale:
            del self._buckets[k]

    def allow(self, ip: str, *, window_s: float | None = None, max_hits: int | None = None) -> bool:
        """Record a hit if under the limit and return True; return False when rate-limited."""
        win = self.window_s if window_s is None else window_s
        limit = self.max_hits if max_hits is None else max_hits
        if limit <= 0:
            return True
        key = normalize_ip_key(ip)
        now = self._clock()
        cutoff = now - win
        with self._lock:
            self._prune_locked(now)
            hits = [t for t in self._buckets.get(key, ()) if t > cutoff]
            if len(hits) >= limit:
                self._buckets[key] = hits
                return False
            if key not in self._buckets and len(self._buckets) >= self.max_keys:
                oldest = min(self._buckets, key=lambda k: self._buckets[k][-1])
                del self._buckets[oldest]
            hits.append(now)
            self._buckets[key] = hits
            return True

    def clear(self) -> None:
        with self._lock:
            self._buckets.clear()
