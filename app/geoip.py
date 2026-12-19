"""Local IP classification via IPinfo Lite MMDB (maxminddb) + custom CIDR rules.

- Never makes per-IP online API calls.
- Uses ``maxminddb`` (generic MMDB reader for IPinfo's flat schema: ``country_code``,
  ``asn``, ``as_name``) when installed, with a compact pure-Python MMDB v2 fallback.
- Recognizes private/CGNAT/loopback networks locally and applies admin-defined
  CIDR-to-label rules from ``config.CIDR_LABELS`` (System tab).
- Supports manual atomic MMDB download using ``IPINFO_TOKEN`` from ``.env``.
"""
from __future__ import annotations

import ipaddress
import logging
import os
import stat
import struct
import tempfile
import threading
from collections.abc import Callable
from pathlib import Path
from typing import Any

import httpx

from . import config

log = logging.getLogger("news.geoip")

try:
    import maxminddb  # type: ignore[import-not-found]
except ImportError:  # pragma: no cover - fallback active when maxminddb wheel isn't installed
    maxminddb = None

_MMDB_META_MARKER = b"\xab\xcd\xefMaxMind.com"

_BUILTIN_PRIVATE_NETWORKS: tuple[tuple[ipaddress.IPv4Network | ipaddress.IPv6Network, str], ...] = (
    (ipaddress.ip_network("127.0.0.0/8"), "Loopback"),
    (ipaddress.ip_network("::1/128"), "Loopback"),
    (ipaddress.ip_network("10.0.0.0/8"), "Private (10/8)"),
    (ipaddress.ip_network("172.16.0.0/12"), "Private (172.16/12)"),
    (ipaddress.ip_network("192.168.0.0/16"), "Private (192.168/16)"),
    (ipaddress.ip_network("100.64.0.0/10"), "CGNAT / VPN (100.64/10)"),
    (ipaddress.ip_network("169.254.0.0/16"), "Link-Local"),
    (ipaddress.ip_network("fc00::/7"), "Private IPv6 (ULA)"),
    (ipaddress.ip_network("fe80::/10"), "Link-Local IPv6"),
)


