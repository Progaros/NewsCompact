"""3-tier system configuration: Code-Default < Env-Variable < Admin DB-Override.

Only explicitly whitelisted, non-sensitive settings are exposed here. Secrets
(API keys, tokens, passwords) remain strictly in environment variables and
can never be read or modified via the System settings API.
"""
from __future__ import annotations

import ipaddress
import json
import os
import re
import sqlite3
from dataclasses import dataclass
from typing import Any

from . import config

_CSS_WIDTH_RE = re.compile(r"^(?:100%|[5-9]\d\dpx|[1-3]\d{3}px|[5-9]\d%)$")
_LANG_CODE_RE = re.compile(r"^[a-z]{2,3}$")


@dataclass(frozen=True)
class SettingSpec:
    key: str
    group: str
    label: str
    description: str
    kind: str  # "int" | "float" | "bool" | "str" | "list" | "cidr_labels"
    env_var: str
    code_default: Any
    min_val: float | None = None
    max_val: float | None = None
    step: float | None = None
    options: tuple[str, ...] = ()
    aliases: tuple[str, ...] = ()
    env_aliases: tuple[str, ...] = ()


SPECS: tuple[SettingSpec, ...] = (
    # --- UI & Layout ---
    SettingSpec(
        key="UI_MAX_WIDTH", group="ui", label="Container max width",
        description="Maximum width of main page containers (prose summaries stay ~65–75ch).",
        kind="str", env_var="NEWS_UI_MAX_WIDTH", code_default="1440px",
        options=("1200px", "1440px", "1680px", "100%"),
    ),
    SettingSpec(
        key="DEFAULT_THEME", group="ui", label="Default visual theme",
        description="Theme used for new visitors before they choose their own.",
        kind="str", env_var="NEWS_DEFAULT_THEME", code_default="nordic-slate",
        options=config.VALID_THEMES,
    ),
    SettingSpec(
        key="DEFAULT_TINT", group="ui", label="Default color tone",
        description="Color tint used for new visitors before they choose their own.",
        kind="str", env_var="NEWS_DEFAULT_TINT", code_default="default",
        options=config.VALID_TINTS,
    ),
    # --- Language & Translation ---
    SettingSpec(
        key="USER_LANGUAGE", group="language", label="Default server language",
        description="Server-wide default language for UI, heads-up briefs, and new users (empty = browser language).",
        kind="str", env_var="NEWS_USER_LANGUAGE", code_default="",
        options=("", "de", "en"),
    ),
    SettingSpec(
        key="TRANSLATION_ENABLED", group="language", label="Enable eager translations",
        description="Automatically translate new/updated story summaries into target languages.",
        kind="bool", env_var="NEWS_TRANSLATION_ENABLED", code_default=True,
    ),
    SettingSpec(
        key="TRANSLATION_TARGETS", group="language", label="Translation target languages",
        description="Comma-separated ISO language codes generated eagerly (e.g. de,en).",
        kind="list", env_var="NEWS_TRANSLATION_TARGETS", code_default=["de", "en"],
    ),
    SettingSpec(
        key="STORY_LANG_REWRITE_SHARE", group="language", label="Language rewrite share",
        description="Minimum fraction of articles in another language required to rewrite a story (0.5–1.0).",
        kind="float", env_var="NEWS_STORY_LANG_REWRITE_SHARE", code_default=0.65,
        min_val=0.5, max_val=1.0, step=0.05,
    ),
    SettingSpec(
        key="STORY_LANG_REWRITE_LEAD", group="language", label="Language rewrite lead",
        description="Minimum article-count lead (+N articles) over the current language before rewriting.",
        kind="int", env_var="NEWS_STORY_LANG_REWRITE_LEAD", code_default=2,
        min_val=1, max_val=20, step=1,
    ),
    # --- Pipeline & Scheduling ---
    SettingSpec(
        key="WORKER_INTERVAL_SECONDS", group="pipeline", label="Worker interval (seconds)",
        description="Seconds between RSS ingest cycles.",
        kind="int", env_var="NEWS_WORKER_INTERVAL", code_default=300,
        min_val=30, max_val=3600, step=30,
    ),
    SettingSpec(
        key="PIPELINE_BATCH", group="pipeline", label="Pipeline batch size",
        description="Maximum pending articles processed per batch.",
        kind="int", env_var="NEWS_PIPELINE_BATCH", code_default=50,
        min_val=5, max_val=200, step=5,
    ),
    SettingSpec(
        key="CLUSTER_VERIFY_MAX_CANDIDATES", group="pipeline", label="Clustering verify candidates",
        description="Max candidate stories verified by LLM per article (lower = faster queue).",
        kind="int", env_var="NEWS_CLUSTER_VERIFY_MAX_CANDIDATES", code_default=3,
        min_val=1, max_val=6, step=1,
    ),
    SettingSpec(
        key="STORY_COALESCE_ENABLED", group="pipeline", label="Coalesce story rewrites",
        description="Combine multiple joining articles in a batch into a single Prompt 2 rewrite.",
        kind="bool", env_var="NEWS_STORY_COALESCE_ENABLED", code_default=True,
    ),
    SettingSpec(
        key="STORY_RESYNTH_EVERY", group="pipeline", label="Full re-synthesis interval",
        description="Re-synthesize story from source articles every N incremental updates (0 = off).",
        kind="int", env_var="NEWS_STORY_RESYNTH_EVERY", code_default=6,
        min_val=0, max_val=30, step=1,
    ),
    SettingSpec(
        key="MERGE_ENABLED", group="pipeline", label="Enable story merge pass",
        description="Re-check similar stories and merge verified duplicates.",
        kind="bool", env_var="NEWS_MERGE_ENABLED", code_default=True,
    ),
    SettingSpec(
        key="SPLIT_ENABLED", group="pipeline", label="Enable story split pass",
        description="Split overly broad catch-all stories into coherent sub-stories.",
        kind="bool", env_var="NEWS_SPLIT_ENABLED", code_default=True,
    ),
    SettingSpec(
        key="TAG_MERGE_ENABLED", group="pipeline", label="Enable tag synonym pass",
        description="Periodically discover tag synonyms via embeddings + LLM.",
        kind="bool", env_var="NEWS_TAG_MERGE_ENABLED", code_default=True,
    ),
    SettingSpec(
        key="MEDIA_ANALYSIS_ENABLED", group="pipeline", label="Enable outlet bias sampling",
        description="Sample full-text articles for Outlets & Bias analytics during idle cycles.",
        kind="bool", env_var="NEWS_MEDIA_ANALYSIS_ENABLED", code_default=True,
    ),
    SettingSpec(
        key="MEDIA_ANALYSIS_MAX_PER_RUN", group="pipeline", label="Bias samples per cycle",
        description="Max articles sampled per idle pipeline cycle.",
        kind="int", env_var="NEWS_MEDIA_ANALYSIS_MAX_PER_RUN", code_default=5,
        min_val=1, max_val=25, step=1,
    ),
    SettingSpec(
        key="MEDIA_ANALYSIS_MAX_LLM_SHARE", group="pipeline", label="Bias max 7d LLM token share",
        description="Cap 7-day LLM token share spent on bias analysis (0 = unlimited, e.g. 0.10 = 10%).",
        kind="float", env_var="NEWS_MEDIA_ANALYSIS_MAX_LLM_SHARE", code_default=0.0,
        min_val=0.0, max_val=0.5, step=0.02,
    ),
    # --- Retention & Long-Term Memory ---
    SettingSpec(
        key="RETENTION_DAYS", group="retention", label="Story & article retention (days)",
        description="Delete stories without updates and raw articles older than this many days (0 = keep forever). Votes and StorySkeletons survive.",
        kind="float", env_var="NEWS_RETENTION_DAYS", code_default=30.0,
        min_val=0.0, max_val=3650.0, step=1.0,
    ),
    SettingSpec(
        key="RETENTION_SKELETON_DAYS", group="retention", label="Long-term memory / StorySkeleton (days)",
        description="Keep compact StorySkeleton summaries & embeddings for this many days so Prompt 2 remembers recurring multi-month topics (0 = off).",
        kind="float", env_var="NEWS_RETENTION_SKELETON_DAYS", code_default=365.0,
        min_val=0.0, max_val=3650.0, step=1.0,
    ),
    SettingSpec(
        key="RETENTION_INTERVAL_HOURS", group="retention", label="Retention cleanup interval (hours)",
        description="How often the background worker runs the automatic retention cleanup job.",
        kind="float", env_var="NEWS_RETENTION_INTERVAL_HOURS", code_default=1.0,
        min_val=0.25, max_val=168.0, step=0.25,
    ),
    # --- Ranking Dials ---
    SettingSpec(
        key="STORY_ACTIVE_DAYS", group="ranking", label="Active feed window (days)",
        description="Stories without news for this many days move to the archive.",
        kind="float", env_var="NEWS_STORY_ACTIVE_DAYS", code_default=7.0,
        min_val=1.0, max_val=30.0, step=1.0,
    ),
    SettingSpec(
        key="W_PUB_QUALITY", group="ranking", label="Weight: Quality",
        description="Public score weight for median source quality.",
        kind="float", env_var="NEWS_W_PUB_QUALITY", code_default=0.30,
        min_val=0.0, max_val=1.0, step=0.02,
    ),
    SettingSpec(
        key="W_PUB_COVERAGE", group="ranking", label="Weight: Coverage",
        description="Public score weight for distinct outlet coverage.",
        kind="float", env_var="NEWS_W_PUB_COVERAGE", code_default=0.22,
        min_val=0.0, max_val=1.0, step=0.02,
    ),
    SettingSpec(
        key="W_PUB_URGENCY", group="ranking", label="Weight: Urgency",
        description="Public score weight for urgency level.",
        kind="float", env_var="NEWS_W_PUB_URGENCY", code_default=0.16,
        min_val=0.0, max_val=1.0, step=0.02,
    ),
    SettingSpec(
        key="W_PUB_IMPACT", group="ranking", label="Weight: Impact",
        description="Public score weight for impact scale.",
        kind="float", env_var="NEWS_W_PUB_IMPACT", code_default=0.12,
        min_val=0.0, max_val=1.0, step=0.02,
    ),
    SettingSpec(
        key="W_PUB_VELOCITY", group="ranking", label="Weight: Velocity",
        description="Public score weight for update velocity.",
        kind="float", env_var="NEWS_W_PUB_VELOCITY", code_default=0.12,
        min_val=0.0, max_val=1.0, step=0.02,
    ),
    SettingSpec(
        key="W_PUB_STATUS", group="ranking", label="Weight: Status",
        description="Public score weight for story status (Breaking/Ongoing/Resolved).",
        kind="float", env_var="NEWS_W_PUB_STATUS", code_default=0.08,
        min_val=0.0, max_val=1.0, step=0.02,
    ),
    SettingSpec(
        key="W_AFFINITY", group="ranking", label="Personal weight: Tag affinity",
        description="Boost/penalty from explicit and learned tag weights in 'For you'.",
        kind="float", env_var="NEWS_W_AFFINITY", code_default=0.20,
        min_val=0.0, max_val=0.6, step=0.02,
    ),
    SettingSpec(
        key="W_SEMANTIC", group="ranking", label="Personal weight: Semantic match",
        description="Boost/penalty from semantic profile matching in 'For you' (0 = off).",
        kind="float", env_var="NEWS_W_SEMANTIC", code_default=0.15,
        min_val=0.0, max_val=0.6, step=0.02,
    ),
    SettingSpec(
        key="W_GEO", group="ranking", label="Personal weight: Geography",
        description="Boost for local city/country/region relevance.",
        kind="float", env_var="NEWS_W_GEO", code_default=0.08,
        min_val=0.0, max_val=0.4, step=0.02,
    ),
    SettingSpec(
        key="DIVERSITY_LAMBDA", group="ranking", label="Diversity MMR lambda",
        description="Trade-off between relevance (1.0) and topic variety (0.5) in top stories.",
        kind="float", env_var="NEWS_DIVERSITY_LAMBDA", code_default=0.82,
        min_val=0.5, max_val=1.0, step=0.02,
    ),
    SettingSpec(
        key="DIVERSITY_OUTLET_DECAY", group="ranking", label="Same-outlet decay",
        description="Multiplier per repeated single-outlet story in the top feed.",
        kind="float", env_var="NEWS_DIVERSITY_OUTLET_DECAY", code_default=0.82,
        min_val=0.5, max_val=1.0, step=0.02,
    ),
    # --- Chat ---
    SettingSpec(
        key="CHAT_STORY_MAX_ARTICLES", group="chat", label="Chat max article links",
        description="Maximum article titles/URLs included in the story chat system prompt.",
        kind="int", env_var="NEWS_CHAT_STORY_MAX_ARTICLES", code_default=15,
        min_val=3, max_val=50, step=1,
    ),
    SettingSpec(
        key="CHAT_TEMPERATURE", group="chat", label="Chat temperature",
        description="Sampling temperature for story chat answers.",
        kind="float", env_var="NEWS_CHAT_TEMPERATURE", code_default=0.3,
        min_val=0.0, max_val=1.5, step=0.05,
    ),
    # --- TTS Voices ---
    SettingSpec(
        key="TTS_VOICE_SOLO", group="tts", label="Solo speaker voice",
        description="Selected TTS voice for single-speaker podcasts.",
        kind="str", env_var="NEWS_TTS_VOICE_SOLO", code_default="",
    ),
    SettingSpec(
        key="TTS_VOICE_HOST1", group="tts", label="Podcast speaker 1",
        description="Selected TTS voice for Host 1 in dialogue podcasts.",
        kind="str", env_var="NEWS_TTS_VOICE_HOST1", code_default="",
        aliases=("MAGPIE_VOICE_HOST1",), env_aliases=("NEWS_MAGPIE_VOICE_HOST1",),
    ),
    SettingSpec(
        key="TTS_VOICE_HOST2", group="tts", label="Podcast speaker 2",
        description="Selected TTS voice for Host 2 in dialogue podcasts.",
        kind="str", env_var="NEWS_TTS_VOICE_HOST2", code_default="",
        aliases=("MAGPIE_VOICE_HOST2",), env_aliases=("NEWS_MAGPIE_VOICE_HOST2",),
    ),
    # --- Network / IP Classification ---
    SettingSpec(
        key="CIDR_LABELS", group="network", label="Custom CIDR network labels",
        description="Map private/internal IP ranges (CIDR) to human-readable labels in Visitor Analytics.",
        kind="cidr_labels", env_var="", code_default=[],
    ),
)

