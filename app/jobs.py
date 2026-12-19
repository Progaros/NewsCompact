"""Persistent admin-triggerable jobs registry and status tracking (JobStatus table)."""
from __future__ import annotations

import logging
import re
import threading
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

from . import db, geoip, heads_up, media_analysis, merge, retention, split, tag_merge, translate, worker

log = logging.getLogger("news.jobs")


@dataclass(frozen=True)
class JobDef:
    name: str
    label: str
    description: str
    runner: Callable[[Callable[[str], None]], str]


def _run_pipeline(prog: Callable[[str], None]) -> str:
    prog("Draining pending articles…")
    res = worker.run_pipeline()
    return f"{res.get('processed', 0)} processed, {res.get('failed', 0)} failed"


def _run_merge(prog: Callable[[str], None]) -> str:
    prog("Checking similar stories for duplicates…")
    res = merge.run()
    return f"{res.get('checked', 0)} checked, {res.get('merged', 0)} merged"


def _run_split(prog: Callable[[str], None]) -> str:
    prog("Checking large stories for splits…")
    res = split.run()
    return f"{res.get('checked', 0)} checked, {res.get('split', 0)} split"


def _run_tag_merge(prog: Callable[[str], None]) -> str:
    prog("Scanning tag synonyms…")
    res = tag_merge.run()
    return (f"{res.get('pairs', 0)} pairs ({res.get('approved', 0)} approved, "
            f"{res.get('pending', 0)} pending)")


def _run_media_analysis(prog: Callable[[str], None]) -> str:
    prog("Sampling full-text articles for outlet bias…")
    res = media_analysis.run(respect_budget=False)
    return f"{res.get('analyzed', 0)} articles sampled"


def _run_retention(prog: Callable[[str], None]) -> str:
    prog("Running retention cleanup…")
    res = retention.run()
    return f"{res.get('articles', 0)} articles, {res.get('stories', 0)} stories retired"


def _run_backup(prog: Callable[[str], None]) -> str:
    prog("Creating SQLite VACUUM INTO backup…")
    path = db.backup()
    return f"Backup ready: {path.name}" if path else "Backup skipped (disabled or no DB)"


def _run_heads_up(prog: Callable[[str], None]) -> str:
    prog("Regenerating public heads-up brief…")
    text, _cached = heads_up.brief(force=True, key=heads_up.DEFAULT)
    return "Public brief updated" if text else "No stories available"


def _run_mmdb_update(prog: Callable[[str], None]) -> str:
    res = geoip.update_mmdb(progress_cb=prog)
    return f"Updated MMDB ({res['bytes'] / (1024 * 1024):.1f} MB)"


def _run_translate_backfill(prog: Callable[[str], None]) -> str:
    with db.get_conn() as conn:
        res = translate.backfill_active_stories(conn, limit=50, progress_cb=prog)
    return f"{res['translated']} of {res['checked']} active stories translated"


JOB_DEFS: tuple[JobDef, ...] = (
    JobDef("pipeline", "Article & Story Pipeline", "Drain pending articles through clustering, harness, and Prompt 2.", _run_pipeline),
    JobDef("merge", "Story Merge Pass", "Find and merge duplicate stories using embeddings + LLM verification.", _run_merge),
    JobDef("split", "Story Split Pass", "Split overly broad catch-all stories into coherent sub-stories.", _run_split),
    JobDef("tag_merge", "Tag Synonym Merge", "Discover tag synonym candidates via embeddings + LLM verifier.", _run_tag_merge),
    JobDef("media_analysis", "Outlet Bias Sampling", "Sample unanalyzed full-text articles for Outlets & Bias metrics.", _run_media_analysis),
    JobDef("translate_backfill", "Translation Backfill", "Backfill missing target-language translations for active stories.", _run_translate_backfill),
    JobDef("retention", "Retention Cleanup", "Retire expired stories/articles and archive StorySkeletons.", _run_retention),
    JobDef("backup", "Database Backup", "Create a WAL-safe daily SQLite snapshot in backups/.", _run_backup),
    JobDef("heads_up", "Heads-Up Brief", "Force-regenerate the public Quick Heads Up brief.", _run_heads_up),
    JobDef("mmdb_update", "IPinfo MMDB Update", "Download latest ipinfo_lite.mmdb using IPINFO_TOKEN and swap atomically.", _run_mmdb_update),
)

