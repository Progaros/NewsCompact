# Future Ideas

## Planned / Research
- **YouTube & Video Transcripts**: YouTube channels expose native Atom feeds
  (`https://www.youtube.com/feeds/videos.xml?channel_id=...`), and full text can be fetched via
  `youtube-transcript-api` or `yt-dlp`. Note: Google frequently blocks both `yt-dlp` and
  Innertube/transcript endpoints behind VPN or datacenter IPs, so this needs either a non-VPN
  egress route or an external transcript worker.
- **External Podcast Ingest via STT**: Podcast RSS feeds provide `<enclosure url="...mp3">`,
  but audio decoding/STT (`faster-whisper` / `whisper.cpp`) should run off-box (not on the news
  server host) and include a topic-segmentation pass before Prompt 2, since 30–90 min episodes
  typically span 5–15 distinct news stories.
- **3rd-Party Social / Newsletter Bridges**: Self-hosted **RSSHub** or **RSS-Bridge** can convert
  X/Twitter, Telegram, Instagram, and newsletters into standard RSS feeds without adding fragile
  scrapers to `app/ingest.py`.


## Implemented (2026-12-17)
- **3-tier System Configuration & Auto-Save UI** (`app/sysconfig.py`, `app/frontend/settings.js`):
  Admin-only **System** tab (`Code-Default < Env < DB-Override`) with per-setting and global Reset
  (secrets stay strictly in `.env`), container max-width presets (`1200px`–`100%` + custom, prose
  kept at `72ch`), field-level auto-save with single-slot 6s hover-pausable Undo toast, modal
  confirmations for complex deletes, 4 subtle theme tint swatches, merged Profile/Account, and
  responsive mobile tables across the entire app (verified 0px overflow at 390px).
- **Majority-Language Rewrite, Eager Translations & Full DE/EN UI** (`app/translate.py`,
  `app/harness.py`, `app/story.py`, `app/frontend/common.js`): `Article.language` extracted at zero
  extra LLM cost; Prompt 2 writes in the articles' main language; stories with ≤ 50 articles rewrite
  when another language reaches `65%` share and `+2` lead (using `_select_resynth_articles`);
  `effective_source_lang` verifies actual text language so mislabeled/mixed stories never skip
  targets; missing and stale (`updated_at < Story.updated_at`) target languages (`de,en`) are
  translated eagerly (`role="translation"` in Analytics), indexed into `StorySearch` FTS5,
  backfillable via `translate_backfill`, and overlaid consistently across stories, `related`,
  `/s/{id}`, `/api/chats`, `/api/watches`, `blind_spots`, and `top_stories`.
- **Algorithmic, Media Analysis & XPIA Hardening** (`app/media_analysis.py`, `app/analytics.py`,
  `app/semantic_profile.py`, `app/merge.py`, `app/split.py`, `app/podcast.py`, `app/chat.py`,
  `app/heads_up.py`): 50/50 peer vs. editorial sampling, fleet-prior compass shrinkage, accurate
  `political_framed_pct`, shrunk `framing_delta`, consistent Jaccard overlap & tie-split reporting
  speed, lazy-loaded `/api/stories/{id}/rank` with caching, content-hashed semantic profile cache keys
  (fixing `"About you"` staleness & `id(sv)` ABA), Unicode word-boundary geo matching, split
  convergence & merge protection fixes, and runtime nonce-bound `llm.wrap_untrusted` boundaries across
  all LLM stages.
- **Dynamic TTS Voice Discovery & Tester** (`app/tts.py`, `app/routes/admin.py`): generic
  `NEWS_TTS_URL` / `NEWS_LLM_*` naming, defensive runtime discovery via
  `GET <TTS_URL>/v1/audio/voices`, sequential voice preview tester with `All / DE / EN` filter,
  search, and inline `Solo / H1 / H2` quick-assign persisted in DB.
- **Local IPinfo Lite MMDB, Custom CIDR Rules & Persistent Jobs** (`app/geoip.py`, `app/jobs.py`):
  local `maxminddb` (plus pure-Python fallback) classification for Visitors, built-in private
  network recognition + custom CIDR-to-label rules, manual atomic MMDB download via `IPINFO_TOKEN`,
  and persistent `JobStatus` tracking for all triggerable non-RSS jobs.
- **Watches & Alerts UI** (`app/watches.py`, `app/frontend/app.js`, `app/frontend/settings.js`):
  Story-card **Follow** popover (story or entity chips, release/breaking/CVE presets, freeform
  context, opt-in `ntfy`), once-per-story dedup for entity/topic watches, **Active Alerts** banner
  on top of the Stories feed, topbar unread badge, and dedicated **Watches** & **Alerts** tabs.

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
- **Per-account login lockout** (lets anyone lock a user out) and **share-link auto-expiry**
  (breaks links people rely on; links can now be revoked instead).