SPEC_BY_KEY: dict[str, SettingSpec] = {s.key: s for s in SPECS}


def _env_value(spec: SettingSpec) -> tuple[bool, Any]:
    """Return ``(is_set_in_env, parsed_value)`` for ``spec``."""
    names = tuple(n for n in (spec.env_var, *spec.env_aliases) if n)
    if not names:
        return False, spec.code_default
    raw = None
    for name in names:
        v = os.getenv(name)
        if v is not None and v != "":
            raw = v
            break
    if raw is None:
        return False, spec.code_default
    try:
        return True, _coerce(spec, raw)
    except ValueError:
        return False, spec.code_default


def _coerce(spec: SettingSpec, raw: Any) -> Any:
    if spec.kind == "bool":
        if isinstance(raw, bool):
            return raw
        if isinstance(raw, (int, float)):
            return bool(raw)
        s = str(raw).strip().lower()
        if s in ("1", "true", "yes", "on"):
            return True
        if s in ("0", "false", "no", "off"):
            return False
        raise ValueError(f"invalid boolean for {spec.key}")
    if spec.kind == "int":
        val = int(float(raw))
        if spec.min_val is not None and val < spec.min_val:
            raise ValueError(f"{spec.key} must be >= {int(spec.min_val)}")
        if spec.max_val is not None and val > spec.max_val:
            raise ValueError(f"{spec.key} must be <= {int(spec.max_val)}")
        return val
    if spec.kind == "float":
        val = float(raw)
        if spec.min_val is not None and val < spec.min_val:
            raise ValueError(f"{spec.key} must be >= {spec.min_val}")
        if spec.max_val is not None and val > spec.max_val:
            raise ValueError(f"{spec.key} must be <= {spec.max_val}")
        return round(val, 4)
    if spec.kind == "list":
        if isinstance(raw, list):
            items = [str(x).strip().lower() for x in raw if str(x).strip()]
        else:
            items = [p.strip().lower() for p in str(raw).split(",") if p.strip()]
        if spec.key == "TRANSLATION_TARGETS":
            items = [x for x in dict.fromkeys(items) if _LANG_CODE_RE.match(x)]
            if not items:
                raise ValueError("at least one valid 2-3 letter language code is required")
        return items
    if spec.kind == "cidr_labels":
        if isinstance(raw, str):
            raw = json.loads(raw) if raw.strip() else []
        if not isinstance(raw, list):
            raise ValueError("CIDR_LABELS must be a list of {cidr, label}")
        out: list[dict[str, str]] = []
        for entry in raw[:100]:
            if not isinstance(entry, dict):
                continue
            cidr = str(entry.get("cidr") or "").strip()
            label = str(entry.get("label") or "").strip()[:60]
            if not cidr or not label:
                continue
            # Validate CIDR syntax strictly.
            net = ipaddress.ip_network(cidr, strict=False)
            out.append({"cidr": str(net), "label": label})
        return out
    # kind == "str"
    val = str(raw).strip()
    if spec.key == "UI_MAX_WIDTH":
        if not _CSS_WIDTH_RE.match(val):
            raise ValueError("UI_MAX_WIDTH must be like 1200px, 1440px, 1680px, or 100%")
    elif spec.key == "DEFAULT_THEME":
        if val not in config.VALID_THEMES:
            raise ValueError(f"DEFAULT_THEME must be one of {', '.join(config.VALID_THEMES)}")
    elif spec.key == "DEFAULT_TINT":
        if val not in config.VALID_TINTS:
            raise ValueError(f"DEFAULT_TINT must be one of {', '.join(config.VALID_TINTS)}")
    elif len(val) > 120:
        raise ValueError(f"{spec.key} too long")
    return val