class _PureMmdbReader:
    """Minimal read-only MaxMind DB v2 reader (fallback when ``maxminddb`` is absent)."""

    def __init__(self, path: Path) -> None:
        self._buf = path.read_bytes()
        idx = self._buf.rfind(_MMDB_META_MARKER)
        if idx < 0:
            raise ValueError("not a valid MaxMind DB file")
        meta, _ = self._decode(idx + len(_MMDB_META_MARKER), idx + len(_MMDB_META_MARKER))
        if not isinstance(meta, dict):
            raise ValueError("invalid MMDB metadata")
        self._node_count = int(meta["node_count"])
        self._record_size = int(meta["record_size"])
        self._ip_version = int(meta.get("ip_version", 6))
        self._node_byte_size = (self._record_size * 2) // 8
        self._search_tree_size = self._node_count * self._node_byte_size
        self._data_section_start = self._search_tree_size + 16
        self._ipv4_start = self._find_ipv4_start() if self._ip_version == 6 else 0

    def close(self) -> None:
        self._buf = b""

    def _read_node(self, node: int, bit: int) -> int:
        base = node * self._node_byte_size
        rs = self._record_size
        if rs == 24:
            off = base + (bit * 3)
            return (self._buf[off] << 16) | (self._buf[off + 1] << 8) | self._buf[off + 2]
        if rs == 28:
            mid = self._buf[base + 3]
            if bit == 0:
                return ((mid >> 4) << 24) | (self._buf[base] << 16) | (self._buf[base + 1] << 8) | self._buf[base + 2]
            return ((mid & 0x0F) << 24) | (self._buf[base + 4] << 16) | (self._buf[base + 5] << 8) | self._buf[base + 6]
        if rs == 32:
            off = base + (bit * 4)
            return int.from_bytes(self._buf[off : off + 4], "big")
        raise ValueError(f"unsupported record size: {rs}")

    def _find_ipv4_start(self) -> int:
        node = 0
        for _ in range(96):
            if node >= self._node_count:
                break
            node = self._read_node(node, 0)
        return node

    def get(self, ip_str: str) -> dict[str, Any] | None:
        addr = ipaddress.ip_address(ip_str)
        if addr.version == 4 and self._ip_version == 6:
            node = self._ipv4_start
            bits = int(addr)
            bit_count = 32
        elif addr.version == 4:
            node = 0
            bits = int(addr)
            bit_count = 32
        elif self._ip_version == 6:
            node = 0
            bits = int(addr)
            bit_count = 128
        else:
            return None
        for i in range(bit_count - 1, -1, -1):
            if node >= self._node_count:
                break
            node = self._read_node(node, (bits >> i) & 1)
        if node == self._node_count:
            return None
        if node > self._node_count:
            offset = (node - self._node_count) - 16 + self._data_section_start
            val, _ = self._decode(offset, self._data_section_start)
            return val if isinstance(val, dict) else None
        return None

    def _decode(self, offset: int, base: int) -> tuple[Any, int]:
        ctrl = self._buf[offset]
        offset += 1
        dtype = ctrl >> 5
        if dtype == 1:  # pointer
            size = (ctrl >> 3) & 0x03
            v = ctrl & 0x07
            if size == 0:
                ptr = ((v << 8) | self._buf[offset])
                offset += 1
            elif size == 1:
                ptr = ((v << 16) | int.from_bytes(self._buf[offset : offset + 2], "big")) + 2048
                offset += 2
            elif size == 2:
                ptr = ((v << 24) | int.from_bytes(self._buf[offset : offset + 3], "big")) + 526336
                offset += 3
            else:
                ptr = int.from_bytes(self._buf[offset : offset + 4], "big")
                offset += 4
            val, _ = self._decode(base + ptr, base)
            return val, offset
        if dtype == 0:  # extended type
            dtype = self._buf[offset] + 7
            offset += 1
        size = ctrl & 0x1F
        if size == 29:
            size = 29 + self._buf[offset]
            offset += 1
        elif size == 30:
            size = 285 + int.from_bytes(self._buf[offset : offset + 2], "big")
            offset += 2
        elif size == 31:
            size = 65821 + int.from_bytes(self._buf[offset : offset + 3], "big")
            offset += 3
        if dtype == 2:  # utf8_string
            return self._buf[offset : offset + size].decode("utf-8", errors="replace"), offset + size
        if dtype == 3:  # double
            return struct.unpack(">d", self._buf[offset : offset + 8])[0], offset + 8
        if dtype == 4:  # bytes
            return self._buf[offset : offset + size], offset + size
        if dtype in (5, 6, 9, 10):  # uint16/32/64/128
            return int.from_bytes(self._buf[offset : offset + size], "big"), offset + size
        if dtype == 7:  # map
            out: dict[str, Any] = {}
            for _ in range(size):
                k, offset = self._decode(offset, base)
                v, offset = self._decode(offset, base)
                out[str(k)] = v
            return out, offset
        if dtype == 8:  # int32
            return int.from_bytes(self._buf[offset : offset + size], "big", signed=True), offset + size
        if dtype == 11:  # array
            arr = []
            for _ in range(size):
                v, offset = self._decode(offset, base)
                arr.append(v)
            return arr, offset
        if dtype == 14:  # boolean
            return bool(size), offset
        if dtype == 15:  # float
            return struct.unpack(">f", self._buf[offset : offset + 4])[0], offset + 4
        return None, offset + size


_reader_lock = threading.Lock()
_reader: Any = None
_reader_meta: tuple[Path, float, int] | None = None


def _open_reader(path: Path) -> Any:
    if maxminddb is not None:
        return maxminddb.open_database(str(path))
    return _PureMmdbReader(path)


def _get_reader() -> Any | None:
    global _reader, _reader_meta
    path = Path(config.IPINFO_MMDB_PATH)
    try:
        st = path.stat()
    except OSError:
        with _reader_lock:
            if _reader is not None:
                try:
                    _reader.close()
                except Exception:
                    pass
                _reader = None
                _reader_meta = None
        return None
    sig = (path, st.st_mtime, st.st_size)
    with _reader_lock:
        if _reader is not None and _reader_meta == sig:
            return _reader
        if _reader is not None:
            try:
                _reader.close()
            except Exception:
                pass
            _reader = None
        try:
            _reader = _open_reader(path)
            _reader_meta = sig
        except Exception as e:
            log.warning("could not open MMDB %s: %s", path, e)
            _reader = None
            _reader_meta = None
        return _reader


def close_reader() -> None:
    global _reader, _reader_meta
    with _reader_lock:
        if _reader is not None:
            try:
                _reader.close()
            except Exception:
                pass
            _reader = None
            _reader_meta = None


def _extract_ip(ip_or_prefix: str) -> ipaddress.IPv4Address | ipaddress.IPv6Address | None:
    raw = (ip_or_prefix or "").strip()
    if not raw:
        return None
    try:
        if "/" in raw:
            return ipaddress.ip_network(raw, strict=False).network_address
        return ipaddress.ip_address(raw)
    except ValueError:
        return None