JOB_BY_NAME: dict[str, JobDef] = {j.name: j for j in JOB_DEFS}

_lock = threading.Lock()
_active: set[str] = set()


def _upsert(job_name: str, *, status: str, progress: str = "", last_error: str = "",
            set_last_run: bool = False) -> None:
    try:
        with db.get_conn() as conn:
            if set_last_run:
                conn.execute(
                    "INSERT INTO JobStatus (job_name, status, progress, last_run_at, last_error, updated_at) "
                    "VALUES (?, ?, ?, datetime('now'), ?, datetime('now')) "
                    "ON CONFLICT (job_name) DO UPDATE SET status = excluded.status, "
                    "progress = excluded.progress, last_run_at = datetime('now'), "
                    "last_error = excluded.last_error, updated_at = datetime('now')",
                    (job_name, status, progress, last_error),
                )
            else:
                conn.execute(
                    "INSERT INTO JobStatus (job_name, status, progress, last_error, updated_at) "
                    "VALUES (?, ?, ?, ?, datetime('now')) "
                    "ON CONFLICT (job_name) DO UPDATE SET status = excluded.status, "
                    "progress = excluded.progress, last_error = excluded.last_error, "
                    "updated_at = datetime('now')",
                    (job_name, status, progress, last_error),
                )
    except Exception:
        log.warning("could not persist job status for %s", job_name)


def list_jobs() -> list[dict[str, Any]]:
    with db.get_conn() as conn:
        rows = {
            r["job_name"]: dict(r)
            for r in conn.execute(
                "SELECT job_name, status, progress, last_run_at, last_error, updated_at FROM JobStatus"
            ).fetchall()
        }
    with _lock:
        active = set(_active)
    out: list[dict[str, Any]] = []
    for j in JOB_DEFS:
        row = rows.get(j.name) or {}
        st = "running" if j.name in active else (row.get("status") or "idle")
        out.append({
            "job_name": j.name,
            "label": j.label,
            "description": j.description,
            "status": st,
            "progress": row.get("progress") or "",
            "last_run_at": row.get("last_run_at"),
            "last_error": row.get("last_error") or "",
            "updated_at": row.get("updated_at"),
        })
    return out


def trigger(job_name: str) -> dict[str, Any]:
    job = JOB_BY_NAME.get(job_name)
    if job is None:
        raise KeyError(f"unknown job: {job_name}")
    with _lock:
        if job_name in _active:
            return {"started": False, "job_name": job_name, "status": "running"}
        _active.add(job_name)
    _upsert(job_name, status="running", progress="Starting…", last_error="")

    def _run() -> None:
        try:
            def prog(msg: str) -> None:
                _upsert(job_name, status="running", progress=msg[:240], last_error="")
            summary = job.runner(prog)
            _upsert(job_name, status="ok", progress=(summary or "Done")[:240],
                    last_error="", set_last_run=True)
        except Exception as e:
            safe_msg = re.sub(r"([?&](?:token|key|api_key|secret)=)[^&\s'\"]+", r"\1<redacted>", str(e).strip(), flags=re.I)
            log.warning("manual job %s failed: %s: %s", job_name, type(e).__name__, safe_msg[:240])
            err = f"{type(e).__name__}: {safe_msg[:240]}"
            _upsert(job_name, status="error", progress="", last_error=err, set_last_run=True)
        finally:
            db.close_thread_conn()
            with _lock:
                _active.discard(job_name)

    threading.Thread(target=_run, name=f"job-{job_name}", daemon=True).start()
    return {"started": True, "job_name": job_name, "status": "running"}
