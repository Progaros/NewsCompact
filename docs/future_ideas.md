# Future Ideas


## Implemented (2026-12-11)
- **Follow a story / AI alert** (`app/watches.py`, `app/routes/watches.py`): per-user watches on a
  `story_id`, canonical `entity`, or natural-language `condition` with two-phase evaluation
  (cheap ID/entity/cosine pre-filter → LLM check only when a condition is set) and deduplicated
  `ntfy` push notifications (`Watch` / `WatchAlert`).
- **Long-term use of downloaded / generated data** (`app/retention.py`, `app/story.py`): two-tier
  retention archives compact `StorySkeleton` rows (headline, summary, entities, compacted update
  timeline, centroid vector) for `NEWS_RETENTION_SKELETON_DAYS` (default 365 d) when raw articles
  expire after `NEWS_RETENTION_DAYS`, and injects retrieval-bounded historical context into Prompt 2.
- **Prompt 2 Coalescing** (`app/pipeline.py`, `app/story.py`): multiple articles joining an existing
  story in one pipeline batch are synthesized in a single Prompt 2 rewrite (`NEWS_STORY_COALESCE_ENABLED`).
- **Source fidelity, contradictions & entities** (`app/story.py`, `app/stories.py`, `app/schema.sql`):
  Prompt 2 extracts canonical `entities` (indexed in `StorySearch` FTS5), `disputed_claims`, and
  `primary_source`, distinguishing confirmed facts from single-source claims.
- **Interactive GPU fast-lane** (`app/ollama.py`, `app/pipeline.py`): background pipeline LLM calls
  yield to active user chat/brief requests (`interactive_lane` / `yield_for_interactive`).
- **Golden-Eval suite** (`scripts/benchmark/golden_eval.py`, `golden_eval_cases.json`): deterministic
  pairwise ranking assertions and optional live Prompt 2 entity/contradiction checks.
- **Periodic full re-synthesis checkpoints** (`app/story.py`, `NEWS_STORY_RESYNTH_EVERY`): after
  `STORY_RESYNTH_EVERY` incremental Prompt 2 updates, the next update re-synthesizes from a bounded,
  diverse set of high-trust source articles (preserving the earliest anchor and newest arrivals) to
  prevent incremental "telephone-game" summary drift.
- **Feed-health & clustering-drift detection** (`app/health.py`, `GET /api/health/drift`,
  `PipelineDriftStats`): monitors per-feed extraction degradation (broken/empty/thin shares, fetch
  failures, stale polling, dead-letter spikes) and daily clustering drift ratios (merge rate, split
  rate, resynth checkpoints), surfaced in `/analytics#articles` and `/api/health`.

## Deferred: would trade data or quality for speed (decided 2026-10-14)
Only revisit with measurements showing nothing relevant is lost.
- **Lazy Prompt 2** for single-article stories with `quality <= 3` (~28 % of Prompt 2 GPU time):
  such stories would show raw titles and could hide relevant single-source news.
- **Freshness window on pending articles** (e.g. 48 h): re-enabled feeds would lose their backlog.
- **Near-duplicate verifier bypass** (sim ≥ 0.93) and **anchor cap** on 60–100+ article stories:
  both change clustering decisions.
- **Harness batching** (several articles per call): changes quality scores.
- **Feedback normalization by $1/\sqrt{\text{tags}}$ + tag-weight decay**: changes the ranking of
  existing profiles; needs an A/B on real votes first.
- **Per-account login lockout** (lets anyone lock a user out) and **share-link auto-expiry**
  (breaks links people rely on; links can now be revoked instead).
