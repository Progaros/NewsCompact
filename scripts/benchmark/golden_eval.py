"""Golden-Eval Suite: objective, tracking-free regression checks for ranking and Prompt 2.

Runs offline by default (no LLM server or production DB needed):
  - ``ranking``: pairwise ordering assertions ("Story A must rank above Story B") on
    ``app.scoring.score_story`` across default and personal views.

With ``--with-llm``, also evaluates live Prompt 2 quality on ``prompt2_checks``:
  - canonical entity extraction (``entities``)
  - source contradiction capture (``disputed_claims``)
  - schema validity and summary constraints

Examples:
    uv run python scripts/benchmark/golden_eval.py
    uv run python scripts/benchmark/golden_eval.py --save golden_baseline.json
    uv run --env-file .env python scripts/benchmark/golden_eval.py --with-llm
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import sys
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from app import config, ollama, scoring, story  # noqa: E402

CASES_PATH = Path(__file__).with_name("golden_eval_cases.json")
BARS = {
    "ranking.pair_acc": 1.0,
    "prompt2.valid": 1.0,
    "prompt2.disputed_acc": 0.80,
    "prompt2.entity_recall": 0.80,
}


def _story_row(spec: dict[str, Any], now: dt.datetime) -> dict[str, Any]:
    ts = (now - dt.timedelta(hours=float(spec.get("age_hours", 1.0)))).strftime("%Y-%m-%d %H:%M:%S")
    return {
        "id": 1,
        "headline": spec["headline"],
        "summary": spec.get("summary", spec["headline"]),
        "tags": json.dumps(spec.get("tags", [])),
        "entities": json.dumps(spec.get("entities", [])),
        "disputed_claims": json.dumps([]),
        "metrics": json.dumps(spec.get("metrics", {})),
        "quality_score": float(spec.get("quality_score", 5.0)),
        "created_at": ts,
        "updated_at": ts,
        "news_at": ts,
        "material_at": ts,
    }


def _dynamics(spec: dict[str, Any]) -> dict[str, float]:
    updates = spec.get("updates") or []
    vel = 0.0
    boost = 0.0
    for u in updates:
        sig = str(int(u.get("sig", 1)))
        age_h = float(u.get("age_hours", 1.0))
        fade = 0.5 ** (age_h / max(0.1, config.VELOCITY_UPDATE_HALF_LIFE_HOURS))
        vel += config.VELOCITY_SIG_WEIGHT.get(sig, 0.0) * fade
        boost = max(boost, config.UPDATE_BOOST * config.BOOST_SIG_WEIGHT.get(sig, 0.0) * fade)
    return {"velocity": vel, "boost": boost}


def _stats(spec: dict[str, Any]) -> dict[str, Any]:
    outlets = int(spec.get("outlets", 1))
    return {
        "feeds": outlets,
        "outlets": outlets,
        "trust": float(spec.get("trust", float(outlets))),
        "quality": float(spec.get("quality_score", 5.0)),
        "heat": 0.0,
    }


def eval_ranking(cases: list[dict[str, Any]]) -> tuple[dict[str, float], list[str]]:
    now = dt.datetime.now(dt.UTC).replace(tzinfo=None)
    passed = 0
    notes: list[str] = []
    for c in cases:
        personal = c.get("view") == "personal"
        prof = {
            "tag_weights": (c.get("profile") or {}).get("tag_weights", {}),
            "inferred_weights": (c.get("profile") or {}).get("inferred_weights", {}),
            "source_weights": {},
            "feed_weights": {},
            "preferences": (c.get("profile") or {}).get("preferences", {}),
        }
        _, hi_score = scoring.score_story(
            _story_row(c["higher"], now), _stats(c["higher"]), prof,
            personal=personal, dynamics=_dynamics(c["higher"]), now=now,
        )
        _, lo_score = scoring.score_story(
            _story_row(c["lower"], now), _stats(c["lower"]), prof,
            personal=personal, dynamics=_dynamics(c["lower"]), now=now,
        )
        if hi_score > lo_score:
            passed += 1
        else:
            notes.append(f"FAIL ranking[{c['id']}]: higher={hi_score:.2f} <= lower={lo_score:.2f} ({c['description']})")
    acc = passed / len(cases) if cases else 1.0
    return {"ranking.pair_acc": acc}, notes


def eval_prompt2(cases: list[dict[str, Any]]) -> tuple[dict[str, float], list[str]]:
    valid = disputed_ok = entity_ok = 0
    notes: list[str] = []
    for c in cases:
        arts = c["articles"]
        system, user = story._build_prompt(None, arts, None, force_full=True)
        try:
            out = ollama.structured(
                story._SCHEMA,
                [{"role": "system", "content": system}, {"role": "user", "content": user}],
                temperature=0.2,
                num_predict=1536,
                prose_fallback=True,
                model=config.STORY_MODEL,
            )
            if not isinstance(out, dict):
                raise ValueError("non-dict output")
            valid += 1
        except Exception as e:  # noqa: BLE001
            notes.append(f"FAIL prompt2[{c['id']}]: {e}")
            continue

        disputed = story.clean_disputed_claims(out.get("disputed_claims"))
        has_disputed = len(disputed) > 0
        if has_disputed == bool(c["expect_disputed"]):
            disputed_ok += 1
        else:
            notes.append(f"FAIL prompt2[{c['id']}]: expected disputed={c['expect_disputed']}, got {disputed!r}")

        ents = {e.casefold() for e in story.clean_entities(out.get("entities"))}
        expected = [e.casefold() for e in c.get("expect_entities_any", [])]
        if not expected or any(any(exp in e or e in exp for e in ents) for exp in expected):
            entity_ok += 1
        else:
            notes.append(f"FAIL prompt2[{c['id']}]: expected any of {expected}, got {sorted(ents)}")

    n = len(cases) or 1
    return {
        "prompt2.valid": valid / n,
        "prompt2.disputed_acc": disputed_ok / n,
        "prompt2.entity_recall": entity_ok / n,
    }, notes


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--with-llm", action="store_true", help="Also run live Prompt 2 checks against STORY_MODEL")
    ap.add_argument("--save", type=Path, help="Save metrics JSON to this path")
    ap.add_argument("--baseline", type=Path, help="Compare metrics against a saved baseline JSON")
    args = ap.parse_args()

    data = json.loads(CASES_PATH.read_text(encoding="utf-8"))
    scores, notes = eval_ranking(data.get("ranking_pairs", []))
    if args.with_llm:
        p2_scores, p2_notes = eval_prompt2(data.get("prompt2_checks", []))
        scores.update(p2_scores)
        notes.extend(p2_notes)

    baseline = json.loads(args.baseline.read_text(encoding="utf-8")) if args.baseline else {}
    failed = False
    for k, val in scores.items():
        bar = BARS.get(k, 0.0)
        status = "PASS" if val >= bar else "FAIL"
        if status == "FAIL":
            failed = True
        delta = f" (vs baseline {baseline[k]:.2f}: {val - baseline[k]:+.2f})" if k in baseline else ""
        print(f"[{status}] {k:24s} = {val:.3f} (bar >= {bar:.2f}){delta}")
    for note in notes:
        print(" ", note)

    if args.save:
        args.save.write_text(json.dumps(scores, indent=2) + "\n", encoding="utf-8")
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