def _apply_to_config(spec: SettingSpec, value: Any) -> None:
    setattr(config, spec.key, value)
    for alias in spec.aliases:
        setattr(config, alias, value)


def load_db_overrides(conn: sqlite3.Connection) -> dict[str, Any]:
    rows = conn.execute("SELECT key, value FROM SystemSetting").fetchall()
    out: dict[str, Any] = {}
    for row in rows:
        spec = SPEC_BY_KEY.get(row["key"])
        if spec is None:
            continue
        try:
            parsed = json.loads(row["value"])
            out[spec.key] = _coerce(spec, parsed)
        except (ValueError, TypeError):
            continue
    return out


def apply_overrides(conn: sqlite3.Connection) -> None:
    """Resolve Code < Env < DB for every whitelisted setting and update ``app.config``."""
    db_vals = load_db_overrides(conn)
    for spec in SPECS:
        if spec.key in db_vals:
            val = db_vals[spec.key]
        else:
            is_env, env_val = _env_value(spec)
            val = env_val if is_env else spec.code_default
        _apply_to_config(spec, val)


def get_all(conn: sqlite3.Connection) -> list[dict[str, Any]]:
    """Return every configurable setting with its effective value and active tier."""
    db_vals = load_db_overrides(conn)
    items: list[dict[str, Any]] = []
    for spec in SPECS:
        is_env, env_val = _env_value(spec)
        if spec.key in db_vals:
            effective = db_vals[spec.key]
            source = "db"
        elif is_env:
            effective = env_val
            source = "env"
        else:
            effective = spec.code_default
            source = "default"
        items.append({
            "key": spec.key,
            "group": spec.group,
            "label": spec.label,
            "description": spec.description,
            "kind": spec.kind,
            "value": effective,
            "source": source,
            "code_default": spec.code_default,
            "env_var": spec.env_var,
            "env_value": env_val if is_env else None,
            "min": spec.min_val,
            "max": spec.max_val,
            "step": spec.step,
            "options": list(spec.options),
        })
    return items