def classify_ip(ip_or_prefix: str) -> dict[str, str]:
    """Classify an IP or anonymized CIDR prefix into ``{country_code, asn, as_name, label, network_type}``."""
    empty = {"country_code": "", "asn": "", "as_name": "", "label": "", "network_type": ""}
    addr = _extract_ip(ip_or_prefix)
    if addr is None:
        return empty

    # 1) Custom admin CIDR-to-label rules take top priority (most specific prefix wins).
    best_custom: tuple[int, str] | None = None
    for rule in config.CIDR_LABELS or []:
        try:
            net = ipaddress.ip_network(rule["cidr"], strict=False)
            if addr.version == net.version and addr in net:
                if best_custom is None or net.prefixlen > best_custom[0]:
                    best_custom = (net.prefixlen, str(rule["label"]))
        except (ValueError, KeyError, TypeError):
            continue
    if best_custom is not None:
        return {
            "country_code": "",
            "asn": "",
            "as_name": "",
            "label": best_custom[1],
            "network_type": "custom",
        }

    # 2) Built-in private / loopback / CGNAT recognition (no MMDB needed).
    for net, lbl in _BUILTIN_PRIVATE_NETWORKS:
        if addr.version == net.version and addr in net:
            return {
                "country_code": "",
                "asn": "",
                "as_name": "",
                "label": lbl,
                "network_type": "private",
            }

    # 3) Local IPinfo Lite MMDB lookup (flat schema: country_code, asn, as_name).
    reader = _get_reader()
    if reader is None:
        return empty
    try:
        rec = reader.get(str(addr))
    except Exception:
        return empty
    if not isinstance(rec, dict):
        return empty
    cc = str(rec.get("country_code") or "").strip().upper()
    asn = str(rec.get("asn") or "").strip()
    as_name = str(rec.get("as_name") or "").strip()
    parts = [p for p in (cc, as_name or asn) if p]
    return {
        "country_code": cc,
        "asn": asn,
        "as_name": as_name,
        "label": " · ".join(parts),
        "network_type": "public" if parts else "",
    }


_update_lock = threading.Lock()


def mmdb_status() -> dict[str, Any]:
    path = Path(config.IPINFO_MMDB_PATH)
    try:
        st = path.stat()
        exists = stat.S_ISREG(st.st_mode)
    except OSError:
        st = None
        exists = False
    return {
        "path": str(path),
        "present": exists,
        "size_bytes": st.st_size if (st and exists) else 0,
        "modified_at": int(st.st_mtime) if (st and exists) else None,
        "token_configured": bool(config.IPINFO_TOKEN),
        "reader_backend": "maxminddb" if maxminddb is not None else "pure-python",
    }


def update_mmdb(progress_cb: Callable[[str], None] | None = None) -> dict[str, Any]:
    """Download ``ipinfo_lite.mmdb`` using ``IPINFO_TOKEN`` and atomically swap it via ``os.replace``."""
    token = (config.IPINFO_TOKEN or "").strip()
    if not token:
        raise RuntimeError("IPINFO_TOKEN is not configured in .env")
    dest = Path(config.IPINFO_MMDB_PATH)
    dest.parent.mkdir(parents=True, exist_ok=True)
    url = f"https://ipinfo.io/data/ipinfo_lite.mmdb?token={token}"
    with _update_lock:
        fd, tmp_name = tempfile.mkstemp(prefix=f".{dest.name}.tmp.", dir=dest.parent)
        os.close(fd)
        tmp = Path(tmp_name)
        if progress_cb:
            progress_cb("Downloading ipinfo_lite.mmdb…")
        total = 0
        try:
            with httpx.Client(follow_redirects=True, timeout=180.0) as client:
                with client.stream("GET", url) as resp:
                    resp.raise_for_status()
                    with open(tmp, "wb") as fh:
                        for chunk in resp.iter_bytes(chunk_size=1024 * 128):
                            fh.write(chunk)
                            total += len(chunk)
            if progress_cb:
                progress_cb(f"Validating MMDB ({total / (1024 * 1024):.1f} MB)…")
            # Validate that the downloaded file is a readable MMDB before replacing.
            probe = _open_reader(tmp)
            try:
                probe.get("1.1.1.1")
            finally:
                probe.close()
            close_reader()
            os.replace(tmp, dest)
        except httpx.HTTPStatusError as e:
            tmp.unlink(missing_ok=True)
            raise RuntimeError(f"MMDB download failed (HTTP {e.response.status_code})") from None
        except httpx.HTTPError as e:
            tmp.unlink(missing_ok=True)
            raise RuntimeError(f"MMDB download failed ({type(e).__name__})") from None
        except Exception:
            tmp.unlink(missing_ok=True)
            raise
    if progress_cb:
        progress_cb(f"Updated ({total / (1024 * 1024):.1f} MB)")
    return {"bytes": total, "path": str(dest)}