def set_many(conn: sqlite3.Connection, updates: dict[str, Any]) -> list[dict[str, Any]]:
    """Validate and persist DB overrides for whitelisted keys atomically, then apply to ``app.config``."""
    validated: list[tuple[str, str]] = []
    for key, raw in updates.items():
        spec = SPEC_BY_KEY.get(key)
        if spec is None:
            raise ValueError(f"unknown or non-configurable setting: {key}")
        val = _coerce(spec, raw)
        validated.append((key, json.dumps(val, ensure_ascii=False)))
    for key, encoded in validated:
        conn.execute(
            "INSERT INTO SystemSetting (key, value, updated_at) VALUES (?, ?, datetime('now')) "
            "ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
            (key, encoded),
        )
    apply_overrides(conn)
    return get_all(conn)


def reset_key(conn: sqlite3.Connection, key: str) -> list[dict[str, Any]]:
    if key not in SPEC_BY_KEY:
        raise ValueError(f"unknown or non-configurable setting: {key}")
    conn.execute("DELETE FROM SystemSetting WHERE key = ?", (key,))
    apply_overrides(conn)
    return get_all(conn)


def reset_all(conn: sqlite3.Connection) -> list[dict[str, Any]]:
    conn.execute("DELETE FROM SystemSetting")
    apply_overrides(conn)
    return get_all(conn)
