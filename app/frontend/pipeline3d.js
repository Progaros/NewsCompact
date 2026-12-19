/* Interactive 3D Pipeline Explorer embedded in /analytics#pipeline3d.
 * Zero external dependencies, 100% CSP-compliant (no inline styles/scripts). */
window.Pipeline3D = (() => {
  const ZONES = [
    { id: "z1", label: "PHASE 1 · INGEST & FILTER (CPU · every 300s)", color: "#38bdf8", x: -410, z: 45, w: 540, d: 310, y: 0 },
    { id: "z2", label: "PHASE 2 · AI CLUSTERING & WRITING (GPU)",      color: "#a855f7", x:   70, z: 45, w: 380, d: 310, y: 0 },
    { id: "z3", label: "PHASE 3 · STORAGE, IDLE & SERVING",            color: "#10b981", x:  470, z: 45, w: 380, d: 310, y: 0 }
  ];

  const NODES = [
    {
      id: "poll", stepNo: "01", zone: "z1", label: "Feed Poll", sub: "RSS · 304 · 403",
      x: -590, y: 24, z: -35, w: 122, h: 46, d: 68, color: "#38bdf8",
      file: "app/ingest.py",
      desc: "Polls enabled, due feeds concurrently every 300s with ETag / Last-Modified caching, SSRF-checked redirects, 5 MB cap, and exponential backoff on persistent errors.",
      io: [
        "Enabled feeds whose next_fetch_at is due",
        "Conditional GET -> 304 shortcut; 403 retries once with NEWS_FEED_USER_AGENT",
        "Fresh RSS / Reddit / HN entries (or 304 no-op / 403 backoff)"
      ],
      metrics: [["300 s", "Poll interval"], ["27–63 s", "Live ingest cycle"]],
      rules: [
        ["304 Not Modified", "Finishes immediately as success — zero retry, XML parse, or LLM work."],
        ["403 / 302 bot wall", "Retries once with feed-reader UA; if still blocked, backs off up to 6h."],
        ["Social feeds", "Reddit & HN keep post text + up to 10 top comments."]
      ]
    },
    {
      id: "clean", stepNo: "02", zone: "z1", label: "Extract & Classify", sub: "ok|thin|broken|satire",
      x: -410, y: 24, z: -35, w: 132, h: 46, d: 68, color: "#0ea5e9",
      file: "app/ingest.py · content_quality.py",
      desc: "If RSS description has < 100 words, extracts full HTML via DNS-pinned public-IP client (trafilatura precision -> recall -> BS4). Then deterministically classifies body quality.",
      io: [
        "Raw feed item (title, URL, RSS description)",
        "Optional HTML extraction + rule-based check for bot-walls & parody outlets",
        "content_class = ok | thin | empty | broken | satire"
      ],
      metrics: [["< 100 w", "HTML fetch trigger"], ["23+", "Satire domains"]],
      rules: [
        ["ok / thin", "ok (>= 250 chars); thin/empty embed & score from headline only (quality capped at 6)."],
        ["broken", "Captcha / paywall / bot-wall signals -> sent to Dropped (0 GPU)."],
        ["satire", "Parody domains (Postillon, The Onion...), [Satire], or '(dpo)' -> sent to Dropped."]
      ]
    },
    {
      id: "dedup", stepNo: "03", zone: "z1", label: "Dedup & Queue", sub: "URL · 5w title · trust",
      x: -230, y: 24, z: -35, w: 128, h: 46, d: 68, color: "#f59e0b",
      file: "app/dedup.py · pipeline.py",
      desc: "Checks tombstones and cross-feed duplicates before GPU work. Unique articles enter the serial queue newest-first (high-trust feeds >= 0.5 processed first).",
      io: [
        "Clean article (ok / thin / empty)",
        "Check 30d tombstones, canonical URL, and >= 5-word normalized title (72h window)",
        "Duplicate -> Fast-Track (0 LLM) | Unique -> AI Pipeline batch (up to 50)"
      ],
      metrics: [["72 h", "Title dedup window"], ["50", "Max batch size"]],
      rules: [
        ["Cross-feed copy", "Exact URL or >= 5-word title match links as duplicate_of with 0 LLM calls."],
        ["Trust backlog", "Low-trust feeds (< 0.5, e.g. Reddit) wait until higher-trust backlog clears."],
        ["Self-heal", "Identical body under >= 3 titles from one feed is re-extracted automatically."]
      ]
    },
    {
      id: "cluster", stepNo: "04", zone: "z2", label: "Embed & Cluster", sub: "vec0 KNN + Verifier",
      x: -20, y: 24, z: -35, w: 134, h: 46, d: 68, color: "#a855f7",
      file: "app/clustering.py",
      desc: "Batches 16 articles into 1024-dim vectors (Qwen3-0.6B), runs ONE sqlite-vec top-200 KNN scan shared across Tier 1 (active) & Tier 2 (revive) with AnchorCache, then asks the LLM Verifier (temp 0) if it's the same event.",
      io: [
        "Queued unique article (title + first 100 words)",
        "Batch embed -> single vec0 KNN (Tier 1 + Tier 2) -> LLM Verifier (EXACT / CONTINUING / SAME_TOPIC / UNRELATED)",
        "Join story (or revive stale > 48h at >= 0.62) | Start new story | Fast-Track skip"
      ],
      metrics: [["1x KNN", "Shared Tier 1 & 2"], ["0.55 / 0.62", "Active / revive sim"]],
      rules: [
        ["EXACT / CONTINUING", "Joins existing story; stale > 48h stories revive if anchor cosine >= 0.62."],
        ["SAME_TOPIC_DISTINCT", "Starts a new story and saves a StoryLink ('Related stories' in UI)."],
        ["Junk / Copy Skip", "Thin article on quality <= 2.0 story, or word-subset copy >= 0.90 -> Fast-Track."]
      ]
    },
    {
      id: "write", stepNo: "05", zone: "z2", label: "Assess & Write", sub: "Harness · Coalesced P2 · Watches",
      x: 165, y: 24, z: -35, w: 132, h: 46, d: 68, color: "#9333ea",
      file: "app/harness.py · story.py · watches.py",
      desc: "Yields GPU to active user chats (Fast-Lane), scores quality 1-10 (Harness), coalesces same-batch follow-ups into one Prompt 2 rewrite (extracting entities, disputed claims & primary source with 365d StorySkeleton context), then evaluates Watches & AI Alerts.",
      io: [
        "Clustered article(s) + story context + retrieved 365d StorySkeleton history",
        "Prompt 1 (quality 1-10) -> Coalesced Prompt 2 (summary, tags, entities, disputed_claims, sig 0-3) -> 2-phase Watch check",
        "Updated Story, FTS5 entities, news_at/material_at & WatchAlert (+ admin ntfy)"
      ],
      metrics: [["1x / batch", "Coalesced P2"], ["0–3", "Update significance"]],
      rules: [
        ["Coalescing & Fast-Lane", "Follow-ups to one story share one Prompt 2 call; background LLM calls yield to live chats."],
        ["Entities & Fidelity", "Extracts canonical entities (FTS5), primary_source & disputed_claims; separates facts from single-source claims."],
        ["Watches & AI Alerts", "Cheap ID/entity/cosine pre-filter -> LLM condition check -> in-app WatchAlert (plus ntfy for admins)."]
      ]
    },
    {
      id: "db", stepNo: "06", zone: "z3", label: "SQLite + vec0", sub: "news.db · 2-Tier Memory",
      x: 380, y: 26, z: -35, w: 128, h: 50, d: 70, color: "#10b981",
      file: "app/db.py · retention.py · merge.py · split.py",
      desc: "Single WAL database holding shared Stories, Articles, 1024-d vectors, StoryVector centroids, 365d StorySkeleton long-term memory, FTS5 search, Watches, and per-user state. Idle worker runs Recall Merge, Story Split, Tag Synonyms & Bias sampling.",
      io: [
        "New/updated stories, fast-track duplicates, watches, and user votes/reads",
        "WAL commit + FTS5 triggers + idle merge/split + 2-tier retention (30d raw -> 365d skeletons) + daily backup",
        "Indexed stories & long-term skeletons ready for ranking, search, alerts & podcasts"
      ],
      metrics: [["30d -> 365d", "2-tier retention"], ["1 file", "SQLite + vec0"]],
      rules: [
        ["2-Tier Retention", "Raw articles expire after 30d; compact StorySkeletons (headline, entities, timeline, centroid) stay 365d."],
        ["Recall Merge & Split", "Idle worker merges EXACT_MATCH duplicates (>= 0.62 sim) and splits bloated stories (>= 30 articles)."],
        ["Shared vs Personal", "Stories are shared; votes, reads, watches, chats, podcasts & profiles are strictly per-user."]
      ]
    },
    {
      id: "serve", stepNo: "07", zone: "z3", label: "Rank & Serve", sub: "v2.1 · MMR · UI/Audio",
      x: 565, y: 26, z: -35, w: 128, h: 50, d: 74, color: "#34d399",
      file: "app/scoring.py · diversity.py · podcast.py",
      desc: "Ranks active 7-day stories (120s OrderedDict LRU cache) via multiplicative freshness × value + MMR diversity using persisted StoryVector centroids. Powers Everyone/For you feeds, Quick Heads Up, Watches, Chat & Podcasts.",
      io: [
        "Active 7-day stories + user profile (no view/dwell tracking)",
        "Freshness × soft_cap(public + tag_affinity + semantic + geo) -> MMR top-150 rerank",
        "Personalized/public feed, hybrid FTS5+vector search, alerts, briefs & cover-art TTS podcasts"
      ],
      metrics: [["120 s LRU", "Rank cache"], ["~1.0x", "Podcast length fit"]],
      rules: [
        ["Public score", "0.30 quality + 0.22 coverage + 0.16 urgency + 0.12 impact + 0.12 velocity + 0.08 status."],
        ["For you", "Adds 0.30 tag_affinity + 0.15 semantic + 0.08 geo; tags <= -10 hard-mute stories."],
        ["Resurface & Podcasts", "Read stories reappear when material_at > read_at; podcasts enforce word budgets, daypart & PNG cover art."]
      ]
    },
    {
      id: "dropped", stepNo: "✕", zone: "z1", label: "Dropped / Backoff", sub: "broken · satire · 403",
      x: -500, y: 18, z: 125, w: 136, h: 36, d: 58, color: "#ef4444",
      file: "app/pipeline.py · ingest.py",
      desc: "Clean exit before any GPU work: broken bot-wall pages, satire outlets, or feeds that persistently answer 403 Forbidden (exponential backoff up to 6h).",
      io: [
        "403 failing feed (from 01) OR broken/satire item (from 02)",
        "Record Feed backoff or mark Article status='skipped'",
        "0 GPU seconds spent; remains visible in Pipeline & Articles for audit"
      ],
      metrics: [["0 s", "GPU time spent"], ["Up to 6 h", "Feed error backoff"]],
      rules: [
        ["No wasted GPU", "Broken & satire items never touch embeddings or the 27B LLM."],
        ["Auto-recovery", "Backed-off feeds retry automatically once next_fetch_at expires."]
      ]
    },
    {
      id: "fasttrack", stepNo: "⚡", zone: "z2", label: "Fast-Track Attach", sub: "0–1 LLM · saves ~8s",
      x: 70, y: 18, z: 125, w: 142, h: 36, d: 58, color: "#fbbf24",
      file: "app/dedup.py · pipeline.py",
      desc: "Bypasses expensive Harness & Prompt 2 calls and attaches the article straight to its story in SQLite: either a cross-feed duplicate (from 03, 0 LLM) or a junk/copy skip (from 04, 1 LLM).",
      io: [
        "Cross-feed duplicate (from 03) OR thin junk / word-subset copy (from 04)",
        "Skip Prompt 1 (Harness) and Prompt 2 (Story Writer)",
        "Attach directly to existing story in 06 · SQLite + vec0"
      ],
      metrics: [["0–1", "LLM calls total"], ["~8 s", "GPU time saved"]],
      rules: [
        ["Duplicate (from 03)", "Canonical URL or >= 5-word title match -> 0 embeddings, 0 LLM calls."],
        ["Junk skip (from 04)", "Thin article joining a quality <= 2.0 story -> skips Harness & Prompt 2."],
        ["Copy skip (from 04)", "Full-text reprint (>= 0.90 cosine, 0 new words) -> skips Harness & Prompt 2."]
      ]
    }
  ];

  const EDGES = [
    { from: "poll",      to: "clean",     color: "#38bdf8", label: "new items" },
    { from: "clean",     to: "dedup",     color: "#38bdf8", label: "ok / thin" },
    { from: "dedup",     to: "cluster",   color: "#a855f7", label: "unique" },
    { from: "cluster",   to: "write",     color: "#a855f7", label: "new / update" },
    { from: "write",     to: "db",        color: "#10b981", label: "save story" },
    { from: "db",        to: "serve",     color: "#34d399", label: "rank & serve" },
    { from: "poll",      to: "dropped",   color: "#fb7185", dashed: true, label: "403 backoff" },
    { from: "clean",     to: "dropped",   color: "#ef4444", dashed: true, label: "broken / satire" },
    { from: "dedup",     to: "fasttrack", color: "#10b981", dashed: true, label: "duplicate (0 LLM)" },
    { from: "cluster",   to: "fasttrack", color: "#fbbf24", dashed: true, label: "junk / copy skip" },
    { from: "fasttrack", to: "db",        color: "#fbbf24", label: "fast attach" }
  ];

  const JOURNEYS = {
    new_story: {
      color: "#38bdf8", label: "New Story",
      steps: [
        ["poll",    "01 · Feed Poll",         "Enabled feed is polled and returns a fresh RSS item."],
        ["clean",   "02 · Extract & Classify","Short teaser (< 100w) triggers HTML extraction -> clean full text ('ok')."],
        ["dedup",   "03 · Dedup & Queue",     "No URL or 5-word title duplicate in 72h -> queued by source trust."],
        ["cluster", "04 · Embed & Cluster",   "1024-d embedding + vec0 KNN + LLM Verifier: no matching event -> new story."],
        ["write",   "05 · Assess & Write",    "Harness scores quality 1-10; Prompt 2 writes headline, summary, tags & metrics."],
        ["db",      "06 · SQLite + vec0",     "Story, vector, and FTS5 search entry are committed in news.db."],
        ["serve",   "07 · Rank & Serve",      "Scored by freshness × value + MMR diversity and shown in the feed."]
      ]
    },
    update: {
      color: "#c084fc", label: "Story Update",
      steps: [
        ["poll",    "01 · Feed Poll",         "Another outlet publishes a follow-up report on an ongoing event."],
        ["clean",   "02 · Extract & Classify","Article body is cleaned and classified as 'ok'."],
        ["dedup",   "03 · Dedup & Queue",     "Different URL and headline -> not a duplicate, enters queue."],
        ["cluster", "04 · Match / Revival",   "KNN + Verifier matches existing story (or revives > 48h story at sim >= 0.62) as CONTINUING."],
        ["write",   "05 · Rate Sig 0–3",      "Prompt 2 extracts new facts and rates significance >= 2 -> advances material_at."],
        ["db",      "06 · SQLite + vec0",     "Updated summary & StoryUpdate facts saved; idle worker checks for merges."],
        ["serve",   "07 · Resurface Story",   "Story reappears for readers with 'New since you read it' bullets."]
      ]
    },
    duplicate: {
      color: "#10b981", label: "Duplicate (0 LLM)",
      steps: [
        ["poll",      "01 · Feed Poll",          "A second RSS feed publishes the same syndicated wire article."],
        ["clean",     "02 · Extract & Classify", "Body is cleaned normally before dedup."],
        ["dedup",     "03 · Duplicate Caught!",  "Canonical URL or >= 5-word normalized title matches an original within 72h."],
        ["fasttrack", "⚡ Fast-Track (0 LLM)",   "Bypasses Embed, Cluster, Harness & Prompt 2 completely — 0 GPU time!"],
        ["db",        "06 · Linked in SQLite",   "Stored with duplicate_of -> original story (does not inflate source count)."],
        ["serve",     "07 · Already Ranked",     "Original story stays ranked cleanly without duplicate chatter."]
      ]
    },
    skip: {
      color: "#fbbf24", label: "Junk / Copy Skip",
      steps: [
        ["poll",      "01 · Feed Poll",          "A thin teaser or word-for-word reprint arrives with a new URL."],
        ["clean",     "02 · Extract & Classify", "Classified as 'thin' (short teaser) or 'ok' (reprint)."],
        ["dedup",     "03 · Passes Dedup",       "URL & title look different, so it enters the GPU queue."],
        ["cluster",   "04 · Matches Story",      "Embed + Verifier assigns it to an existing story — then triggers skip check."],
        ["fasttrack", "⚡ Junk / Copy Skip!",    "Thin item on quality <= 2.0 story OR word-subset copy (>= 0.90) skips 05 Assess & Write (~8s saved)."],
        ["db",        "06 · Fast Attach",        "Article attaches to the story in SQLite in ~2.0s instead of ~10s."]
      ]
    },
    blocked: {
      color: "#ef4444", label: "Satire / Broken",
      steps: [
        ["poll",    "01 · Feed Poll",          "Feed returns an item from a paywalled page or parody outlet (e.g. Postillon)."],
        ["clean",   "02 · Flagged!",           "Rule-based classifier flags 'broken' (captcha/paywall) or 'satire' (domain / '(dpo)')."],
        ["dropped", "✕ Dropped (0 GPU)",       "Article is marked status='skipped' for audit — never enters queue or GPU."]
      ]
    },
    notmod: {
      color: "#22d3ee", label: "304 Unchanged",
      steps: [
        ["poll", "01 · Conditional Poll",   "Sends stored ETag / Last-Modified headers to publisher."],
        ["poll", "304 Not Modified — Done!","Publisher confirms nothing changed: immediate success, 0 retry, 0 parse, 0 LLM."]
      ]
    },
    forbidden: {
      color: "#fb7185", label: "403 Backoff",
      steps: [
        ["poll",    "01 · 403 Received",     "Bot wall rejects default browser User-Agent with 403 Forbidden."],
        ["poll",    "01 · Retry Reader UA",  "Retries once with NEWS_FEED_USER_AGENT. On 200 OK, proceeds to 02."],
        ["dropped", "✕ Feed Backoff",        "Still 403 -> records last_error and backs off next_fetch_at up to 6h."]
      ]
    }
  };

  const VISUALS = {
    poll: [
      {
        title: "1. 304 vs 200",
        caption: "Conditional GET sends stored ETag / Last-Modified. If unchanged, 304 Not Modified returns immediately with zero XML parsing or LLM cost.",
        svg: `<svg viewBox="0 0 320 132" xmlns="http://www.w3.org/2000/svg" font-family="ui-sans-serif,system-ui,sans-serif">
          <rect x="8" y="14" width="76" height="28" rx="6" fill="#0f2942" stroke="#38bdf8"/>
          <text x="46" y="32" fill="#e0f2fe" font-size="10" font-weight="700" text-anchor="middle">NewsCompact</text>
          <rect x="232" y="14" width="80" height="28" rx="6" fill="#1e293b" stroke="#64748b"/>
          <text x="272" y="32" fill="#e2e8f0" font-size="10" font-weight="700" text-anchor="middle">RSS Server</text>
          <line x1="84" y1="28" x2="226" y2="28" stroke="#38bdf8" stroke-width="1.6"/>
          <polygon points="231,28 223,24 223,32" fill="#38bdf8"/>
          <text x="156" y="22" fill="#7dd3fc" font-size="9" text-anchor="middle">GET + If-None-Match</text>
          <rect x="14" y="56" width="292" height="28" rx="6" fill="#083344" stroke="#22d3ee"/>
          <text x="24" y="74" fill="#67e8f9" font-size="10" font-weight="700">304 Not Modified</text>
          <text x="298" y="74" fill="#cffafe" font-size="9" text-anchor="end">Done! 0 parse · 0 retry · 0 LLM</text>
          <rect x="14" y="92" width="292" height="28" rx="6" fill="#172554" stroke="#38bdf8"/>
          <text x="24" y="110" fill="#93c5fd" font-size="10" font-weight="700">200 OK (XML)</text>
          <text x="298" y="110" fill="#dbeafe" font-size="9" text-anchor="end">Parse up to 10 items -&gt; Step 02</text>
        </svg>`
      },
      {
        title: "2. 403 & Backoff",
        caption: "Bot walls that block the browser UA get 1 retry with NEWS_FEED_USER_AGENT. Persistent failures double the wait up to 6 hours.",
        svg: `<svg viewBox="0 0 320 132" xmlns="http://www.w3.org/2000/svg" font-family="ui-sans-serif,system-ui,sans-serif">
          <rect x="10" y="14" width="84" height="30" rx="6" fill="#3b0764" stroke="#f43f5e"/>
          <text x="52" y="33" fill="#fecdd3" font-size="9.5" font-weight="700" text-anchor="middle">403 Browser UA</text>
          <line x1="94" y1="29" x2="120" y2="29" stroke="#fb7185" stroke-width="1.6"/>
          <rect x="122" y="14" width="90" height="30" rx="6" fill="#1e293b" stroke="#38bdf8"/>
          <text x="167" y="33" fill="#e0f2fe" font-size="9.5" font-weight="700" text-anchor="middle">Retry Reader UA</text>
          <line x1="212" y1="29" x2="236" y2="29" stroke="#10b981" stroke-width="1.6"/>
          <rect x="238" y="14" width="72" height="30" rx="6" fill="#064e3b" stroke="#10b981"/>
          <text x="274" y="33" fill="#a7f3d0" font-size="9.5" font-weight="700" text-anchor="middle">200 OK ✓</text>
          <text x="16" y="70" fill="#94a3b8" font-size="9" font-weight="700">STILL 403? EXPONENTIAL BACKOFF:</text>
          <rect x="16" y="80" width="44" height="24" rx="5" fill="#450a0a" stroke="#ef4444"/><text x="38" y="96" fill="#fecaca" font-size="9.5" text-anchor="middle">5m</text>
          <text x="68" y="96" fill="#ef4444" font-size="11">→</text>
          <rect x="80" y="80" width="46" height="24" rx="5" fill="#450a0a" stroke="#ef4444"/><text x="103" y="96" fill="#fecaca" font-size="9.5" text-anchor="middle">10m</text>
          <text x="134" y="96" fill="#ef4444" font-size="11">→</text>
          <rect x="146" y="80" width="46" height="24" rx="5" fill="#450a0a" stroke="#ef4444"/><text x="169" y="96" fill="#fecaca" font-size="9.5" text-anchor="middle">20m</text>
          <text x="200" y="96" fill="#ef4444" font-size="11">→ … →</text>
          <rect x="242" y="80" width="62" height="24" rx="5" fill="#7f1d1d" stroke="#ef4444"/><text x="273" y="96" fill="#fff" font-size="9.5" font-weight="700" text-anchor="middle">max 6h</text>
        </svg>`
      }
    ],
    clean: [
      {
        title: "1. HTML Fallback",
        caption: "Short RSS teasers (< 100 words) fetch the public HTML via DNS-pinned IPs (SSRF-safe) and try 3 extractors in order, rejecting bullet-list sidebars.",
        svg: `<svg viewBox="0 0 320 132" xmlns="http://www.w3.org/2000/svg" font-family="ui-sans-serif,system-ui,sans-serif">
          <rect x="12" y="14" width="296" height="24" rx="5" fill="#0f2942" stroke="#38bdf8"/>
          <text x="160" y="30" fill="#e0f2fe" font-size="9.5" font-weight="700" text-anchor="middle">RSS description &lt; 100 words → DNS-pinned Public IP Fetch</text>
          <rect x="16" y="54" width="84" height="32" rx="6" fill="#1e3a5f" stroke="#38bdf8"/>
          <text x="58" y="74" fill="#fff" font-size="9.5" font-weight="700" text-anchor="middle">1. trafilatura</text>
          <text x="108" y="74" fill="#38bdf8" font-size="12">→</text>
          <rect x="120" y="54" width="86" height="32" rx="6" fill="#1e3a5f" stroke="#0ea5e9"/>
          <text x="163" y="74" fill="#e0f2fe" font-size="9.5" font-weight="700" text-anchor="middle">2. recall pass</text>
          <text x="213" y="74" fill="#38bdf8" font-size="12">→</text>
          <rect x="225" y="54" width="80" height="32" rx="6" fill="#1e293b" stroke="#64748b"/>
          <text x="265" y="74" fill="#cbd5e1" font-size="9.5" font-weight="700" text-anchor="middle">3. BS4</text>
          <rect x="16" y="98" width="288" height="22" rx="5" fill="#3f1d2e" stroke="#fb7185"/>
          <text x="160" y="113" fill="#fecdd3" font-size="9" text-anchor="middle">Rejects link-list sidebars (&gt;= 5 bullets &amp; &gt;= 50% lines)</text>
        </svg>`
      },
      {
        title: "2. 5 Content Classes",
        caption: "Deterministic zero-LLM classification decides how much trust the body gets — or drops broken/satire articles before the GPU.",
        svg: `<svg viewBox="0 0 320 132" xmlns="http://www.w3.org/2000/svg" font-family="ui-sans-serif,system-ui,sans-serif">
          <rect x="12" y="12" width="296" height="28" rx="6" fill="#064e3b" stroke="#10b981"/>
          <text x="22" y="30" fill="#6ee7b7" font-size="10" font-weight="700">ok (&gt;= 250 chars)</text>
          <text x="298" y="30" fill="#d1fae5" font-size="9" text-anchor="end">Full embed + quality 1–10</text>
          <rect x="12" y="48" width="296" height="28" rx="6" fill="#451a03" stroke="#f59e0b"/>
          <text x="22" y="66" fill="#fcd34d" font-size="10" font-weight="700">thin / empty</text>
          <text x="298" y="66" fill="#fef3c7" font-size="9" text-anchor="end">Title-only embed · quality &lt;= 6</text>
          <rect x="12" y="84" width="296" height="34" rx="6" fill="#450a0a" stroke="#ef4444"/>
          <text x="22" y="100" fill="#fca5a5" font-size="10" font-weight="700">broken / satire (Postillon, Onion, dpo)</text>
          <text x="22" y="112" fill="#fecaca" font-size="8.8">Sent directly to ✕ Dropped — 0 GPU seconds spent</text>
        </svg>`
      }
    ],
    dedup: [
      {
        title: "1. 3-Layer Dedup",
        caption: "Before spending any GPU time, every article passes 3 fast SQLite checks. Copies attach directly via Fast-Track with 0 LLM calls.",
        svg: `<svg viewBox="0 0 320 132" xmlns="http://www.w3.org/2000/svg" font-family="ui-sans-serif,system-ui,sans-serif">
          <rect x="12" y="10" width="188" height="28" rx="6" fill="#1e293b" stroke="#f59e0b"/>
          <text x="106" y="28" fill="#fef3c7" font-size="9.5" font-weight="700" text-anchor="middle">1. ArticleTombstone (30d)</text>
          <rect x="12" y="48" width="188" height="28" rx="6" fill="#1e293b" stroke="#f59e0b"/>
          <text x="106" y="66" fill="#fef3c7" font-size="9.5" font-weight="700" text-anchor="middle">2. Canonical URL (no utm_*)</text>
          <rect x="12" y="86" width="188" height="28" rx="6" fill="#1e293b" stroke="#f59e0b"/>
          <text x="106" y="104" fill="#fef3c7" font-size="9.5" font-weight="700" text-anchor="middle">3. &gt;= 5-word Title (72h)</text>
          <line x1="200" y1="62" x2="224" y2="62" stroke="#10b981" stroke-width="1.8"/>
          <line x1="200" y1="100" x2="224" y2="68" stroke="#10b981" stroke-width="1.8"/>
          <rect x="226" y="42" width="84" height="44" rx="7" fill="#064e3b" stroke="#10b981"/>
          <text x="268" y="61" fill="#6ee7b7" font-size="10" font-weight="700" text-anchor="middle">⚡ Fast-Track</text>
          <text x="268" y="75" fill="#d1fae5" font-size="9" text-anchor="middle">0 LLM calls!</text>
        </svg>`
      },
      {
        title: "2. Trust Queue",
        caption: "Articles run newest-first in batches of 50. Low-trust social feeds (< 0.5) wait until higher-trust journalism backlog clears.",
        svg: `<svg viewBox="0 0 320 132" xmlns="http://www.w3.org/2000/svg" font-family="ui-sans-serif,system-ui,sans-serif">
          <text x="14" y="22" fill="#7dd3fc" font-size="9.5" font-weight="700">LANE A · TRUST &gt;= 0.5 (Processed First)</text>
          <rect x="14" y="29" width="66" height="24" rx="5" fill="#0f2942" stroke="#38bdf8"/><text x="47" y="45" fill="#e0f2fe" font-size="9" text-anchor="middle">Newest #1</text>
          <rect x="86" y="29" width="66" height="24" rx="5" fill="#0f2942" stroke="#38bdf8"/><text x="119" y="45" fill="#e0f2fe" font-size="9" text-anchor="middle">Newest #2</text>
          <rect x="158" y="29" width="66" height="24" rx="5" fill="#0f2942" stroke="#38bdf8"/><text x="191" y="45" fill="#e0f2fe" font-size="9" text-anchor="middle">Newest #3</text>
          <text x="234" y="45" fill="#38bdf8" font-size="11" font-weight="700">→ GPU</text>
          <text x="14" y="78" fill="#fbbf24" font-size="9.5" font-weight="700">LANE B · TRUST &lt; 0.5 (e.g. Reddit — Waits)</text>
          <rect x="14" y="86" width="84" height="24" rx="5" fill="#451a03" stroke="#f59e0b" stroke-dasharray="3 2"/><text x="56" y="102" fill="#fde68a" font-size="9" text-anchor="middle">Deferred</text>
          <rect x="106" y="86" width="84" height="24" rx="5" fill="#451a03" stroke="#f59e0b" stroke-dasharray="3 2"/><text x="148" y="102" fill="#fde68a" font-size="9" text-anchor="middle">Runs when A=0</text>
        </svg>`
      }
    ],
    cluster: [
      {
        title: "1. Text → Vektor",
        caption: "Title + first 100 words are batched (16x) through Qwen3-Embedding-0.6B into a 1024-dimensional L2-normalized vector representing meaning.",
        svg: `<svg viewBox="0 0 320 132" xmlns="http://www.w3.org/2000/svg" font-family="ui-sans-serif,system-ui,sans-serif">
          <rect x="8" y="22" width="94" height="58" rx="7" fill="#1e293b" stroke="#38bdf8"/>
          <text x="55" y="40" fill="#7dd3fc" font-size="9.5" font-weight="700" text-anchor="middle">Article Text</text>
          <text x="55" y="54" fill="#cbd5e1" font-size="8.5" text-anchor="middle">Title + first 100w</text>
          <text x="55" y="67" fill="#94a3b8" font-size="8" text-anchor="middle">(Batch of 16)</text>
          <line x1="102" y1="51" x2="122" y2="51" stroke="#a855f7" stroke-width="1.8"/>
          <polygon points="126,51 119,47 119,55" fill="#a855f7"/>
          <rect x="128" y="26" width="76" height="50" rx="7" fill="#3b0764" stroke="#a855f7"/>
          <text x="166" y="47" fill="#e9d5ff" font-size="9.5" font-weight="700" text-anchor="middle">Qwen3</text>
          <text x="166" y="61" fill="#d8b4fe" font-size="8.5" text-anchor="middle">Embed 0.6B</text>
          <line x1="204" y1="51" x2="222" y2="51" stroke="#a855f7" stroke-width="1.8"/>
          <polygon points="226,51 219,47 219,55" fill="#a855f7"/>
          <rect x="228" y="18" width="84" height="66" rx="7" fill="#0f172a" stroke="#c084fc"/>
          <text x="270" y="33" fill="#f3e8ff" font-size="9" font-weight="700" text-anchor="middle">1024-d Vector</text>
          <rect x="236" y="40" width="8" height="28" rx="2" fill="#38bdf8"/>
          <rect x="247" y="48" width="8" height="20" rx="2" fill="#a855f7"/>
          <rect x="258" y="38" width="8" height="30" rx="2" fill="#c084fc"/>
          <rect x="269" y="54" width="8" height="14" rx="2" fill="#10b981"/>
          <rect x="280" y="43" width="8" height="25" rx="2" fill="#38bdf8"/>
          <rect x="291" y="50" width="8" height="18" rx="2" fill="#f59e0b"/>
          <text x="270" y="79" fill="#94a3b8" font-size="7.5" text-anchor="middle">[0.12, -0.44, ...]</text>
          <text x="160" y="114" fill="#94a3b8" font-size="8.8" text-anchor="middle">Stored in sqlite-vec (Article_Vectors) · L2-normalized</text>
        </svg>`
      },
      {
        title: "2. Vektorraum KNN",
        caption: "sqlite-vec finds the 200 closest articles by cosine similarity. AnchorCache scores each candidate story (>= 0.55 active 48h, >= 0.62 stale revival).",
        svg: `<svg viewBox="0 0 320 132" xmlns="http://www.w3.org/2000/svg" font-family="ui-sans-serif,system-ui,sans-serif">
          <rect x="8" y="8" width="304" height="116" rx="8" fill="#0b1222" stroke="#334155"/>
          <circle cx="118" cy="64" r="44" fill="rgba(168,85,247,0.12)" stroke="#a855f7" stroke-dasharray="4 3"/>
          <text x="118" y="118" fill="#d8b4fe" font-size="8.5" text-anchor="middle">Cosine &gt;= 0.55 (48h) / 0.62 (revive)</text>
          <circle cx="96" cy="54" r="5" fill="#10b981"/><circle cx="106" cy="46" r="5" fill="#10b981"/><circle cx="90" cy="66" r="5" fill="#10b981"/>
          <text x="64" y="42" fill="#6ee7b7" font-size="8.5" font-weight="700">Story A</text>
          <circle cx="145" cy="72" r="5" fill="#f59e0b"/><circle cx="155" cy="64" r="5" fill="#f59e0b"/>
          <text x="176" y="75" fill="#fcd34d" font-size="8.5" font-weight="700">Story B</text>
          <circle cx="255" cy="42" r="5" fill="#64748b"/><circle cx="268" cy="50" r="5" fill="#64748b"/>
          <text x="260" y="31" fill="#94a3b8" font-size="8.5" text-anchor="middle">Unrelated</text>
          <line x1="118" y1="64" x2="96" y2="54" stroke="#38bdf8" stroke-width="1.6"/>
          <text x="114" y="51" fill="#7dd3fc" font-size="8" font-weight="700">0.84</text>
          <circle cx="118" cy="64" r="6.5" fill="#38bdf8" stroke="#fff" stroke-width="1.5"/>
          <text x="118" y="82" fill="#fff" font-size="8.5" font-weight="700" text-anchor="middle">New Article</text>
        </svg>`
      },
      {
        title: "3. LLM Verifier",
        caption: "Cosine similarity alone conflates similar topics! The LLM Verifier (temp 0) checks whether candidate stories describe the EXACT same event.",
        svg: `<svg viewBox="0 0 320 132" xmlns="http://www.w3.org/2000/svg" font-family="ui-sans-serif,system-ui,sans-serif">
          <rect x="8" y="44" width="84" height="40" rx="7" fill="#3b0764" stroke="#a855f7"/>
          <text x="50" y="62" fill="#f3e8ff" font-size="9.5" font-weight="700" text-anchor="middle">LLM Verifier</text>
          <text x="50" y="75" fill="#d8b4fe" font-size="8" text-anchor="middle">temp 0 · JSON</text>
          <line x1="92" y1="54" x2="124" y2="24" stroke="#10b981" stroke-width="1.5"/>
          <line x1="92" y1="64" x2="124" y2="64" stroke="#38bdf8" stroke-width="1.5"/>
          <line x1="92" y1="74" x2="124" y2="104" stroke="#fbbf24" stroke-width="1.5"/>
          <rect x="126" y="10" width="186" height="28" rx="6" fill="#064e3b" stroke="#10b981"/>
          <text x="135" y="28" fill="#6ee7b7" font-size="9" font-weight="700">EXACT / CONTINUING → Join Story</text>
          <rect x="126" y="50" width="186" height="28" rx="6" fill="#0f2942" stroke="#38bdf8"/>
          <text x="135" y="68" fill="#7dd3fc" font-size="9" font-weight="700">SAME_TOPIC → New + StoryLink</text>
          <rect x="126" y="90" width="186" height="28" rx="6" fill="#451a03" stroke="#fbbf24"/>
          <text x="135" y="108" fill="#fde68a" font-size="9" font-weight="700">Junk / Copy Match → ⚡ Fast-Track</text>
        </svg>`
      }
    ],
    write: [
      {
        title: "1. Prompt 1 (Harness)",
        caption: "Prompt 1 rates journalistic quality (1–10), breaking flag, and catches unknown-domain satire. Story quality = trust-weighted median.",
        svg: `<svg viewBox="0 0 320 132" xmlns="http://www.w3.org/2000/svg" font-family="ui-sans-serif,system-ui,sans-serif">
          <rect x="10" y="16" width="132" height="96" rx="7" fill="#1e293b" stroke="#c084fc"/>
          <text x="76" y="34" fill="#e9d5ff" font-size="9.5" font-weight="700" text-anchor="middle">Prompt 1 JSON</text>
          <text x="20" y="54" fill="#cbd5e1" font-size="9" font-family="ui-monospace,monospace">{</text>
          <text x="26" y="68" fill="#7dd3fc" font-size="9" font-family="ui-monospace,monospace">"quality": 8,</text>
          <text x="26" y="82" fill="#fcd34d" font-size="9" font-family="ui-monospace,monospace">"breaking": false,</text>
          <text x="26" y="96" fill="#fca5a5" font-size="9" font-family="ui-monospace,monospace">"satire": false</text>
          <text x="20" y="108" fill="#cbd5e1" font-size="9" font-family="ui-monospace,monospace">}</text>
          <line x1="142" y1="64" x2="164" y2="64" stroke="#c084fc" stroke-width="1.6"/>
          <rect x="166" y="22" width="144" height="36" rx="6" fill="#064e3b" stroke="#10b981"/>
          <text x="238" y="38" fill="#6ee7b7" font-size="9" font-weight="700" text-anchor="middle">Trust-Weighted Median</text>
          <text x="238" y="51" fill="#d1fae5" font-size="8.2" text-anchor="middle">High-trust outlets weigh more</text>
          <rect x="166" y="70" width="144" height="36" rx="6" fill="#450a0a" stroke="#ef4444"/>
          <text x="238" y="86" fill="#fca5a5" font-size="9" font-weight="700" text-anchor="middle">If satire = true</text>
          <text x="238" y="99" fill="#fecaca" font-size="8.2" text-anchor="middle">Omitted before Prompt 2!</text>
        </svg>`
      },
      {
        title: "2. Prompt 2 (Writer)",
        caption: "Synthesizes all member articles (up to 200k char budget) into a neutral headline, 2–4 sentence summary (<= 800 chars), tags & metrics.",
        svg: `<svg viewBox="0 0 320 132" xmlns="http://www.w3.org/2000/svg" font-family="ui-sans-serif,system-ui,sans-serif">
          <rect x="12" y="12" width="296" height="108" rx="8" fill="#131c31" stroke="#a855f7"/>
          <text x="24" y="30" fill="#fff" font-size="10.5" font-weight="700">Neutral Story Headline</text>
          <rect x="24" y="38" width="268" height="7" rx="3" fill="#334155"/>
          <rect x="24" y="49" width="242" height="7" rx="3" fill="#334155"/>
          <rect x="24" y="60" width="210" height="7" rx="3" fill="#334155"/>
          <rect x="24" y="76" width="46" height="16" rx="8" fill="#1e3a5f" stroke="#38bdf8"/><text x="47" y="87" fill="#7dd3fc" font-size="8" text-anchor="middle">#energy</text>
          <rect x="76" y="76" width="52" height="16" rx="8" fill="#1e3a5f" stroke="#38bdf8"/><text x="102" y="87" fill="#7dd3fc" font-size="8" text-anchor="middle">#europe</text>
          <rect x="134" y="76" width="60" height="16" rx="8" fill="#3b0764" stroke="#c084fc"/><text x="164" y="87" fill="#e9d5ff" font-size="8" text-anchor="middle">Urgency: 7</text>
          <rect x="200" y="76" width="52" height="16" rx="8" fill="#064e3b" stroke="#10b981"/><text x="226" y="87" fill="#6ee7b7" font-size="8" text-anchor="middle">Global</text>
          <text x="24" y="110" fill="#94a3b8" font-size="8.5">Summary &gt; 800 chars → 1 auto-shorten retry</text>
        </svg>`
      },
      {
        title: "3. Significance 0–3",
        caption: "Only genuinely new facts refresh a story's recency! Significance >= 2 advances material_at and resurfaces read stories.",
        svg: `<svg viewBox="0 0 320 132" xmlns="http://www.w3.org/2000/svg" font-family="ui-sans-serif,system-ui,sans-serif">
          <rect x="12" y="10" width="296" height="24" rx="5" fill="#1e293b" stroke="#64748b"/>
          <text x="22" y="26" fill="#cbd5e1" font-size="9.5" font-weight="700">Sig 0 · No new facts</text>
          <text x="298" y="26" fill="#94a3b8" font-size="8.8" text-anchor="end">news_at unchanged</text>
          <rect x="12" y="40" width="296" height="24" rx="5" fill="#172554" stroke="#38bdf8"/>
          <text x="22" y="56" fill="#7dd3fc" font-size="9.5" font-weight="700">Sig 1 · Minor detail</text>
          <text x="298" y="56" fill="#bae6fd" font-size="8.8" text-anchor="end">news_at +10% refresh</text>
          <rect x="12" y="70" width="296" height="24" rx="5" fill="#3b0764" stroke="#a855f7"/>
          <text x="22" y="86" fill="#e9d5ff" font-size="9.5" font-weight="700">Sig 2 · Material update</text>
          <text x="298" y="86" fill="#f3e8ff" font-size="8.8" text-anchor="end">+50% · resurfaces read!</text>
          <rect x="12" y="100" width="296" height="24" rx="5" fill="#450a0a" stroke="#f43f5e"/>
          <text x="22" y="116" fill="#fecdd3" font-size="9.5" font-weight="700">Sig 3 · Major / Breaking</text>
          <text x="298" y="116" fill="#ffe4e6" font-size="8.8" text-anchor="end">100% + headline rewrite</text>
        </svg>`
      }
    ],
    db: [
      {
        title: "1. Shared vs User",
        caption: "Everything lives in one SQLite WAL file (news.db). Expensive AI outputs are shared; reading state, votes & chats are strictly per-user.",
        svg: `<svg viewBox="0 0 320 132" xmlns="http://www.w3.org/2000/svg" font-family="ui-sans-serif,system-ui,sans-serif">
          <rect x="10" y="12" width="144" height="108" rx="8" fill="#064e3b" stroke="#10b981"/>
          <text x="82" y="30" fill="#6ee7b7" font-size="10" font-weight="700" text-anchor="middle">SHARED TABLES</text>
          <text x="22" y="50" fill="#d1fae5" font-size="9">• Story &amp; StoryUpdate</text>
          <text x="22" y="66" fill="#d1fae5" font-size="9">• Article &amp; Feed</text>
          <text x="22" y="82" fill="#d1fae5" font-size="9">• Article_Vectors (vec0)</text>
          <text x="22" y="98" fill="#d1fae5" font-size="9">• StoryLink &amp; FTS5</text>
          <rect x="166" y="12" width="144" height="108" rx="8" fill="#0f2942" stroke="#38bdf8"/>
          <text x="238" y="30" fill="#7dd3fc" font-size="10" font-weight="700" text-anchor="middle">PER-USER TABLES</text>
          <text x="178" y="50" fill="#e0f2fe" font-size="9">• UserProfile &amp; weights</text>
          <text x="178" y="66" fill="#e0f2fe" font-size="9">• StoryRead &amp; MarkChange</text>
          <text x="178" y="82" fill="#e0f2fe" font-size="9">• FeedbackLog (👍/👎)</text>
          <text x="178" y="98" fill="#e0f2fe" font-size="9">• Chat &amp; Podcasts</text>
        </svg>`
      },
      {
        title: "2. Idle Jobs",
        caption: "When the article queue empties, background maintenance keeps clusters sharp and disk size bounded.",
        svg: `<svg viewBox="0 0 320 132" xmlns="http://www.w3.org/2000/svg" font-family="ui-sans-serif,system-ui,sans-serif">
          <rect x="12" y="14" width="142" height="44" rx="7" fill="#064e3b" stroke="#10b981"/>
          <text x="83" y="33" fill="#6ee7b7" font-size="9.5" font-weight="700" text-anchor="middle">Recall Merge</text>
          <text x="83" y="47" fill="#d1fae5" font-size="8.2" text-anchor="middle">EXACT_MATCH merges</text>
          <rect x="166" y="14" width="142" height="44" rx="7" fill="#1e293b" stroke="#38bdf8"/>
          <text x="237" y="33" fill="#7dd3fc" font-size="9.5" font-weight="700" text-anchor="middle">Story Split</text>
          <text x="237" y="47" fill="#cbd5e1" font-size="8.2" text-anchor="middle">&gt;= 30 arts &amp; 10% far</text>
          <rect x="12" y="72" width="142" height="44" rx="7" fill="#3b0764" stroke="#a855f7"/>
          <text x="83" y="91" fill="#e9d5ff" font-size="9.5" font-weight="700" text-anchor="middle">Tag Synonyms</text>
          <text x="83" y="105" fill="#d8b4fe" font-size="8.2" text-anchor="middle">Daily &gt;= 0.80 / auto 0.90</text>
          <rect x="166" y="72" width="142" height="44" rx="7" fill="#451a03" stroke="#f59e0b"/>
          <text x="237" y="91" fill="#fcd34d" font-size="9.5" font-weight="700" text-anchor="middle">30d Retention + Backup</text>
          <text x="237" y="105" fill="#fef3c7" font-size="8.2" text-anchor="middle">Tombstones &amp; VACUUM</text>
        </svg>`
      }
    ],
    serve: [
      {
        title: "1. Score Weights",
        caption: "Public value sums 6 normalized features (0..1). 'For you' adds explicit tag weights, semantic profile, and geo — zero dwell/impression tracking.",
        svg: `<svg viewBox="0 0 320 132" xmlns="http://www.w3.org/2000/svg" font-family="ui-sans-serif,system-ui,sans-serif">
          <text x="12" y="20" fill="#6ee7b7" font-size="9.5" font-weight="700">PUBLIC VALUE (100%)</text>
          <rect x="12" y="28" width="88" height="24" rx="4" fill="#10b981"/><text x="56" y="44" fill="#070b14" font-size="8.5" font-weight="700" text-anchor="middle">Quality 30%</text>
          <rect x="102" y="28" width="64" height="24" rx="4" fill="#38bdf8"/><text x="134" y="44" fill="#070b14" font-size="8.5" font-weight="700" text-anchor="middle">Cov 22%</text>
          <rect x="168" y="28" width="48" height="24" rx="4" fill="#f59e0b"/><text x="192" y="44" fill="#070b14" font-size="8" font-weight="700" text-anchor="middle">Urg 16%</text>
          <rect x="218" y="28" width="36" height="24" rx="4" fill="#a855f7"/><text x="236" y="44" fill="#fff" font-size="7.5" font-weight="700" text-anchor="middle">Imp</text>
          <rect x="256" y="28" width="52" height="24" rx="4" fill="#64748b"/><text x="282" y="44" fill="#fff" font-size="7.5" font-weight="700" text-anchor="middle">Vel+St</text>
          <text x="12" y="76" fill="#7dd3fc" font-size="9.5" font-weight="700">+ PERSONAL ('FOR YOU' ONLY)</text>
          <rect x="12" y="84" width="128" height="24" rx="4" fill="#0f2942" stroke="#38bdf8"/><text x="76" y="100" fill="#e0f2fe" font-size="8.5" font-weight="700" text-anchor="middle">Tag Affinity ±30%</text>
          <rect x="146" y="84" width="90" height="24" rx="4" fill="#3b0764" stroke="#a855f7"/><text x="191" y="100" fill="#e9d5ff" font-size="8.5" font-weight="700" text-anchor="middle">Semantic ±15%</text>
          <rect x="242" y="84" width="66" height="24" rx="4" fill="#064e3b" stroke="#10b981"/><text x="275" y="100" fill="#a7f3d0" font-size="8.5" font-weight="700" text-anchor="middle">Geo +8%</text>
        </svg>`
      },
      {
        title: "2. Freshness Decay",
        caption: "Freshness multiplies the score so every story fades unless it gets new facts. Ongoing stories last longer (30h half-life) than Breaking/Resolved (12h).",
        svg: `<svg viewBox="0 0 320 132" xmlns="http://www.w3.org/2000/svg" font-family="ui-sans-serif,system-ui,sans-serif">
          <line x1="34" y1="16" x2="34" y2="108" stroke="#475569"/>
          <line x1="34" y1="108" x2="304" y2="108" stroke="#475569"/>
          <text x="26" y="24" fill="#94a3b8" font-size="8" text-anchor="end">1.0</text>
          <text x="26" y="64" fill="#94a3b8" font-size="8" text-anchor="end">0.5</text>
          <text x="34" y="121" fill="#94a3b8" font-size="8">0h</text>
          <text x="115" y="121" fill="#94a3b8" font-size="8">12h</text>
          <text x="200" y="121" fill="#94a3b8" font-size="8">30h</text>
          <text x="285" y="121" fill="#94a3b8" font-size="8">72h</text>
          <path d="M34,20 Q115,48 200,64 T300,88" fill="none" stroke="#10b981" stroke-width="2.2"/>
          <path d="M34,20 Q85,54 115,64 T300,104" fill="none" stroke="#f43f5e" stroke-width="2" stroke-dasharray="4 3"/>
          <text x="215" y="54" fill="#6ee7b7" font-size="9" font-weight="700">Ongoing (30h)</text>
          <text x="128" y="92" fill="#fda4af" font-size="9" font-weight="700">Breaking / Resolved (12h)</text>
        </svg>`
      },
      {
        title: "3. MMR Diversity",
        caption: "Top 150 stories are reranked with Maximal Marginal Relevance so one topic or outlet never floods the top of your feed.",
        svg: `<svg viewBox="0 0 320 132" xmlns="http://www.w3.org/2000/svg" font-family="ui-sans-serif,system-ui,sans-serif">
          <text x="72" y="20" fill="#94a3b8" font-size="9" font-weight="700" text-anchor="middle">RAW SCORE</text>
          <rect x="16" y="28" width="112" height="22" rx="5" fill="#1e3a5f" stroke="#38bdf8"/><text x="72" y="43" fill="#e0f2fe" font-size="8.5" text-anchor="middle">#1 Topic A (92)</text>
          <rect x="16" y="56" width="112" height="22" rx="5" fill="#1e3a5f" stroke="#38bdf8"/><text x="72" y="71" fill="#e0f2fe" font-size="8.5" text-anchor="middle">#2 Topic A (89)</text>
          <rect x="16" y="84" width="112" height="22" rx="5" fill="#064e3b" stroke="#10b981"/><text x="72" y="99" fill="#a7f3d0" font-size="8.5" text-anchor="middle">#3 Topic B (84)</text>
          <text x="156" y="72" fill="#34d399" font-size="14" font-weight="700" text-anchor="middle">→</text>
          <text x="246" y="20" fill="#6ee7b7" font-size="9" font-weight="700" text-anchor="middle">AFTER MMR RERANK</text>
          <rect x="190" y="28" width="112" height="22" rx="5" fill="#1e3a5f" stroke="#38bdf8"/><text x="246" y="43" fill="#e0f2fe" font-size="8.5" text-anchor="middle">#1 Topic A</text>
          <rect x="190" y="56" width="112" height="22" rx="5" fill="#064e3b" stroke="#10b981"/><text x="246" y="71" fill="#a7f3d0" font-size="8.5" text-anchor="middle">#2 Topic B (promoted)</text>
          <rect x="190" y="84" width="112" height="22" rx="5" fill="#1e293b" stroke="#64748b"/><text x="246" y="99" fill="#94a3b8" font-size="8.5" text-anchor="middle">#3 Topic A (varied)</text>
        </svg>`
      }
    ],
    dropped: [
      {
        title: "1. GPU Time Saved",
        caption: "Filtering broken bot-walls and parody outlets deterministically saves 100% of embedding & 27B LLM time.",
        svg: `<svg viewBox="0 0 320 132" xmlns="http://www.w3.org/2000/svg" font-family="ui-sans-serif,system-ui,sans-serif">
          <text x="14" y="28" fill="#cbd5e1" font-size="9.5" font-weight="700">Full AI Pipeline (~9.0 s GPU)</text>
          <rect x="14" y="36" width="286" height="22" rx="5" fill="#581c87" stroke="#a855f7"/>
          <text x="157" y="51" fill="#f3e8ff" font-size="9" font-weight="700" text-anchor="middle">Embed + KNN + Harness + Prompt 2</text>
          <text x="14" y="82" fill="#fca5a5" font-size="9.5" font-weight="700">Dropped / Satire / 403 (0.0 s GPU)</text>
          <rect x="14" y="90" width="16" height="22" rx="5" fill="#ef4444"/>
          <text x="38" y="105" fill="#fecaca" font-size="9.5" font-weight="700">0 ms GPU · logged for audit in Pipeline &amp; Articles</text>
        </svg>`
      },
      {
        title: "2. Audit & Recovery",
        caption: "Skipped articles stay visible in Pipeline & Articles; failing feeds retry automatically after backoff.",
        svg: `<svg viewBox="0 0 320 132" xmlns="http://www.w3.org/2000/svg" font-family="ui-sans-serif,system-ui,sans-serif">
          <rect x="14" y="18" width="136" height="92" rx="7" fill="#1e293b" stroke="#ef4444"/>
          <text x="82" y="38" fill="#fca5a5" font-size="9.5" font-weight="700" text-anchor="middle">Article Skipped</text>
          <text x="82" y="56" fill="#cbd5e1" font-size="8.5" text-anchor="middle">status = 'skipped'</text>
          <text x="82" y="72" fill="#94a3b8" font-size="8.5" text-anchor="middle">Visible in /analytics</text>
          <text x="82" y="88" fill="#94a3b8" font-size="8.5" text-anchor="middle">Pruned after 30 days</text>
          <rect x="170" y="18" width="136" height="92" rx="7" fill="#1e293b" stroke="#10b981"/>
          <text x="238" y="38" fill="#6ee7b7" font-size="9.5" font-weight="700" text-anchor="middle">Feed Recovery</text>
          <text x="238" y="56" fill="#cbd5e1" font-size="8.5" text-anchor="middle">Retries at next_fetch_at</text>
          <text x="238" y="72" fill="#94a3b8" font-size="8.5" text-anchor="middle">200 OK resets failures=0</text>
          <text x="238" y="88" fill="#94a3b8" font-size="8.5" text-anchor="middle">Re-enable resumes queue</text>
        </svg>`
      }
    ],
    fasttrack: [
      {
        title: "1. Two Shortcuts",
        caption: "Two different gates feed Fast-Track: cross-feed duplicates skip ALL AI (0 LLM), while junk/copy skips bypass Harness & Prompt 2 (~8s saved).",
        svg: `<svg viewBox="0 0 320 132" xmlns="http://www.w3.org/2000/svg" font-family="ui-sans-serif,system-ui,sans-serif">
          <rect x="10" y="14" width="190" height="44" rx="7" fill="#064e3b" stroke="#10b981"/>
          <text x="105" y="32" fill="#6ee7b7" font-size="9.5" font-weight="700" text-anchor="middle">From 03 · Duplicate</text>
          <text x="105" y="46" fill="#d1fae5" font-size="8.5" text-anchor="middle">0 Embed · 0 LLM · ~0.05 s</text>
          <rect x="10" y="72" width="190" height="44" rx="7" fill="#451a03" stroke="#fbbf24"/>
          <text x="105" y="90" fill="#fde68a" font-size="9.5" font-weight="700" text-anchor="middle">From 04 · Junk / Copy Skip</text>
          <text x="105" y="104" fill="#fef3c7" font-size="8.5" text-anchor="middle">1 Verify · 0 Harness/P2 · ~2.0 s</text>
          <line x1="200" y1="36" x2="228" y2="62" stroke="#10b981" stroke-width="1.8"/>
          <line x1="200" y1="94" x2="228" y2="68" stroke="#fbbf24" stroke-width="1.8"/>
          <rect x="230" y="42" width="80" height="46" rx="7" fill="#0f2942" stroke="#10b981"/>
          <text x="270" y="62" fill="#fff" font-size="9.5" font-weight="700" text-anchor="middle">06 SQLite</text>
          <text x="270" y="76" fill="#6ee7b7" font-size="8.2" text-anchor="middle">Direct attach</text>
        </svg>`
      },
      {
        title: "2. Copy-Skip Rule",
        caption: "A full-text reprint only skips Prompt 2 if cosine >= 0.90 AND every single word is already in an existing member. One new word = runs normally!",
        svg: `<svg viewBox="0 0 320 132" xmlns="http://www.w3.org/2000/svg" font-family="ui-sans-serif,system-ui,sans-serif">
          <ellipse cx="132" cy="64" rx="92" ry="44" fill="rgba(16,185,129,0.14)" stroke="#10b981" stroke-width="1.6"/>
          <text x="132" y="34" fill="#6ee7b7" font-size="9" font-weight="700" text-anchor="middle">Existing Story Article Words</text>
          <ellipse cx="132" cy="74" rx="54" ry="22" fill="rgba(251,191,36,0.22)" stroke="#fbbf24" stroke-width="1.6"/>
          <text x="132" y="78" fill="#fef3c7" font-size="9" font-weight="700" text-anchor="middle">New Reprint (⊆)</text>
          <rect x="236" y="40" width="74" height="48" rx="7" fill="#1e293b" stroke="#fbbf24"/>
          <text x="273" y="60" fill="#fde68a" font-size="9" font-weight="700" text-anchor="middle">sim &gt;= 0.90</text>
          <text x="273" y="75" fill="#cbd5e1" font-size="8.2" text-anchor="middle">0 new words</text>
        </svg>`
      }
    ]
  };

  const CAMERAS = {
    overview: { yaw: -0.14, pitch: 0.78, dist: 1620, tx: -10,  ty: 0,  tz: 30 },
    ingest:   { yaw: -0.16, pitch: 0.64, dist: 760,  tx: -410, ty: 10, tz: 20 },
    ai:       { yaw: -0.12, pitch: 0.64, dist: 700,  tx:  70,  ty: 10, tz: 20 },
    serve:    { yaw:  0.14, pitch: 0.64, dist: 680,  tx:  470, ty: 10, tz: -10 }
  };

  // --- 8-Stage Algorithm Scene: "From RSS to Sorted List" ------------------
  const ALGO_ZONES = [
    { id: "az1", label: "STEPS 1–3 · GATHER & CLEAN ARTICLES",       color: "#38bdf8", x: -370, z: -55, w: 540, d: 185, y: 0 },
    { id: "az2", label: "STEPS 4–6 · GROUP & SUMMARIZE STORIES",     color: "#a855f7", x:  240, z: -55, w: 540, d: 185, y: 0 },
    { id: "az3", label: "STEPS 7–8 · RANK & BALANCE YOUR FEED",      color: "#10b981", x:  -65, z: 145, w: 720, d: 165, y: 0 }
  ];

  const ALGO_NODES = [
    {
      id: "s1", stepNo: "01", zone: "az1", label: "Fetch News", sub: "Check feeds for updates",
      x: -560, y: 24, z: -95, w: 136, h: 46, d: 68, color: "#38bdf8",
      file: "app/ingest.py",
      desc: "Checks subscribed news websites every 5 minutes. If a site hasn't published anything new, it skips it in milliseconds; if a site is down or blocking requests, it automatically waits longer before retrying.",
      sample: {
        stage: "Step 1 · Check News Feeds",
        input:  "Reuters Energy feed (checked every 5 min)",
        action: "Found 1 brand-new article posted 14 minutes ago (short 64-word preview)",
        output: '"EU Grid Operators Approve €14B Cross-Border Battery Storage Plan"'
      },
      io: [
        "Subscribed news feeds that are due for a check",
        "Ask if anything changed (skip if unchanged; pause broken feeds)",
        "Brand-new articles ready to read"
      ],
      metrics: [["Every 5 min", "Feed check"], ["Up to 6 h", "Pause on errors"]],
      rules: [
        ["Instant skip when unchanged", "HTTP 304 (ETag / Last-Modified) skips parsing and AI completely."],
        ["Safe fetching", "SSRF-protected public-IP requests with a 5 MB size cap."]
      ],
      vizRef: "poll"
    },
    {
      id: "s2", stepNo: "02", zone: "az1", label: "Read & Filter", sub: "Skip paywalls & satire",
      x: -375, y: 24, z: -95, w: 136, h: 46, d: 68, color: "#0ea5e9",
      file: "app/ingest.py · content_quality.py",
      desc: "If a feed only gives a short teaser, NewsCompact downloads and cleans the full article text. Broken pages, paywall notices, and satire sites (like The Onion or Der Postillon) are filtered out immediately before any AI runs.",
      sample: {
        stage: "Step 2 · Extract Full Text & Filter",
        input:  "Short 64-word teaser + article link",
        action: "Downloaded the full page, stripped ads/menus -> 612 clean words; not a paywall or satire",
        output: "Clean full article (612 words, English) -> ready for next step"
      },
      io: [
        "Raw feed item (headline, link, short preview)",
        "Fetch full article if preview < 100 words, then check for paywalls or satire",
        "Clean full article (or dropped before AI if broken/satire)"
      ],
      metrics: [["< 100 words", "Fetches full page"], ["0 AI cost", "Paywall / satire drop"]],
      rules: [
        ["Quality gate", "Full articles get full scoring; short teasers are capped at quality 6/10."],
        ["Hard drop", "Paywalls, captchas, and satire domains are skipped with zero GPU time."]
      ],
      vizRef: "clean"
    },
    {
      id: "s3", stepNo: "03", zone: "az1", label: "Remove Copies", sub: "Catch duplicate reprints",
      x: -190, y: 24, z: -95, w: 138, h: 46, d: 68, color: "#f59e0b",
      file: "app/dedup.py · pipeline.py",
      desc: "Many news sites republish the exact same wire story. Before using any AI, NewsCompact spots matching links and near-identical headlines so duplicates attach quietly without inflating the story's source count.",
      sample: {
        stage: "Step 3 · Spot Duplicates",
        input:  "Clean link (tracking tags removed) + normalized headline",
        action: "No matching link or headline in the last 3 days -> genuine new report from a trusted outlet",
        output: "Unique article -> enters the priority AI queue"
      },
      io: [
        "Clean article text and link",
        "Check recent history, cleaned URL, and matching headlines (72h window)",
        "Exact copy -> attach instantly (0 AI) | Unique -> send to AI"
      ],
      metrics: [["72 hours", "Duplicate window"], ["0 AI calls", "Reprint handling"]],
      rules: [
        ["Fair source counts", "Wire copies attach as duplicates without inflating independent outlet count."],
        ["Trusted sources first", "Higher-trust journalism is processed ahead of low-trust social feeds."]
      ],
      vizRef: "dedup"
    },
    {
      id: "s4", stepNo: "04", zone: "az2", label: "Group by Event", sub: "Match same-story articles",
      x: 65, y: 24, z: -95, w: 146, h: 46, d: 68, color: "#a855f7",
      file: "app/clustering.py",
      desc: "Instead of showing 12 separate articles about the same event, the AI compares the article's meaning against recent stories (and can even revive older stories) to confirm whether it belongs to an existing story or starts a new one.",
      sample: {
        stage: "Step 4 · Match to Existing Story",
        input:  "Headline + opening paragraph turned into a meaning fingerprint",
        action: "Found a very similar active story (#4182) -> AI double-checks: yes, same event with a new update!",
        output: "Attached as a new update to Story #4182 (now covered by 5 outlets)"
      },
      io: [
        "Unique article (headline + opening paragraph)",
        "Find similar stories by meaning, then verify with AI that it's the exact same event",
        "Join existing story | Start new story | Link as related topic"
      ],
      metrics: [["Meaning search", "1024-d vectors"], ["2-step check", "Vector + AI verify"]],
      rules: [
        ["Same event only", "Only exact matches or new developments merge; loosely related stories stay separate with a link."],
        ["Copy-skip guard", "Near word-for-word reprints attach without rewriting the summary."]
      ],
      vizRef: "cluster"
    },
    {
      id: "s5", stepNo: "05", zone: "az2", label: "Write & Translate", sub: "Summary, language & FTS5",
      x: 255, y: 24, z: -95, w: 146, h: 46, d: 68, color: "#9333ea",
      file: "app/harness.py · story.py · translate.py",
      desc: "Rates reporting quality (1–10) and article language, writes one neutral headline and summary with 365-day memory, rewrites into the majority language only at ≥65% share and +2 lead, and eagerly generates target translations (indexed in FTS5). Live user chats always get priority on the GPU.",
      sample: {
        stage: "Step 5 · Rate Quality, Summarize & Translate",
        input:  "Story #4182 + new Reuters report + background history",
        action: "Rated quality 8.4/10 (en) -> updated neutral summary + eager DE translation",
        output: "Quality 8.4/10 · Urgency 7/10 · Entities: EU, ENTSO-E · Translated: de"
      },
      io: [
        "Grouped articles + existing summary + long-term story memory",
        "Rate quality & language, synthesize neutral summary, translate missing target languages",
        "Updated story card + searchable translations + 'New since you read it' bullets"
      ],
      metrics: [["≤ 800 chars", "Concise summary"], ["65% / +2", "Language rewrite"]],
      rules: [
        ["Smart freshness", "Minor wording tweaks barely bump a story; major new facts bring it back to the top."],
        ["Chat Fast-Lane", "Background writing & translation pause automatically whenever someone asks a live chat question."]
      ],
      vizRef: "write"
    },
    {
      id: "s6", stepNo: "06", zone: "az2", label: "Check Alerts", sub: "Quiet watches & banner",
      x: 440, y: 24, z: -95, w: 138, h: 46, d: 68, color: "#ec4899",
      file: "app/watches.py",
      desc: "Right after a story is updated, NewsCompact checks your personal Watches (followed story, project/entity, or plain-English condition) and shows active alerts right above your Stories feed — with opt-in ntfy push only where you want it.",
      sample: {
        stage: "Step 6 · Check Personal Watches",
        input:  'Updated Story #4182 vs. your active Watches',
        action: 'Matched Watch "OpenSSH · New release" -> AI confirms condition is met',
        output: "1 clean alert shown above Stories + Settings -> Alerts (once per story)"
      },
      io: [
        "Updated story + extracted people/organizations",
        "Fast entity/topic pre-check -> AI confirmation only on likely matches",
        "Once-per-story alert in Stories banner + Alerts tab (optional ntfy push)"
      ],
      metrics: [["2-step check", "Fast filter first"], ["Opt-in push", "Quiet by default"]],
      rules: [
        ["Low overhead", "The AI only runs on a Watch when the fast topic/entity check matches first."],
        ["No alert spam", "Entity & topic watches fire at most once per story; ntfy push is opt-in per watch."]
      ],
      vizRef: "db"
    },
    {
      id: "s7", stepNo: "07", zone: "az3", label: "Score Importance", sub: "Quality, sources, freshness",
      x: 110, y: 26, z: 165, w: 162, h: 50, d: 72, color: "#10b981",
      file: "app/scoring.py · semantic_profile.py",
      desc: "Every active story gets a transparent 0–100 priority score combining reporting quality, how many independent outlets cover it, urgency, impact, and how fresh it is. 'For You' gently adjusts the score using your chosen tags, votes, and location — never hidden click tracking.",
      sample: {
        stage: "Step 7 · Calculate Priority (0–100)",
        input:  "Quality 8.4 · 5 independent outlets · Urgency 7 · 2.5h old · Your tag #energy",
        action: "Public score = 68.6 -> Personal boost from #energy & profile -> 81.4 / 100",
        output: "Everyone: 68.6/100 · For You: 81.4/100 (click any card to inspect exact points)"
      },
      io: [
        "Active stories from the last 7 days + your explicit preferences",
        "Combine quality, independent sources, urgency, freshness (+ your tags & location)",
        "0–100 Priority score with full visible breakdown on every card"
      ],
      metrics: [["0–100", "Priority score"], ["Zero tracking", "Explicit prefs only"]],
      rules: [
        ["No clickbait traps", "Low-trust single-source feeds can't hijack the top spots with generic tags."],
        ["Hard mute", "Setting a tag to −10 hides matching stories from 'For You' completely."]
      ],
      vizRef: "serve"
    },
    {
      id: "s8", stepNo: "08", zone: "az3", label: "Balance Feed", sub: "Avoid repetitive topics",
      x: -240, y: 26, z: 165, w: 166, h: 50, d: 72, color: "#34d399",
      file: "app/diversity.py",
      desc: "Before showing your feed, a final diversity pass makes sure you don't see five near-identical stories back-to-back. If two stories are very similar, the second one slides a few spots down so your top headlines cover a healthy mix of topics.",
      sample: {
        stage: "Step 8 · Balance Topic Variety",
        input:  "#1 EU Battery Plan (81.4), #2 German Battery Follow-up (78.0, very similar), #3 Open AI Model (74.2)",
        action: "Spots that #2 is too close to #1 -> moves #3 (AI Model) up to #2 for better variety",
        output: "Final Feed: #1 EU Battery Plan, #2 Open AI Model, #3 ECB Rates, #4 German Battery"
      },
      io: [
        "Top 150 highest-scoring stories",
        "Compare each story against the ones already placed above it (MMR diversity)",
        "Your final balanced feed, Quick Heads Up brief & Podcasts"
      ],
      metrics: [["Top 150", "Balanced pool"], ["82% / 18%", "Importance vs. variety"]],
      rules: [
        ["No topic fatigue", "Near-duplicate angles and single-outlet floods are gently spaced apart."],
        ["Transparent moves", "Every story moved for variety notes which story sits above it in its inspector."]
      ],
      vizRef: "serve"
    },
    {
      id: "dropped", stepNo: "✕", zone: "az1", label: "Skipped / Paused", sub: "Paywall · satire · error",
      x: -480, y: 18, z: 145, w: 132, h: 38, d: 58, color: "#ef4444",
      file: "app/ingest.py · content_quality.py",
      desc: "Clean early exit before any AI runs: paywalled/broken pages, known satire sites (like The Onion or Der Postillon), or feeds that repeatedly fail (automatically paused up to 6 hours).",
      sample: {
        stage: "Early Exit · Zero AI Spent",
        input:  "Blocked paywall page or satire article",
        action: "Caught by fast rules before the AI queue -> marked skipped",
        output: "0 seconds of AI time wasted; feed keeps moving smoothly"
      },
      io: [
        "Broken page, satire site, or failing feed",
        "Fast rule-based check (no AI)",
        "Skipped cleanly or paused with automatic retry later"
      ],
      metrics: [["0 s AI", "Instant exit"], ["Up to 6 h", "Error pause"]],
      rules: [
        ["Zero wasted compute", "Broken and satire articles never reach embeddings or LLM calls."],
        ["Self-healing", "Paused feeds retry automatically once the backoff window expires."]
      ],
      vizRef: "dropped"
    },
    {
      id: "fasttrack", stepNo: "⚡", zone: "az2", label: "Instant Attach", sub: "Duplicate shortcut (0 AI)",
      x: 345, y: 18, z: 145, w: 136, h: 38, d: 58, color: "#10b981",
      file: "app/dedup.py · pipeline.py",
      desc: "Shortcut for syndicated wire copies and near-identical reprints: attaches the article straight to its existing story without rewriting the summary or inflating independent source counts.",
      sample: {
        stage: "Fast-Track · Duplicate Shortcut",
        input:  "Wire reprint with matching link or headline",
        action: "Linked directly to existing Story #4182 -> skips summary rewrite (~8s saved)",
        output: "Attached cleanly without duplicate clutter or wasted AI"
      },
      io: [
        "Exact copy (Step 3) or word-subset reprint (Step 4)",
        "Bypass summary rewrite and attach directly to existing story",
        "Saved in SQLite in milliseconds with 0 extra AI calls"
      ],
      metrics: [["0–1 AI", "Shortcut cost"], ["~8 s saved", "Per copy skipped"]],
      rules: [
        ["Honest source count", "Wire copies don't inflate how many independent outlets covered a story."],
        ["Instant speed", "Cross-feed duplicates skip the entire AI stage."]
      ],
      vizRef: "fasttrack"
    }
  ];

  const ALGO_EDGES = [
    { from: "s1", to: "s2", color: "#38bdf8", label: "new articles" },
    { from: "s2", to: "s3", color: "#0ea5e9", label: "clean text" },
    { from: "s3", to: "s4", color: "#f59e0b", label: "unique items" },
    { from: "s4", to: "s5", color: "#a855f7", label: "grouped story" },
    { from: "s5", to: "s6", color: "#ec4899", label: "summary + facts" },
    { from: "s6", to: "s7", color: "#10b981", label: "active stories" },
    { from: "s7", to: "s8", color: "#34d399", label: "scored list" },
    { from: "s1", to: "dropped",   color: "#fb7185", dashed: true, label: "feed error" },
    { from: "s2", to: "dropped",   color: "#ef4444", dashed: true, label: "paywall / satire" },
    { from: "s3", to: "fasttrack", color: "#10b981", dashed: true, label: "duplicate (0 AI)" },
    { from: "s4", to: "fasttrack", color: "#fbbf24", dashed: true, label: "copy skip" },
    { from: "fasttrack", to: "s7", color: "#34d399", dashed: true, label: "already ranked" }
  ];

  const ALGO_CAMERAS = {
    overview: { yaw: -0.06, pitch: 1.04, dist: 1520, tx: -55,  ty: 0,  tz: 30 },
    ingest:   { yaw: -0.14, pitch: 0.78, dist: 760,  tx: -370, ty: 10, tz: -40 },
    ai:       { yaw:  0.12, pitch: 0.78, dist: 760,  tx:  240, ty: 10, tz: -40 },
    serve:    { yaw: -0.04, pitch: 0.78, dist: 760,  tx:  -65, ty: 10, tz: 155 }
  };

  const UNIFIED_JOURNEYS = {
    full: {
      color: "#38bdf8",
      label: "1. Full Journey (Steps 1–8)",
      steps: [
        ["s1", "1 · Fetch News",       "Reuters publishes a new article about a €14B EU battery grid plan. NewsCompact spots it during its 5-minute check."],
        ["s2", "2 · Read & Filter",    "The feed only had a short teaser, so NewsCompact downloads the full 612-word article and confirms it's real news (not satire or a paywall)."],
        ["s3", "3 · Remove Copies",    "Checks recent links and headlines to confirm this isn't a wire reprint, then puts it in the priority queue."],
        ["s4", "4 · Group by Event",   "Finds an existing story about the same EU grid plan and confirms with AI that this is a fresh development — now 5 outlets cover it."],
        ["s5", "5 · Write Summary",    "Rates the reporting quality (8.4/10), refreshes the neutral summary with the new €14B approval, and extracts key organizations."],
        ["s6", "6 · Check Alerts",     "Checks your personal Watches, sees it matches 'EU energy grid deals', and creates a single clean alert."],
        ["s7", "7 · Score Importance", "Combines quality, 5 independent sources, urgency, freshness, and your #energy interest -> 81.4 / 100 in 'For You'."],
        ["s8", "8 · Balance Feed",     "Keeps the EU Battery story at #1 and gently spaces out a very similar follow-up so #2 is a fresh topic instead."]
      ]
    },
    update: {
      color: "#c084fc",
      label: "2. Story Update",
      steps: [
        ["s1", "1 · New Report",       "A second news outlet publishes a major new development on a story you already read."],
        ["s2", "2 · Full Text Clean",  "Full article is extracted cleanly and passes the quality gate."],
        ["s3", "3 · Unique Report",    "New URL and headline — not a wire copy, so it enters the AI queue."],
        ["s4", "4 · Matched Story",    "Vector search + AI Verifier confirm it's a continuing development of the existing story."],
        ["s5", "5 · Summary Updated",  "AI adds the new facts and marks it as a major update (significance ≥ 2)."],
        ["s7", "7 · Freshness Boost",  "Story score refreshes and resurfaces for readers with 'New since you read it' bullets."],
        ["s8", "8 · Back in Feed",     "Placed cleanly into the balanced feed without duplicating the older card."]
      ]
    },
    duplicate: {
      color: "#10b981",
      label: "3. Duplicate Copy (0 AI)",
      steps: [
        ["s1", "1 · Feed Poll",        "Another news site republishes the exact same syndicated wire article."],
        ["s2", "2 · Read & Filter",    "Article text is cleaned normally."],
        ["s3", "3 · Copy Caught!",     "Matching cleaned URL or headline within 72 hours catches the reprint immediately."],
        ["fasttrack", "⚡ Instant Attach", "Takes the zero-AI shortcut — attaches straight to the original story without inflating outlet count."],
        ["s7", "7 · Already Ranked",   "Original story stays cleanly ranked with zero duplicate clutter."]
      ]
    },
    blocked: {
      color: "#ef4444",
      label: "4. Paywall / Satire",
      steps: [
        ["s1", "1 · Feed Poll",        "A feed returns a paywalled stub or an article from a known satire site (e.g. Der Postillon)."],
        ["s2", "2 · Caught by Gate",   "Fast rule-based filter flags it as broken/paywall or satire before any AI runs."],
        ["dropped", "✕ Skipped (0 AI)","Exits cleanly before the AI queue — zero GPU time wasted."]
      ]
    },
    notmod: {
      color: "#22d3ee",
      label: "5. Unchanged Feed (304)",
      steps: [
        ["s1", "1 · Quick Check",      "Sends a conditional check asking the website if anything changed since 5 minutes ago."],
        ["s1", "304 Unchanged — Done!","Website confirms nothing is new — finished in milliseconds with zero parsing or AI."]
      ]
    }
  };

  const DE_P3D = {
    zones: {
      az1: "SCHRITTE 1–3 · ARTIKEL SAMMELN & BEREINIGEN",
      az2: "SCHRITTE 4–6 · STORYS GRUPPIEREN & ZUSAMMENFASSEN",
      az3: "SCHRITTE 7–8 · BEWERTEN & FEED AUSBALANCIEREN",
    },
    edges: {
      "new articles": "neue Artikel",
      "clean text": "sauberer Text",
      "unique items": "einzigartig",
      "grouped story": "gruppierte Story",
      "summary + facts": "Fakten + Text",
      "active stories": "aktive Storys",
      "scored list": "bewertete Liste",
      "feed error": "Feed-Fehler",
      "paywall / satire": "Paywall / Satire",
      "duplicate (0 AI)": "Duplikat (0 KI)",
      "copy skip": "Kopie überspr.",
      "already ranked": "bereits gerankt",
    },
    nodes: {
      s1: {
        label: "News abrufen", sub: "Feeds auf Neues prüfen",
        desc: "Prüft abonnierte Feeds und Quellen-Plugins alle 5 Minuten. Hat sich nichts geändert, wird in Millisekunden übersprungen; fehlerhafte Quellen pausieren automatisch länger.",
        sample: { input: "Reuters-Energy-Feed (Prüfung alle 5 Min.)", action: "1 brandneuer Artikel vor 14 Min. gefunden (kurzer 64-Wörter-Teaser)", output: "„EU-Netzbetreiber billigen 14-Mrd.-€-Batteriespeicherplan“" },
        io: ["Fällige abonnierte Feeds & Plugins", "Bedingter Abruf (bei 304 sofort fertig; Fehler pausieren)", "Neue Artikel bereit zur Extraktion"],
        metrics: [["Alle 5 Min.", "Feed-Check"], ["Bis zu 6 Std.", "Fehler-Pause"]],
        rules: [["Sofortiger Skip bei 304", "HTTP 304 (ETag / Last-Modified) spart Parsing und KI komplett."], ["Sicherer Abruf", "SSRF-geschützte Public-IP-Requests mit 5-MB-Limit."]],
      },
      s2: {
        label: "Lesen & Filtern", sub: "Paywalls & Satire raus",
        desc: "Bei kurzen Teasern lädt NewsCompact den sauberen Volltext. Fehlerseiten, Paywall-Hinweise und Satire-Portale (z. B. Der Postillon, The Onion) werden vor jeder KI aussortiert.",
        sample: { input: "Kurzer 64-Wörter-Teaser + Artikel-Link", action: "Volltext geladen, Werbung/Menüs entfernt → 612 saubere Wörter; keine Paywall/Satire", output: "Sauberer Volltext (612 Wörter) → bereit für Schritt 3" },
        io: ["Roher Feed-Eintrag (Titel, Link, Vorschau)", "Volltext bei < 100 Wörtern laden, Paywalls & Satire prüfen", "Sauberer Volltext (oder vor der KI verworfen)"],
        metrics: [["< 100 Wörter", "Lädt Volltext"], ["0 KI-Kosten", "Paywall/Satire raus"]],
        rules: [["Qualitätsfilter", "Volltexte bekommen volle Bewertung; kurze Teaser max. 6/10."], ["Harter Abbruch", "Paywalls, Captchas und Satire verbrauchen 0 GPU-Zeit."]],
      },
      s3: {
        label: "Kopien entfernen", sub: "Duplikate erkennen",
        desc: "Viele Portale übernehmen dieselbe Agenturmeldung. Vor jedem KI-Einsatz erkennt NewsCompact identische Links und Titel, damit Kopien still angehängt werden, ohne die Quellenzahl aufzublähen.",
        sample: { input: "Bereinigter Link (ohne Tracking) + normalisierte Schlagzeile", action: "Kein passender Link/Titel in den letzten 72 Std. → echte neue Meldung", output: "Einzigartiger Artikel → ab in die Prioritäts-Warteschlange" },
        io: ["Sauberer Artikeltext und Link", "Prüft Historie, kanonische URL und ähnliche Titel (72 Std.)", "Exakte Kopie → sofort anhängen (0 KI) | Neu → zur KI"],
        metrics: [["72 Stunden", "Duplikat-Fenster"], ["0 KI-Aufrufe", "Agentur-Kopie"]],
        rules: [["Faire Quellenzahl", "Agentur-Übernahmen blähen unabhängige Medien nicht auf."], ["Vertrauen zuerst", "Hochwertige Medien werden vor Social-Feeds verarbeitet."]],
      },
      s4: {
        label: "Nach Event gruppieren", sub: "Gleiche Story finden",
        desc: "Statt 12 einzelne Artikel zum selben Ereignis zu zeigen, vergleicht die KI die Bedeutung per Vektor-Suche (inkl. Wiederbelebung älterer Storys) und prüft gezielt, ob es dasselbe Event ist.",
        sample: { input: "Schlagzeile + Einstieg als Bedeutungs-Vektor (1024-d)", action: "Sehr ähnliche aktive Story (#4182) gefunden → KI bestätigt: gleiches Event mit Update!", output: "Als Update an Story #4182 angehängt (jetzt 5 Quellen)" },
        io: ["Einzigartiger Artikel (Titel + Einstieg)", "Ähnliche Storys suchen, dann per KI-Verifier prüfen", "An Story anhängen | Neue Story | Als verwandt verknüpfen"],
        metrics: [["Bedeutungssuche", "1024-d Vektoren"], ["2-Stufen-Check", "Vektor + KI-Prüfung"]],
        rules: [["Nur gleiches Event", "Nur exakte Treffer/Entwicklungen verschmelzen; Verwandtes wird nur verlinkt."], ["Kopie-Schutz", "Wortgleiche Nachdrucke hängen an, ohne die Zusammenfassung neu zu schreiben."]],
      },
      s5: {
        label: "Schreiben & Übersetzen", sub: "Fakten, Sprache & FTS5",
        desc: "Bewertet Qualität (1–10) und Sprache, schreibt eine neutrale Zusammenfassung mit 365-Tage-Gedächtnis, prüft Mehrheitssprache (≥65 % & +2) und übersetzt Zielsprachen direkt mit. Live-Chats haben immer GPU-Vorrang.",
        sample: { input: "Story #4182 + neuer Reuters-Bericht + Hintergrund", action: "Qualität 8,4/10 → neutrale Zusammenfassung aktualisiert + DE-Übersetzung erzeugt", output: "Qualität 8,4/10 · Dringlichkeit 7/10 · Entitäten: EU, ENTSO-E · Übersetzt: de" },
        io: ["Gruppierte Artikel + bisherige Story + Langzeitgedächtnis", "Qualität & Sprache prüfen, neutral zusammenfassen, Zielsprachen übersetzen", "Aktualisierte Story + durchsuchbare Übersetzungen + „Neu seit gelesen“-Punkte"],
        metrics: [["≤ 800 Zeichen", "Kompakte Story"], ["65 % / +2", "Sprach-Regel"]],
        rules: [["Smarte Aktualität", "Kleine Korrekturen pushen kaum; wesentliche neue Fakten holen die Story hoch."], ["Chat-Vorrang", "Hintergrund-KI pausiert sofort, sobald ein Live-Chat fragt."]],
      },
      s6: {
        label: "Alarme prüfen", sub: "Leise Watches & Banner",
        desc: "Prüft nach jedem Story-Update deine persönlichen Watches (Story, Projekt/Entität oder Freitext-Bedingung) und zeigt aktive Alarme direkt oben im Feed — Push per ntfy nur, wo du es einschaltest.",
        sample: { input: "Aktualisierte Story #4182 vs. aktive Watches", action: "Treffer bei Watch „OpenSSH · Neues Release“ → KI bestätigt Bedingung", output: "1 sauberer Alarm oben in Storys + Einstellungen → Alarme (einmal pro Story)" },
        io: ["Aktualisierte Story + erkannte Personen/Projekte", "Schneller Entitäten-/Themen-Vorfilter → KI-Prüfung nur bei Treffern", "Einmaliger Alarm im Story-Banner + Alarme-Tab (optional ntfy)"],
        metrics: [["2-Stufen-Filter", "Erst schnell prüfen"], ["Opt-in Push", "Standardmäßig leise"]],
        rules: [["Kaum Overhead", "KI läuft nur, wenn der schnelle Vorfilter anschlägt."], ["Kein Alarm-Spam", "Maximal ein Alarm pro Story; ntfy-Push pro Watch wählbar."]],
      },
      s7: {
        label: "Wichtigkeit bewerten", sub: "Qualität, Quellen, Aktualität",
        desc: "Jede aktive Story erhält einen transparenten 0–100-Score aus Qualität, unabhängigen Quellen, Dringlichkeit, Tragweite und Aktualität. „Für dich“ ergänzt sanft deine Tags, Votes und Region — ohne verstecktes Klick-Tracking.",
        sample: { input: "Qualität 8,4 · 5 Quellen · Dringlichkeit 7 · 2,5 Std. alt · Dein Tag #energy", action: "Öffentlich = 68,6 → persönlicher Boost durch #energy & Profil → 81,4 / 100", output: "Alle: 68,6/100 · Für dich: 81,4/100 (Details auf jeder Karte)" },
        io: ["Aktive Storys der letzten 7 Tage + deine expliziten Einstellungen", "Qualität, unabhängige Quellen, Dringlichkeit & Aktualität (+ Tags/Region) verbinden", "0–100-Score mit vollständig sichtbarer Aufschlüsselung"],
        metrics: [["0–100", "Prioritäts-Score"], ["Kein Tracking", "Nur explizite Prefs"]],
        rules: [["Keine Clickbait-Fallen", "Einzelne schwache Feeds kapern keine Top-Plätze."], ["Hartes Ausblenden", "Tag-Gewicht −10 blendet passende Storys in „Für dich“ komplett aus."]],
      },
      s8: {
        label: "Feed ausbalancieren", sub: "Themen-Dopplungen vermeiden",
        desc: "Ein abschließender Vielfalts-Durchlauf verhindert, dass fünf fast gleiche Storys direkt hintereinander kleben. Sehr ähnliche Meldungen rücken ein paar Plätze nach unten für einen ausgewogenen Themen-Mix.",
        sample: { input: "#1 EU-Batterieplan (81,4), #2 Deutsche Batterie-Reaktion (78,0, sehr ähnlich), #3 Open-AI-Modell (74,2)", action: "Erkennt hohe Ähnlichkeit von #2 zu #1 → zieht #3 (KI-Modell) auf Platz #2", output: "Fertiger Feed: #1 EU-Batterieplan, #2 Open-AI-Modell, #3 EZB-Zinsen, #4 Batterie-Reaktion" },
        io: ["Top-150-Storys nach Score", "Vergleicht jede Story mit den bereits platzierten (MMR-Vielfalt)", "Dein ausgewogener Feed, Quick Heads Up & Podcasts"],
        metrics: [["Top 150", "Ausgleichs-Pool"], ["82 % / 18 %", "Wichtigkeit vs. Vielfalt"]],
        rules: [["Kein Themen-Einheitsbrei", "Ähnliche Blickwinkel und Quellen-Fluten werden sanft gespreizt."], ["Nachvollziehbar", "Verschobene Storys zeigen im Inspector, welche Story darüber liegt."]],
      },
      dropped: {
        label: "Übersprungen / Pausiert", sub: "Paywall · Satire · Fehler",
        desc: "Sauberer Frühausstieg vor jeder KI: Paywall-/Fehlerseiten, bekannte Satire-Portale oder dauerhaft fehlerhafte Feeds (pausieren automatisch bis zu 6 Stunden).",
        sample: { input: "Blockierte Paywall-Seite oder Satire-Artikel", action: "Vor der KI-Warteschlange per Regel abgefangen → als übersprungen markiert", output: "0 Sekunden KI-Zeit verschwendet; Pipeline läuft flüssig weiter" },
        io: ["Fehlerseite, Satire-Portal oder gestörter Feed", "Schnelle Regelprüfung (ohne KI)", "Sauber übersprungen oder mit automatischem Retry pausiert"],
        metrics: [["0 s KI", "Sofortiger Ausstieg"], ["Bis zu 6 Std.", "Fehler-Pause"]],
        rules: [["Keine Verschwendung", "Fehler & Satire erreichen weder Embeddings noch LLM."], ["Selbstheilend", "Pausierte Feeds versuchen es nach Ablauf automatisch wieder."]],
      },
      fasttrack: {
        label: "Sofort anhängen", sub: "Duplikat-Abkürzung (0 KI)",
        desc: "Abkürzung für Agentur-Übernahmen und wortgleiche Kopien: hängt den Artikel direkt an die bestehende Story an, ohne die Zusammenfassung neu zu schreiben oder die Quellenzahl zu verfälschen.",
        sample: { input: "Agentur-Nachdruck mit passendem Link oder Titel", action: "Direkt mit Story #4182 verknüpft → spart kompletten Prompt-2-Lauf (~8 s)", output: "Sauber angehängt ohne doppelte Karten oder unnötige KI-Last" },
        io: ["Exakte Kopie (Schritt 3) oder Wort-Teilmenge (Schritt 4)", "Überspringt das Neuschreiben und hängt direkt an die Story an", "In Millisekunden in SQLite gespeichert mit 0 Extra-KI"],
        metrics: [["0–1 KI", "Abkürzungs-Kosten"], ["~8 s gespart", "Pro Kopie"]],
        rules: [["Ehrliche Quellenzahl", "Agentur-Kopien zählen nicht als zusätzliche unabhängige Medien."], ["Sofort fertig", "Feed-übergreifende Duplikate überspringen die gesamte KI."]],
      },
    },
    journeys: {
      full: {
        label: "1. Kompletter Ablauf (Schritte 1–8)",
        steps: [
          ["s1", "1 · News abrufen", "Reuters veröffentlicht einen Artikel über einen 14-Mrd.-€-EU-Batterieplan. NewsCompact entdeckt ihn beim 5-Minuten-Check."],
          ["s2", "2 · Lesen & Filtern", "Der Feed enthielt nur einen kurzen Teaser — NewsCompact lädt die 612 Wörter Volltext und prüft auf Paywall/Satire."],
          ["s3", "3 · Kopien entfernen", "Prüft Links und Titel der letzten 72 Std. — keine Kopie, also ab in die Prioritäts-Warteschlange."],
          ["s4", "4 · Nach Event gruppieren", "Findet eine aktive Story zum selben EU-Netzplan und bestätigt per KI: gleiches Event mit Update (jetzt 5 Quellen)."],
          ["s5", "5 · Schreiben & Übersetzen", "Bewertet die Qualität (8,4/10), aktualisiert die neutrale Zusammenfassung und übersetzt direkt ins Deutsche."],
          ["s6", "6 · Alarme prüfen", "Prüft persönliche Watches, findet einen Treffer und legt einen einzelnen sauberen Alarm an."],
          ["s7", "7 · Wichtigkeit bewerten", "Kombiniert Qualität, 5 unabhängige Quellen, Dringlichkeit, Aktualität und dein #energy-Interesse → 81,4 / 100 in „Für dich“."],
          ["s8", "8 · Feed ausbalancieren", "Hält die EU-Batterie-Story auf #1 und rückt eine sehr ähnliche Nachfolge-Meldung etwas nach unten für mehr Vielfalt."],
        ],
      },
      update: {
        label: "2. Story-Update",
        steps: [
          ["s1", "1 · Neuer Bericht", "Eine zweite Quelle meldet eine wesentliche neue Entwicklung zu einer bereits gelesenen Story."],
          ["s2", "2 · Volltext sauber", "Der Volltext wird sauber extrahiert und besteht den Qualitätsfilter."],
          ["s3", "3 · Echter Bericht", "Neue URL und Schlagzeile — keine Kopie, geht in die KI-Warteschlange."],
          ["s4", "4 · Story zugeordnet", "Vektorsuche + KI-Verifier erkennen eine laufende Weiterentwicklung der bestehenden Story."],
          ["s5", "5 · Update ergänzt", "Die KI ergänzt die neuen Fakten und stuft die Bedeutung als wesentlich ein (Signifikanz ≥ 2)."],
          ["s7", "7 · Aktualitäts-Boost", "Der Score steigt wieder und die Story taucht mit „Neu seit gelesen“-Punkten wieder auf."],
          ["s8", "8 · Zurück im Feed", "Wird sauber im ausgewogenen Feed platziert, ohne doppelte Karte."],
        ],
      },
      duplicate: {
        label: "3. Duplikat-Kopie (0 KI)",
        steps: [
          ["s1", "1 · Feed-Abruf", "Eine weitere Website übernimmt exakt dieselbe Agenturmeldung."],
          ["s2", "2 · Lesen & Filtern", "Der Text wird normal bereinigt."],
          ["s3", "3 · Kopie erkannt!", "Identische kanonische URL oder Schlagzeile innerhalb von 72 Std. fängt den Nachdruck sofort ab."],
          ["fasttrack", "⚡ Sofort anhängen", "Nimmt die 0-KI-Abkürzung — hängt direkt an der Original-Story, ohne die Quellenzahl aufzublähen."],
          ["s7", "7 · Bereits gerankt", "Die Original-Story bleibt sauber platziert, ganz ohne doppelten Ballast."],
        ],
      },
      blocked: {
        label: "4. Paywall / Satire",
        steps: [
          ["s1", "1 · Feed-Abruf", "Ein Feed liefert eine Paywall-Vorschau oder einen Artikel von einem Satire-Portal (z. B. Der Postillon)."],
          ["s2", "2 · Vom Filter gestoppt", "Schnelle Regeln markieren den Eintrag als Paywall/Fehler oder Satire — noch vor der KI."],
          ["dropped", "✕ Übersprungen (0 KI)", "Sauberer Ausstieg vor der Warteschlange — 0 GPU-Zeit verschwendet."],
        ],
      },
      notmod: {
        label: "5. Unveränderter Feed (304)",
        steps: [
          ["s1", "1 · Kurzer Check", "Fragt per bedingtem Request an, ob sich in den letzten 5 Minuten etwas geändert hat."],
          ["s1", "304 Unverändert — Fertig!", "Server bestätigt: nichts Neues — in Millisekunden erledigt ohne Parsing oder KI."],
        ],
      },
    },
    ui: {
      camOverview: "Übersicht",
      camIngest: "Schritte 1–3",
      camAi: "Schritte 4–6",
      camServe: "Schritte 7–8",
      focusOn: "Fokus: An",
      focusOff: "Fokus: Aus",
      play: "▶ Start",
      pause: "⏸ Pause",
      prev: "← Zurück",
      next: "Weiter →",
      sampleTrace: "Beispiel-Artikel (Live-Spur)",
      visualExplainer: "Visuelle Erklärung",
      views: "Ansichten",
      stageContract: "Ein- & Ausgabe dieser Stufe",
      keyRules: "Wichtige Regeln & Schwellen",
      journeyTitle: "8-Stufen-Ablauf: RSS → Sortierter Feed",
      labTitle: "Interaktives Scoring- (v2.1) & MMR-Vielfalts-Labor",
      labSub: "Verstelle unten die Signale von Story #1 und beobachte live die echte Formel 100 × Aktualität × soft_cap(Wert) und das MMR-Top-4-Reranking.",
      forYou: "Für dich",
      forEveryone: "Für alle",
      reset: "Zurücksetzen",
      formula: "Live-Formel-Aufschlüsselung",
      mmrTitle: "MMR Top-4-Umsortierung",
      impactScale: "Tragweite",
      storyStatus: "Story-Status",
      slQuality: "Berichtsqualität (1–10)",
      slOutlets: "Unabhängige Quellen",
      slUrgency: "Dringlichkeit (1–10)",
      slAge: "Alter in Stunden",
      slTag: "Dein Themen-Interesse (-1..+1)",
      slSem: "Profil-Ähnlichkeit (-1..+1)",
      slLambda: "Score vs. Themen-Vielfalt",
      barQuality: "Qualität (0,30)",
      barCoverage: "Quellenbreite (0,22)",
      barUrgency: "Dringlichkeit (0,16)",
      barOther: "Tragweite+Dynamik+Status (0,32)",
      barTag: "Tag-Affinität (±0,30)",
      barSemGeo: "Semantik + Region",
      pts: "Pkt.",
      raw: "Roh",
      similarTo: "ähnlich zu",
      stA: "EU-14-Mrd.-Batterieplan",
      stATag: "#energie · Gestellt",
      stB: "Deutsche Versorger zum EU-Plan",
      stBTag: "#energie · Ähnl. 0,86 zu A",
      stC: "Offene 27B-Coding-Modelle",
      stCTag: "#ki · vielfältig",
      stD: "EZB signalisiert vorsichtige Zinsen",
      stDTag: "#wirtschaft · vielfältig",
    },
  };

  function p3dIsDe() {
    return typeof I18n !== "undefined" && I18n.uiLang() === "de";
  }
  function p3dUi(key, enFallback) {
    return p3dIsDe() ? (DE_P3D.ui[key] || enFallback) : enFallback;
  }
  function trZone(z) {
    return p3dIsDe() && DE_P3D.zones[z.id] ? { ...z, label: DE_P3D.zones[z.id] } : z;
  }
  function trNode(n) {
    if (!p3dIsDe() || !DE_P3D.nodes[n.id]) return n;
    const o = DE_P3D.nodes[n.id];
    return { ...n, ...o, sample: o.sample ? { ...(n.sample || {}), ...o.sample } : n.sample };
  }
  function trEdge(e) {
    return p3dIsDe() && e.label && DE_P3D.edges[e.label] ? { ...e, label: DE_P3D.edges[e.label] } : e;
  }
  function trJourney(key) {
    const base = UNIFIED_JOURNEYS[key] || UNIFIED_JOURNEYS.full;
    if (!p3dIsDe() || !DE_P3D.journeys[key]) return base;
    return { ...base, ...DE_P3D.journeys[key] };
  }

  // --- Exact Ranking v2.1 & MMR Math (matches app/scoring.py & diversity.py) ---
  const IMPACT_MAP = { Local: 0.25, Regional: 0.45, National: 0.70, Global: 1.00 };
  const STATUS_MAP = { Breaking: 1.00, Ongoing: 0.60, Resolved: 0.15 };
  const HALFLIFE_MAP = { Breaking: 12, Ongoing: 30, Resolved: 12 };

  function softCap(x) {
    if (x <= 0) return 0;
    if (x <= 0.8) return x;
    return 0.8 + 0.2 * Math.tanh((x - 0.8) / 0.2);
  }

  function computeStoryScore(p, viewMode) {
    const q = Math.max(0, Math.min(1, p.quality / 10));
    const cov = 1 - Math.exp(-Math.max(0, p.outlets) / 2);
    const rawUrg = Math.max(0, Math.min(1, (p.urgency - 1) / 9));
    const urg = p.status === "Resolved" ? Math.min(0.65, rawUrg) : rawUrg;
    const imp = IMPACT_MAP[p.impact] ?? 0.45;
    const vel = p.velocity ?? 0.48;
    const st = STATUS_MAP[p.status] ?? 0.60;

    const pub = 0.30 * q + 0.22 * cov + 0.16 * urg + 0.12 * imp + 0.12 * vel + 0.08 * st;
    const tagTerm = viewMode === "personal" ? 0.20 * p.tagAffinity : 0;
    const semTerm = viewMode === "personal" ? 0.15 * p.semantic : 0;
    const geoTerm = viewMode === "personal" ? 0.08 * (p.geo ?? 0.5) : 0;
    const val = Math.max(0, pub + tagTerm + semTerm + geoTerm + (p.updateBoost ?? 0.036));
    const capped = softCap(val);
    const hl = HALFLIFE_MAP[p.status] ?? 30;
    const fresh = Math.pow(2, -Math.max(0, p.ageHours) / hl);
    const score = 100 * fresh * capped;
    return {
      score, pub, val, capped, fresh, hl,
      parts: {
        quality: 0.30 * q, coverage: 0.22 * cov, urgency: 0.16 * urg,
        impact: 0.12 * imp, velocity: 0.12 * vel, status: 0.08 * st,
        tag: tagTerm, semantic: semTerm, geo: geoTerm
      }
    };
  }

  function runMMR(stories, lambda) {
    const sorted = stories.map((s) => ({ ...s })).sort((a, b) => b.score - a.score);
    sorted.forEach((s, i) => { s.rawRank = i + 1; });
    const topScore = Math.max(1e-6, sorted[0]?.score || 1);
    const pool = [...sorted];
    const picked = [];
    const outletCounts = {};

    while (pool.length) {
      let bestIdx = 0;
      let bestMmr = -Infinity;
      let bestSim = 0;
      let bestSimTitle = null;

      for (let i = 0; i < pool.length; i++) {
        const cand = pool[i];
        let maxSim = 0;
        let simTitle = null;
        for (const prev of picked) {
          const sim = cand.sims[prev.id] || 0;
          if (sim > maxSim) { maxSim = sim; simTitle = prev.short; }
        }
        const nOutlet = outletCounts[cand.outlet] || 0;
        const outletDecay = Math.pow(0.82, nOutlet);
        const rel = (cand.score / topScore) * outletDecay;
        const mmr = lambda * rel - (1 - lambda) * maxSim;
        if (mmr > bestMmr) {
          bestMmr = mmr;
          bestIdx = i;
          bestSim = maxSim;
          bestSimTitle = simTitle;
        }
      }
      const chosen = pool.splice(bestIdx, 1)[0];
      chosen.mmrRank = picked.length + 1;
      chosen.maxSim = bestSim;
      chosen.similarTo = bestSim >= 0.45 ? bestSimTitle : null;
      outletCounts[chosen.outlet] = (outletCounts[chosen.outlet] || 0) + 1;
      picked.push(chosen);
    }
    return picked;
  }

  const nodeMap = Object.fromEntries(NODES.map((n) => [n.id, n]));
  const algoNodeMap = Object.fromEntries(ALGO_NODES.map((n) => [n.id, n]));

  function hexAlpha(hex, a) {
    const v = parseInt(hex.slice(1), 16);
    return `rgba(${(v >> 16) & 255}, ${(v >> 8) & 255}, ${v & 255}, ${a})`;
  }

  let mounted = false;
  let visible = false;
  let rafId = 0;

  function mount(root) {
    if (mounted || !root) return;
    mounted = true;

    const canvas = root.querySelector("#p3d-canvas");
    const stageWrap = root.querySelector(".p3d-stage");
    const inspector = root.querySelector("#p3d-inspector");
    const stepBadge = root.querySelector("#p3d-step-badge");
    const stepText = root.querySelector("#p3d-step-text");
    const btnPrev = root.querySelector("#p3d-prev");
    const btnNext = root.querySelector("#p3d-next");
    const btnPlay = root.querySelector("#p3d-play");
    const btnFollow = root.querySelector("#p3d-follow");
    const simButtonsWrap = root.querySelector(".p3d-sim-buttons");
    const camBar = root.querySelector(".p3d-cam-bar");
    const topbar = root.querySelector(".p3d-topbar");
    const ctx = canvas.getContext("2d");

    const prefersReducedMotion = typeof window.matchMedia === "function"
      && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    // Single unified 3D scene: 8 main stages + 2 side exits, 5 replayable scenarios
    let sceneMode = "algorithm";
    let activeSim = "full";

    function renderSimButtons() {
      if (!simButtonsWrap) return;
      simButtonsWrap.innerHTML = "";
      for (const key of Object.keys(UNIFIED_JOURNEYS)) {
        const j = trJourney(key);
        const b = document.createElement("button");
        b.type = "button";
        b.className = "p3d-sim-btn" + (key === activeSim ? " active" : "");
        b.dataset.p3dSim = key;
        const sw = document.createElement("span");
        sw.className = "p3d-sw";
        sw.style.background = j.color;
        b.appendChild(sw);
        b.appendChild(document.createTextNode(j.label));
        b.addEventListener("click", () => {
          activeSim = key;
          setPlaying(false);
          simButtonsWrap.querySelectorAll("[data-p3d-sim]").forEach((x) =>
            x.classList.toggle("active", x.dataset.p3dSim === key)
          );
          loopPacket = { seg: 0, t: 0 };
          activeStep = 0;
          goToStep(0, false);
          wake();
        });
        simButtonsWrap.appendChild(b);
      }
    }
    renderSimButtons();
    const algoStepBtns = [];

    function curZones() { return ALGO_ZONES.map(trZone); }
    function curNodes() { return ALGO_NODES.map(trNode); }
    function curEdges() { return ALGO_EDGES.map(trEdge); }
    function curCameras() { return ALGO_CAMERAS; }
    function curNodeMap() { return Object.fromEntries(curNodes().map((n) => [n.id, n])); }
    function curJourney() { return trJourney(activeSim); }

    let cam = { ...ALGO_CAMERAS.overview };
    let targetCam = { ...ALGO_CAMERAS.overview };
    let focusActive = false;
    let playing = false;
    let playTimer = 0;
    let activeStep = 0;
    let activeVizIdx = 0;
    let selectedId = "s1";
    let hoverId = null;
    let dragging = false;
    let lastMouse = { x: 0, y: 0 };
    let ripples = [];
    let projectedBoxes = [];
    let stepPacket = null;
    let loopPacket = { seg: 0, t: 0 };
    let viewW = 720;
    let viewH = 520;

    function resize() {
      if (canvas.offsetParent === null) return;
      const rect = stageWrap.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      viewW = rect.width;
      viewH = rect.height;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.round(viewW * dpr);
      canvas.height = Math.round(viewH * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }

    if (typeof ResizeObserver !== "undefined") {
      new ResizeObserver(resize).observe(stageWrap);
    } else {
      window.addEventListener("resize", resize);
    }
    resize();

    function journeyNodes() {
      const steps = curJourney().steps;
      const unique = [];
      for (const [id] of steps) {
        if (!unique.length || unique[unique.length - 1] !== id) unique.push(id);
      }
      return unique;
    }

    function project(x, y, z) {
      const dx = x - cam.tx, dy = y - cam.ty, dz = z - cam.tz;
      const cy = Math.cos(cam.yaw), sy = Math.sin(cam.yaw);
      const cp = Math.cos(cam.pitch), sp = Math.sin(cam.pitch);
      const rx = dx * cy - dz * sy;
      const rz1 = dx * sy + dz * cy;
      const camY = dy * cp - rz1 * sp;
      const camZ = cam.dist - dy * sp - rz1 * cp;
      const fov = Math.min(viewW, viewH) * 1.48;
      const scale = fov / Math.max(90, camZ);
      return {
        x: viewW * 0.50 + rx * scale,
        y: viewH * 0.50 - camY * scale,
        z: camZ,
        scale
      };
    }

    function poly(pts, fill, stroke, lineWidth = 1) {
      ctx.beginPath();
      ctx.moveTo(pts[0].x, pts[0].y);
      for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
      ctx.closePath();
      if (fill) { ctx.fillStyle = fill; ctx.fill(); }
      if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = lineWidth; ctx.stroke(); }
    }

    function drawZone(z) {
      const x0 = z.x - z.w / 2, x1 = z.x + z.w / 2;
      const z0 = z.z - z.d / 2, z1 = z.z + z.d / 2;
      const y = z.y;
      const top = [project(x0, y, z0), project(x1, y, z0), project(x1, y, z1), project(x0, y, z1)];
      const bot = [project(x0, y - 10, z0), project(x1, y - 10, z0), project(x1, y - 10, z1), project(x0, y - 10, z1)];

      poly([top[3], top[2], bot[2], bot[3]], hexAlpha(z.color, 0.16), hexAlpha(z.color, 0.35), 1);
      poly([top[2], top[1], bot[1], bot[2]], hexAlpha(z.color, 0.11), hexAlpha(z.color, 0.25), 1);
      poly([top[0], top[3], bot[3], bot[0]], hexAlpha(z.color, 0.11), hexAlpha(z.color, 0.25), 1);
      poly(top, hexAlpha(z.color, 0.07), hexAlpha(z.color, 0.40), 1.3);

      ctx.strokeStyle = hexAlpha(z.color, 0.07);
      ctx.lineWidth = 1;
      for (let gx = x0 + 60; gx < x1; gx += 60) {
        const a = project(gx, y, z0), b = project(gx, y, z1);
        ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
      }
      for (let gz = z0 + 60; gz < z1; gz += 60) {
        const a = project(x0, y, gz), b = project(x1, y, gz);
        ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
      }

      const lbl = project(z.x, y, z1 + 20);
      ctx.font = `700 ${Math.max(9, Math.min(11.5, 10.5 * lbl.scale))}px ui-sans-serif, system-ui, sans-serif`;
      ctx.fillStyle = hexAlpha(z.color, 0.92);
      ctx.textAlign = "center";
      ctx.fillText(z.label, lbl.x, lbl.y);
    }

    function edgePoint(e, t) {
      const nmap = curNodeMap();
      const a = nmap[e.from], b = nmap[e.to];
      const lift = a.z !== b.z ? 32 : 18;
      const mx = (a.x + b.x) / 2;
      const my = Math.max(a.y, b.y) + lift;
      const mz = (a.z + b.z) / 2;
      const u = 1 - t;
      return {
        x: u * u * a.x + 2 * u * t * mx + t * t * b.x,
        y: u * u * a.y + 2 * u * t * my + t * t * b.y,
        z: u * u * a.z + 2 * u * t * mz + t * t * b.z
      };
    }

    function drawEdge(e) {
      const j = curJourney();
      const jNodes = journeyNodes();
      let onJourney = false;
      for (let i = 0; i < jNodes.length - 1; i++) {
        if (jNodes[i] === e.from && jNodes[i + 1] === e.to) { onJourney = true; break; }
      }
      ctx.save();
      if (e.dashed) ctx.setLineDash([6, 5]);
      ctx.beginPath();
      const steps = 18;
      const pts = [];
      for (let i = 0; i <= steps; i++) {
        const pt = edgePoint(e, i / steps);
        const pr = project(pt.x, pt.y, pt.z);
        pts.push(pr);
        if (i === 0) ctx.moveTo(pr.x, pr.y);
        else ctx.lineTo(pr.x, pr.y);
      }
      ctx.strokeStyle = hexAlpha(onJourney ? (sceneMode === "algorithm" ? e.color : j.color) : e.color, onJourney ? 0.94 : 0.22);
      ctx.lineWidth = onJourney ? 3.2 : 1.5;
      ctx.stroke();
      ctx.restore();

      const p1 = pts[11], p2 = pts[12];
      const ang = Math.atan2(p2.y - p1.y, p2.x - p1.x);
      const sz = onJourney ? 8 : 5;
      ctx.fillStyle = hexAlpha(onJourney ? (sceneMode === "algorithm" ? e.color : j.color) : e.color, onJourney ? 0.98 : 0.34);
      ctx.beginPath();
      ctx.moveTo(p2.x, p2.y);
      ctx.lineTo(p2.x - sz * Math.cos(ang - 0.5), p2.y - sz * Math.sin(ang - 0.5));
      ctx.lineTo(p2.x - sz * Math.cos(ang + 0.5), p2.y - sz * Math.sin(ang + 0.5));
      ctx.closePath();
      ctx.fill();

      if (e.label && (onJourney || hoverId === e.from || hoverId === e.to)) {
        const mid = pts[9];
        ctx.font = `600 ${Math.max(8.5, Math.min(10.5, 9.8 * mid.scale))}px ui-monospace, monospace`;
        const tw = ctx.measureText(e.label).width + 10;
        ctx.fillStyle = "rgba(7, 11, 20, 0.88)";
        ctx.beginPath(); ctx.roundRect(mid.x - tw / 2, mid.y - 13, tw, 16, 4); ctx.fill();
        ctx.fillStyle = onJourney ? (sceneMode === "algorithm" ? e.color : j.color) : hexAlpha(e.color, 0.88);
        ctx.textAlign = "center";
        ctx.fillText(e.label, mid.x, mid.y - 1);
      }
    }

    function drawBoxNode(n, now) {
      const hx = n.w / 2, hy = n.h / 2, hz = n.d / 2;
      const isSel = n.id === selectedId;
      const isHov = n.id === hoverId;
      const j = curJourney();
      const onJourney = journeyNodes().includes(n.id);
      const liftY = isSel ? (prefersReducedMotion ? 5 : 6 + Math.sin(now * 0.0045) * 2.5) : 0;
      const ny = n.y + liftY;

      const sh = [
        project(n.x - hx, 0.5, n.z - hz), project(n.x + hx, 0.5, n.z - hz),
        project(n.x + hx, 0.5, n.z + hz), project(n.x - hx, 0.5, n.z + hz)
      ];
      poly(sh, "rgba(0, 0, 0, 0.42)", null);

      const v = [
        project(n.x - hx, ny - hy, n.z - hz), project(n.x + hx, ny - hy, n.z - hz),
        project(n.x + hx, ny + hy, n.z - hz), project(n.x - hx, ny + hy, n.z - hz),
        project(n.x - hx, ny - hy, n.z + hz), project(n.x + hx, ny - hy, n.z + hz),
        project(n.x + hx, ny + hy, n.z + hz), project(n.x - hx, ny + hy, n.z + hz)
      ];

      const dim = onJourney || isSel || isHov ? 1.0 : 0.35;
      const borderA = isSel ? 1.0 : isHov ? 0.9 : onJourney ? 0.78 : 0.28;

      const faces = [
        { idx: [0, 1, 2, 3], shade: 0.14 },
        { idx: [0, 4, 7, 3], shade: 0.22 },
        { idx: [1, 5, 6, 2], shade: 0.26 },
        { idx: [4, 5, 6, 7], shade: 0.36 },
        { idx: [3, 2, 6, 7], shade: 0.54 }
      ].map((f) => ({ ...f, depth: f.idx.reduce((s, i) => s + v[i].z, 0) / 4 }))
        .sort((a, b) => b.depth - a.depth);

      if (isSel || isHov) {
        const c = project(n.x, ny, n.z);
        const rad = Math.max(44, 78 * c.scale);
        const g = ctx.createRadialGradient(c.x, c.y, 4, c.x, c.y, rad);
        g.addColorStop(0, hexAlpha(n.color, isSel ? 0.44 : 0.26));
        g.addColorStop(1, "rgba(0,0,0,0)");
        ctx.fillStyle = g;
        ctx.beginPath(); ctx.arc(c.x, c.y, rad, 0, Math.PI * 2); ctx.fill();
      }

      for (const f of faces) {
        poly(
          f.idx.map((i) => v[i]),
          hexAlpha(n.color, f.shade * dim),
          hexAlpha(isSel ? "#ffffff" : n.color, borderA),
          isSel ? 2.1 : 1.1
        );
      }

      const topC = project(n.x, ny + hy + 8, n.z);
      const fs = Math.max(9.5, Math.min(12, 11.2 * topC.scale));
      const subFs = Math.max(8, fs * 0.76);
      const title = `${n.stepNo} · ${n.label}`;
      ctx.textAlign = "center";
      ctx.font = `700 ${fs}px ui-sans-serif, system-ui, sans-serif`;
      const w1 = ctx.measureText(title).width;
      ctx.font = `500 ${subFs}px ui-monospace, monospace`;
      const w2 = ctx.measureText(n.sub).width;
      const bw = Math.max(w1, w2) + 12;
      const bh = fs + subFs + 8;
      const bx = topC.x - bw / 2, by = topC.y - fs - 4;
      ctx.fillStyle = isSel ? "rgba(22, 26, 34, 0.96)" : `rgba(14, 17, 22, ${0.86 * dim + 0.1})`;
      ctx.beginPath(); ctx.roundRect(bx, by, bw, bh, 6); ctx.fill();
      ctx.strokeStyle = hexAlpha(isSel ? "#ffffff" : n.color, borderA);
      ctx.lineWidth = isSel ? 1.6 : 1;
      ctx.stroke();

      ctx.font = `700 ${fs}px ui-sans-serif, system-ui, sans-serif`;
      ctx.fillStyle = isSel ? "#ffffff" : `rgba(248, 250, 252, ${0.4 + 0.6 * dim})`;
      ctx.fillText(title, topC.x, topC.y - 1);
      ctx.font = `500 ${subFs}px ui-monospace, monospace`;
      ctx.fillStyle = `rgba(203, 213, 225, ${0.32 + 0.58 * dim})`;
      ctx.fillText(n.sub, topC.x, topC.y + subFs + 2);

      if (isSel && j && j.steps[activeStep] && j.steps[activeStep][0] === n.id) {
        const [, shortLabel] = j.steps[activeStep];
        const cal = project(n.x, ny + hy + 46, n.z);
        ctx.font = "700 11px ui-sans-serif, system-ui, sans-serif";
        const cw = ctx.measureText(shortLabel).width + 16;
        ctx.fillStyle = hexAlpha(sceneMode === "algorithm" ? n.color : j.color, 0.95);
        ctx.beginPath(); ctx.roundRect(cal.x - cw / 2, cal.y - 11, cw, 20, 10); ctx.fill();
        ctx.fillStyle = "#070b14";
        ctx.fillText(shortLabel, cal.x, cal.y + 3);
      }

      const xs = v.map((p) => p.x), ys = v.map((p) => p.y);
      projectedBoxes.push({
        id: n.id,
        depth: project(n.x, ny, n.z).z,
        x0: Math.min(...xs, bx), x1: Math.max(...xs, bx + bw),
        y0: Math.min(...ys, by), y1: Math.max(...ys, by + bh)
      });
    }

    function findEdge(from, to) {
      return curEdges().find((e) => e.from === from && e.to === to);
    }

    function drawPacketAt(pos, color, size) {
      const pr = project(pos.x, pos.y, pos.z);
      const r = Math.max(3, size * pr.scale);
      const g = ctx.createRadialGradient(pr.x, pr.y, 0.8, pr.x, pr.y, r * 3.2);
      g.addColorStop(0, "#ffffff");
      g.addColorStop(0.35, color);
      g.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = g;
      ctx.beginPath(); ctx.arc(pr.x, pr.y, r * 3.2, 0, Math.PI * 2); ctx.fill();
    }

    function drawRipplesAndPackets(dt) {
      for (let i = ripples.length - 1; i >= 0; i--) {
        const r = ripples[i];
        r.age += dt;
        if (r.age >= r.maxAge) { ripples.splice(i, 1); continue; }
        const prog = r.age / r.maxAge;
        const pr = project(r.x, r.y, r.z);
        const rad = (18 + prog * 58) * pr.scale;
        ctx.strokeStyle = hexAlpha(r.color, (1 - prog) * 0.9);
        ctx.lineWidth = 2.5 * (1 - prog);
        ctx.beginPath();
        ctx.ellipse(pr.x, pr.y, rad, rad * 0.55, 0, 0, Math.PI * 2);
        ctx.stroke();
      }

      if (!prefersReducedMotion) {
        const j = curJourney();
        const jNodes = journeyNodes();
        if (jNodes.length >= 2) {
          loopPacket.t += dt * 0.65;
          if (loopPacket.t >= 1) {
            loopPacket.t = 0;
            loopPacket.seg = (loopPacket.seg + 1) % (jNodes.length - 1);
          }
          const e = findEdge(jNodes[loopPacket.seg], jNodes[loopPacket.seg + 1]);
          if (e) drawPacketAt(edgePoint(e, loopPacket.t), sceneMode === "algorithm" ? e.color : j.color, 5.2);
        }
      }

      if (stepPacket) {
        stepPacket.t += dt * 1.6;
        if (stepPacket.t >= 1) {
          stepPacket = null;
        } else {
          const e = findEdge(stepPacket.from, stepPacket.to);
          if (e) drawPacketAt(edgePoint(e, stepPacket.t), stepPacket.color, 8.2);
        }
      }
    }

    function renderInspector(id, resetViz = true) {
      const n = curNodeMap()[id];
      if (!n) return;
      if (resetViz) activeVizIdx = 0;
      const zone = curZones().find((z) => z.id === n.zone);
      const j = curJourney();
      const visuals = VISUALS[n.vizRef || id] || [];
      const curViz = visuals[activeVizIdx] || visuals[0];
      const sampleHtml = n.sample ? `
        <div class="p3d-sec-label">${p3dUi("sampleTrace", "Live Sample Article Trace")}</div>
        <div class="p3d-io">
          <div class="p3d-io-row"><span class="p3d-io-tag p3d-io-in">IN</span><span>${n.sample.input}</span></div>
          <div class="p3d-io-row"><span class="p3d-io-tag p3d-io-do">DO</span><span>${n.sample.action}</span></div>
          <div class="p3d-io-row"><span class="p3d-io-tag p3d-io-out">OUT</span><span>${n.sample.output}</span></div>
        </div>` : "";

      inspector.innerHTML = `
        <span class="p3d-badge" id="p3d-insp-badge">${zone ? zone.label : ""}</span>
        <h2>${n.stepNo} · ${n.label}</h2>
        <div class="p3d-file">${n.file}</div>
        <p class="p3d-desc">${n.desc}</p>
        ${sampleHtml}
        ${curViz ? `
        <div class="p3d-viz-card">
          <div class="p3d-sec-label">${p3dUi("visualExplainer", "Visual Explainer")} (${visuals.length} ${p3dUi("views", "views")})</div>
          <div class="p3d-viz-tabs">
            ${visuals.map((v, idx) => `<button type="button" class="p3d-viz-tab ${idx === activeVizIdx ? "active" : ""}" data-viz="${idx}">${v.title}</button>`).join("")}
          </div>
          <div class="p3d-viz-stage">${curViz.svg}</div>
          <div class="p3d-viz-caption">${curViz.caption}</div>
        </div>` : ""}
        <div class="p3d-sec-label">${p3dUi("stageContract", "Stage Contract")}</div>
        <div class="p3d-io">
          <div class="p3d-io-row"><span class="p3d-io-tag p3d-io-in">IN</span><span>${n.io[0]}</span></div>
          <div class="p3d-io-row"><span class="p3d-io-tag p3d-io-do">DO</span><span>${n.io[1]}</span></div>
          <div class="p3d-io-row"><span class="p3d-io-tag p3d-io-out">OUT</span><span>${n.io[2]}</span></div>
        </div>
        <div class="p3d-metrics">
          ${n.metrics.map(([v, k]) => `<div class="p3d-metric"><div class="v">${v}</div><div class="k">${k}</div></div>`).join("")}
        </div>
        <div class="p3d-sec-label">${p3dUi("keyRules", "Key Rules & Thresholds")}</div>
        <div class="p3d-kv-list">
          ${n.rules.map(([k, v]) => `<div class="p3d-kv"><strong>${k}</strong><span>${v}</span></div>`).join("")}
        </div>
        <div class="p3d-sec-label">${p3dUi("journeyTitle", "8-Stage Journey: RSS → Sorted Feed")}</div>
        <div class="p3d-timeline">
          ${j.steps.map(([, title], idx) => `
            <div class="p3d-tl-item ${idx === activeStep ? "now" : idx < activeStep ? "done" : ""}" data-jump="${idx}">
              <span class="p3d-tl-num">${idx + 1}</span>
              <span>${title}</span>
            </div>
          `).join("")}
        </div>
      `;
      const badgeEl = inspector.querySelector("#p3d-insp-badge");
      if (badgeEl) {
        badgeEl.style.background = hexAlpha(n.color, 0.16);
        badgeEl.style.color = n.color;
        badgeEl.style.borderColor = hexAlpha(n.color, 0.44);
      }
      inspector.querySelectorAll("[data-viz]").forEach((el) => {
        el.addEventListener("click", () => {
          activeVizIdx = Number(el.dataset.viz);
          renderInspector(id, false);
        });
      });
      inspector.querySelectorAll("[data-jump]").forEach((el) => {
        el.addEventListener("click", () => { setPlaying(false); goToStep(Number(el.dataset.jump)); wake(); });
      });
    }

    function setPlaying(on) {
      playing = on;
      playTimer = 0;
      btnPlay.textContent = playing ? p3dUi("pause", "Pause") : p3dUi("play", "Play");
      btnPlay.classList.toggle("active", playing);
    }

    // Sync with sibling #algo-guide cards on /analytics
    const algoGuide = (root.parentElement && root.parentElement.querySelector("#algo-guide"))
      || document.getElementById("algo-guide");
    const algoGuideCards = algoGuide ? [...algoGuide.querySelectorAll(".algo-step")] : [];

    function syncAlgoGuideHighlight(stepIdx) {
      algoGuideCards.forEach((card, idx) => {
        const isActive = sceneMode === "algorithm" && idx === stepIdx;
        card.style.borderColor = isActive ? "var(--accent)" : "";
        card.style.background = isActive ? "var(--accent-soft)" : "";
      });
    }

    // --- Interactive Scoring & MMR Diversity Lab (CSP-compliant) -----------
    const labState = {
      view: "personal",
      status: "Ongoing",
      impact: "Regional",
      quality: 8.4,
      outlets: 4.1,
      urgency: 7,
      ageHours: 2.5,
      tagAffinity: 0.70,
      semantic: 0.60,
      lambda: 0.82
    };

    const labSection = document.createElement("section");
    labSection.className = "p3d-sim";
    labSection.style.marginTop = "4px";
    labSection.style.gap = "12px";

    const labHead = document.createElement("div");
    labHead.style.display = "flex";
    labHead.style.flexWrap = "wrap";
    labHead.style.justifyContent = "space-between";
    labHead.style.alignItems = "center";
    labHead.style.gap = "8px";

    const labTitleWrap = document.createElement("div");
    const labTitle = document.createElement("div");
    labTitle.className = "p3d-sec-label";
    labTitle.textContent = "Interactive Scoring (v2.1) & MMR Diversity Lab";
    const labSub = document.createElement("p");
    labSub.className = "p3d-desc";
    labSub.textContent = "Tune Story #1 signals below to watch the real formula 100 × freshness × soft_cap(value) and live MMR top-4 reordering.";
    labTitleWrap.appendChild(labTitle);
    labTitleWrap.appendChild(labSub);

    const labControls = document.createElement("div");
    labControls.className = "p3d-cam-bar";
    const btnLabPersonal = document.createElement("button");
    btnLabPersonal.type = "button";
    btnLabPersonal.className = "btn active";
    btnLabPersonal.textContent = "For You";
    const btnLabPublic = document.createElement("button");
    btnLabPublic.type = "button";
    btnLabPublic.className = "btn";
    btnLabPublic.textContent = "For Everyone";
    const btnLabReset = document.createElement("button");
    btnLabReset.type = "button";
    btnLabReset.className = "btn";
    btnLabReset.textContent = "Reset";
    labControls.appendChild(btnLabPersonal);
    labControls.appendChild(btnLabPublic);
    labControls.appendChild(btnLabReset);
    labHead.appendChild(labTitleWrap);
    labHead.appendChild(labControls);
    labSection.appendChild(labHead);

    const labGrid = document.createElement("div");
    labGrid.style.display = "grid";
    labGrid.style.gridTemplateColumns = "repeat(auto-fit, minmax(290px, 1fr))";
    labGrid.style.gap = "12px";

    const slidersCol = document.createElement("div");
    slidersCol.className = "p3d-kv";
    slidersCol.style.display = "flex";
    slidersCol.style.flexDirection = "column";
    slidersCol.style.gap = "8px";

    const outputCol = document.createElement("div");
    outputCol.className = "p3d-kv";
    outputCol.style.display = "flex";
    outputCol.style.flexDirection = "column";
    outputCol.style.gap = "8px";

    const mmrCol = document.createElement("div");
    mmrCol.className = "p3d-kv";
    mmrCol.style.display = "flex";
    mmrCol.style.flexDirection = "column";
    mmrCol.style.gap = "8px";

    labGrid.appendChild(slidersCol);
    labGrid.appendChild(outputCol);
    labGrid.appendChild(mmrCol);
    labSection.appendChild(labGrid);
    root.appendChild(labSection);

    const sliderDefs = [
      { key: "quality",     uiKey: "slQuality", label: "Reporting Quality (1–10)",    min: 1,    max: 10,  step: 0.2,  fmt: (v) => v.toFixed(1) },
      { key: "outlets",     uiKey: "slOutlets", label: "Independent Sources",         min: 0.5,  max: 10,  step: 0.1,  fmt: (v) => v.toFixed(1) },
      { key: "urgency",     uiKey: "slUrgency", label: "Urgency (1–10)",              min: 1,    max: 10,  step: 1,    fmt: (v) => String(v) },
      { key: "ageHours",    uiKey: "slAge",     label: "Hours Since News",            min: 0,    max: 72,  step: 0.5,  fmt: (v) => `${v.toFixed(1)}h` },
      { key: "tagAffinity", uiKey: "slTag",     label: "Your Topic Interest (-1..+1)",min: -1,   max: 1,   step: 0.05, fmt: (v) => (v >= 0 ? "+" : "") + v.toFixed(2) },
      { key: "semantic",    uiKey: "slSem",     label: "Profile Similarity (-1..+1)", min: -1,   max: 1,   step: 0.05, fmt: (v) => (v >= 0 ? "+" : "") + v.toFixed(2) },
      { key: "lambda",      uiKey: "slLambda",  label: "Score vs. Topic Variety",     min: 0.50, max: 1.0, step: 0.02, fmt: (v) => v.toFixed(2) }
    ];

    const sliderEls = {};
    for (const def of sliderDefs) {
      const row = document.createElement("label");
      row.style.display = "flex";
      row.style.flexDirection = "column";
      row.style.gap = "2px";
      const top = document.createElement("div");
      top.style.display = "flex";
      top.style.justifyContent = "space-between";
      top.style.fontSize = "11.5px";
      const lbl = document.createElement("span");
      lbl.textContent = p3dUi(def.uiKey, def.label);
      const val = document.createElement("strong");
      val.textContent = def.fmt(labState[def.key]);
      val.style.fontFamily = "ui-monospace, SFMono-Regular, Menlo, monospace";
      top.appendChild(lbl);
      top.appendChild(val);

      const inp = document.createElement("input");
      inp.type = "range";
      inp.min = String(def.min);
      inp.max = String(def.max);
      inp.step = String(def.step);
      inp.value = String(labState[def.key]);
      inp.style.width = "100%";
      inp.style.accentColor = "#38bdf8";
      inp.addEventListener("input", () => {
        labState[def.key] = Number(inp.value);
        val.textContent = def.fmt(labState[def.key]);
        renderLab();
      });
      row.appendChild(top);
      row.appendChild(inp);
      slidersCol.appendChild(row);
      sliderEls[def.key] = { inp, val, lbl, def };
    }

    // Impact & Status selectors
    const selRow = document.createElement("div");
    selRow.style.display = "grid";
    selRow.style.gridTemplateColumns = "1fr 1fr";
    selRow.style.gap = "8px";

    function makeSelect(labelText, options, stateKey) {
      const wrap = document.createElement("label");
      wrap.style.display = "flex";
      wrap.style.flexDirection = "column";
      wrap.style.gap = "3px";
      wrap.style.fontSize = "11px";
      const l = document.createElement("span");
      l.textContent = labelText;
      const sel = document.createElement("select");
      sel.className = "btn";
      sel.style.width = "100%";
      for (const opt of options) {
        const o = document.createElement("option");
        o.value = opt;
        o.textContent = opt;
        if (opt === labState[stateKey]) o.selected = true;
        sel.appendChild(o);
      }
      sel.addEventListener("change", () => {
        labState[stateKey] = sel.value;
        renderLab();
      });
      wrap.appendChild(l);
      wrap.appendChild(sel);
      return { wrap, sel, l };
    }
    const impactSel = makeSelect(p3dUi("impactScale", "Impact Scale"), ["Local", "Regional", "National", "Global"], "impact");
    const statusSel = makeSelect(p3dUi("storyStatus", "Story Status"), ["Breaking", "Ongoing", "Resolved"], "status");
    selRow.appendChild(impactSel.wrap);
    selRow.appendChild(statusSel.wrap);
    slidersCol.appendChild(selRow);

    function renderLab() {
      labTitle.textContent = p3dUi("labTitle", "Interactive Scoring (v2.1) & MMR Diversity Lab");
      labSub.textContent = p3dUi("labSub", "Tune Story #1 signals below to watch the real formula 100 × freshness × soft_cap(value) and live MMR top-4 reordering.");
      btnLabPersonal.textContent = p3dUi("forYou", "For You");
      btnLabPublic.textContent = p3dUi("forEveryone", "For Everyone");
      btnLabReset.textContent = p3dUi("reset", "Reset");
      impactSel.l.textContent = p3dUi("impactScale", "Impact Scale");
      statusSel.l.textContent = p3dUi("storyStatus", "Story Status");
      for (const { lbl, def } of Object.values(sliderEls)) {
        lbl.textContent = p3dUi(def.uiKey, def.label);
      }
      btnLabPersonal.classList.toggle("active", labState.view === "personal");
      btnLabPublic.classList.toggle("active", labState.view === "public");

      const res = computeStoryScore(labState, labState.view);

      // Output column: exact formula + breakdown bars
      outputCol.textContent = "";
      const fLabel = document.createElement("div");
      fLabel.className = "p3d-sec-label";
      fLabel.textContent = p3dUi("formula", "Live Formula Breakdown");
      outputCol.appendChild(fLabel);

      const scoreRow = document.createElement("div");
      scoreRow.style.display = "flex";
      scoreRow.style.alignItems = "baseline";
      scoreRow.style.justifyContent = "space-between";
      const bigScore = document.createElement("div");
      bigScore.style.fontSize = "24px";
      bigScore.style.fontWeight = "800";
      bigScore.style.color = "#38bdf8";
      bigScore.textContent = `${res.score.toFixed(1)} / 100`;
      const modePill = document.createElement("span");
      modePill.className = "p3d-step-badge";
      modePill.textContent = labState.view === "personal" ? p3dUi("forYou", "For You") : p3dUi("forEveryone", "For Everyone");
      scoreRow.appendChild(bigScore);
      scoreRow.appendChild(modePill);
      outputCol.appendChild(scoreRow);

      const eq = document.createElement("div");
      eq.className = "p3d-file";
      eq.style.width = "100%";
      eq.textContent = `100 × ${res.fresh.toFixed(2)} (hl ${res.hl}h) × soft_cap(${res.val.toFixed(2)} → ${res.capped.toFixed(2)})`;
      outputCol.appendChild(eq);

      const barItems = [
        [p3dUi("barQuality", "Quality (0.30)"), res.parts.quality, "#10b981"],
        [p3dUi("barCoverage", "Coverage (0.22)"), res.parts.coverage, "#38bdf8"],
        [p3dUi("barUrgency", "Urgency (0.16)"), res.parts.urgency, "#f59e0b"],
        [p3dUi("barOther", "Impact+Vel+St (0.32)"), res.parts.impact + res.parts.velocity + res.parts.status, "#a855f7"]
      ];
      if (labState.view === "personal") {
        barItems.push([p3dUi("barTag", "Tag Affinity (±0.30)"), res.parts.tag, res.parts.tag >= 0 ? "#22d3ee" : "#ef4444"]);
        barItems.push([p3dUi("barSemGeo", "Semantic+Geo"), res.parts.semantic + res.parts.geo, (res.parts.semantic + res.parts.geo) >= 0 ? "#c084fc" : "#ef4444"]);
      }

      for (const [name, val, color] of barItems) {
        const bRow = document.createElement("div");
        bRow.style.display = "flex";
        bRow.style.flexDirection = "column";
        bRow.style.gap = "2px";
        const bTop = document.createElement("div");
        bTop.style.display = "flex";
        bTop.style.justifyContent = "space-between";
        bTop.style.fontSize = "11px";
        const bLbl = document.createElement("span");
        bLbl.textContent = name;
        const bVal = document.createElement("span");
        bVal.style.fontFamily = "ui-monospace, monospace";
        bVal.textContent = `${val >= 0 ? "+" : ""}${(val * 100).toFixed(1)} ${p3dUi("pts", "pts")}`;
        bTop.appendChild(bLbl);
        bTop.appendChild(bVal);

        const track = document.createElement("div");
        track.style.height = "6px";
        track.style.borderRadius = "999px";
        track.style.background = "rgba(148,163,184,0.18)";
        track.style.overflow = "hidden";
        const fill = document.createElement("div");
        fill.style.height = "100%";
        fill.style.width = `${Math.min(100, Math.abs(val) * 260)}%`;
        fill.style.background = color;
        fill.style.borderRadius = "999px";
        track.appendChild(fill);

        bRow.appendChild(bTop);
        bRow.appendChild(track);
        outputCol.appendChild(bRow);
      }

      // MMR column: 4 sample stories live reordering
      const peerB = computeStoryScore({
        quality: 7.8, outlets: 3.4, urgency: 7, impact: "Regional", status: "Ongoing",
        ageHours: 3.0, tagAffinity: labState.tagAffinity * 0.9, semantic: labState.semantic * 0.9, geo: 0.5
      }, labState.view);
      const peerC = computeStoryScore({
        quality: 8.6, outlets: 3.8, urgency: 6, impact: "Global", status: "Ongoing",
        ageHours: 4.0, tagAffinity: 0.35, semantic: 0.30, geo: 0.3
      }, labState.view);
      const peerD = computeStoryScore({
        quality: 8.0, outlets: 4.5, urgency: 6, impact: "Global", status: "Ongoing",
        ageHours: 5.5, tagAffinity: 0.20, semantic: 0.25, geo: 0.4
      }, labState.view);

      const stories = [
        {
          id: "A", short: p3dUi("stA", "EU €14B Battery Plan"), outlet: "Reuters", tag: p3dUi("stATag", "#energy · Tuned"),
          score: res.score, sims: { B: 0.86, C: 0.14, D: 0.24 }
        },
        {
          id: "B", short: p3dUi("stB", "German Utilities on EU Battery"), outlet: "Reuters", tag: p3dUi("stBTag", "#energy · sim 0.86 to A"),
          score: peerB.score, sims: { A: 0.86, C: 0.12, D: 0.22 }
        },
        {
          id: "C", short: p3dUi("stC", "Open 27B Coding Models"), outlet: "Ars", tag: p3dUi("stCTag", "#ai · diverse"),
          score: peerC.score, sims: { A: 0.14, B: 0.12, D: 0.18 }
        },
        {
          id: "D", short: p3dUi("stD", "ECB Signals Cautious Rates"), outlet: "FT", tag: p3dUi("stDTag", "#economy · diverse"),
          score: peerD.score, sims: { A: 0.24, B: 0.22, C: 0.18 }
        }
      ];

      const reranked = runMMR(stories, labState.lambda);
      mmrCol.textContent = "";
      const mLabel = document.createElement("div");
      mLabel.className = "p3d-sec-label";
      mLabel.textContent = `${p3dUi("mmrTitle", "MMR Top-4 Rerank")} (λ = ${labState.lambda.toFixed(2)})`;
      mmrCol.appendChild(mLabel);

      for (const st of reranked) {
        const delta = st.rawRank - st.mmrRank;
        const card = document.createElement("div");
        card.style.display = "flex";
        card.style.alignItems = "center";
        card.style.justifyContent = "space-between";
        card.style.gap = "8px";
        card.style.padding = "7px 8px";
        card.style.borderRadius = "8px";
        card.style.border = "1px solid var(--border)";
        card.style.background = st.id === "A" ? "var(--accent-soft)" : "var(--panel-2)";

        const left = document.createElement("div");
        left.style.minWidth = "0";
        const t = document.createElement("strong");
        t.style.fontSize = "11.5px";
        t.textContent = `#${st.mmrRank} ${st.short}`;
        const meta = document.createElement("span");
        meta.style.fontSize = "10.5px";
        meta.textContent = `${st.tag} · ${p3dUi("raw", "raw")} #${st.rawRank} (${st.score.toFixed(1)})${st.similarTo ? ` · ${p3dUi("similarTo", "similar to")} ${st.similarTo}` : ""}`;
        left.appendChild(t);
        left.appendChild(meta);

        const badge = document.createElement("span");
        badge.className = "p3d-step-badge";
        badge.textContent = delta > 0 ? `↑ +${delta}` : delta < 0 ? `↓ ${delta}` : "=";
        badge.style.color = delta > 0 ? "#34d399" : delta < 0 ? "#fbbf24" : "#94a3b8";

        card.appendChild(left);
        card.appendChild(badge);
        mmrCol.appendChild(card);
      }
    }

    btnLabPersonal.addEventListener("click", () => { labState.view = "personal"; renderLab(); });
    btnLabPublic.addEventListener("click", () => { labState.view = "public"; renderLab(); });
    btnLabReset.addEventListener("click", () => {
      Object.assign(labState, {
        view: "personal", status: "Ongoing", impact: "Regional",
        quality: 8.4, outlets: 4.1, urgency: 7, ageHours: 2.5,
        tagAffinity: 0.70, semantic: 0.60, lambda: 0.82
      });
      for (const { inp, val, def } of Object.values(sliderEls)) {
        inp.value = String(labState[def.key]);
        val.textContent = def.fmt(labState[def.key]);
      }
      impactSel.sel.value = labState.impact;
      statusSel.sel.value = labState.status;
      renderLab();
    });
    renderLab();

    function pulseLab(highlight) {
      labSection.style.borderColor = highlight ? "#10b981" : "";
    }

    function goToStep(nextIdx, animateFromCurrent = true) {
      const j = curJourney();
      const prevNode = animateFromCurrent && j.steps[activeStep] ? j.steps[activeStep][0] : null;
      activeStep = Math.max(0, Math.min(j.steps.length - 1, nextIdx));
      const [nodeId, , explanation] = j.steps[activeStep];
      selectedId = nodeId;
      renderInspector(nodeId);
      stepBadge.textContent = `${j.label} · ${activeStep + 1}/${j.steps.length}`;
      const n = curNodeMap()[nodeId];
      const accentColor = sceneMode === "algorithm" && n ? n.color : j.color;
      stepBadge.style.color = accentColor;
      stepText.textContent = explanation;
      btnPrev.disabled = activeStep === 0;
      btnNext.disabled = activeStep === j.steps.length - 1;

      if (sceneMode === "algorithm") {
        algoStepBtns.forEach((b, i) => b.classList.toggle("active", i === activeStep));
        syncAlgoGuideHighlight(activeStep);
        pulseLab(activeStep >= 6);
      } else {
        syncAlgoGuideHighlight(-1);
        pulseLab(false);
      }

      if (n) ripples.push({ x: n.x, y: n.y + n.h / 2 + 2, z: n.z, color: accentColor, age: 0, maxAge: 1.0 });
      stepPacket = (prevNode && prevNode !== nodeId) ? { from: prevNode, to: nodeId, color: accentColor, t: 0 } : null;

      if (focusActive && n) {
        targetCam = { yaw: -0.15, pitch: 0.65, dist: 640, tx: n.x, ty: n.y, tz: n.z };
      }
    }

    function syncNavLabels() {
      const camLabels = {
        overview: p3dUi("camOverview", "Overview"),
        ingest: p3dUi("camIngest", "Steps 1–3"),
        ai: p3dUi("camAi", "Steps 4–6"),
        serve: p3dUi("camServe", "Steps 7–8"),
      };
      root.querySelectorAll("[data-p3d-cam]").forEach((b) => {
        const key = b.dataset.p3dCam;
        if (camLabels[key]) b.textContent = camLabels[key];
      });
      btnFollow.textContent = focusActive ? p3dUi("focusOn", "Focus Step: On") : p3dUi("focusOff", "Focus Step: Off");
      btnPlay.textContent = playing ? p3dUi("pause", "Pause") : p3dUi("play", "Play");
      btnPrev.textContent = p3dUi("prev", "← Prev");
      btnNext.textContent = p3dUi("next", "Next →");
    }

    function setSceneMode(_mode, jumpStep = 0) {
      setPlaying(false);
      syncNavLabels();
      root.querySelectorAll("[data-p3d-cam]").forEach((b) => {
        b.classList.toggle("active", b.dataset.p3dCam === "overview");
      });
      targetCam = { ...curCameras().overview };
      loopPacket = { seg: 0, t: 0 };
      activeStep = 0;
      goToStep(jumpStep, false);
      wake();
    }

    // Wire sibling #algo-guide steps to focus & animate the 3D Explorer
    algoGuideCards.forEach((card, idx) => {
      card.style.cursor = "pointer";
      card.setAttribute("tabindex", "0");
      card.setAttribute("role", "button");
      card.title = "Click to inspect & animate this step in the 3D Explorer";
      const activate = () => {
        activeSim = "full";
        simButtonsWrap?.querySelectorAll("[data-p3d-sim]").forEach((x) =>
          x.classList.toggle("active", x.dataset.p3dSim === "full")
        );
        setPlaying(false);
        goToStep(idx);
        wake();
        if (idx >= 6) {
          labSection.scrollIntoView({ behavior: prefersReducedMotion ? "auto" : "smooth", block: "nearest" });
        } else {
          root.scrollIntoView({ behavior: prefersReducedMotion ? "auto" : "smooth", block: "nearest" });
        }
      };
      card.addEventListener("click", activate);
      card.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") { e.preventDefault(); activate(); }
      });
    });

    btnPlay.addEventListener("click", () => {
      const len = curJourney().steps.length;
      if (!playing && activeStep >= len - 1) goToStep(0, false);
      setPlaying(!playing);
    });
    btnPrev.addEventListener("click", () => { setPlaying(false); goToStep(activeStep - 1); });
    btnNext.addEventListener("click", () => { setPlaying(false); goToStep(activeStep + 1); });
    btnFollow.addEventListener("click", () => {
      focusActive = !focusActive;
      btnFollow.textContent = focusActive ? p3dUi("focusOn", "Focus Step: On") : p3dUi("focusOff", "Focus Step: Off");
      btnFollow.classList.toggle("active", focusActive);
      const n = curNodeMap()[selectedId];
      if (focusActive && n) {
        targetCam = { yaw: -0.15, pitch: 0.65, dist: 640, tx: n.x, ty: n.y, tz: n.z };
      } else {
        targetCam = { ...curCameras().overview };
      }
    });

    window.addEventListener("nc:langchange", () => {
      renderSimButtons();
      syncNavLabels();
      renderInspector(selectedId, false);
      renderLab();
      const j = curJourney();
      const [, , explanation] = j.steps[activeStep] || [];
      if (explanation) {
        stepBadge.textContent = `${j.label} · ${activeStep + 1}/${j.steps.length}`;
        stepText.textContent = explanation;
      }
      wake();
    });

    root.querySelectorAll("[data-p3d-cam]").forEach((btn) => {
      btn.addEventListener("click", () => {
        root.querySelectorAll("[data-p3d-cam]").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        targetCam = { ...curCameras()[btn.dataset.p3dCam] };
      });
    });

    root.querySelectorAll("[data-p3d-sim]").forEach((btn) => {
      btn.addEventListener("click", () => {
        root.querySelectorAll("[data-p3d-sim]").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        activeSim = btn.dataset.p3dSim;
        loopPacket = { seg: 0, t: 0 };
        goToStep(0, false);
        setPlaying(true);
      });
    });

    function hitTest(mx, my) {
      const hits = projectedBoxes.filter((b) => mx >= b.x0 && mx <= b.x1 && my >= b.y0 && my <= b.y1);
      if (!hits.length) return null;
      hits.sort((a, b) => a.depth - b.depth);
      return hits[0].id;
    }

    canvas.style.touchAction = "none";
    const activePtrs = new Map();
    let pinchDist0 = 0;
    let pinchCamDist0 = targetCam.dist;
    let movedDuringDrag = false;
    let dragOrigin = { x: 0, y: 0 };

    function wake() {
      if (visible && !rafId) {
        prev = performance.now();
        rafId = requestAnimationFrame(frame);
      }
    }

    canvas.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 && e.pointerType === "mouse") return;
      activePtrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
      try { canvas.setPointerCapture(e.pointerId); } catch {}
      if (activePtrs.size === 1) {
        dragging = true;
        movedDuringDrag = false;
        dragOrigin = { x: e.clientX, y: e.clientY };
        lastMouse = { x: e.clientX, y: e.clientY };
      } else if (activePtrs.size === 2) {
        dragging = false;
        movedDuringDrag = true;
        const [a, b] = [...activePtrs.values()];
        pinchDist0 = Math.hypot(b.x - a.x, b.y - a.y) || 1;
        pinchCamDist0 = targetCam.dist;
      }
      wake();
    });

    canvas.addEventListener("pointermove", (e) => {
      if (!visible) return;
      if (activePtrs.has(e.pointerId)) {
        activePtrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
      }
      if (activePtrs.size === 2 && pinchDist0 > 0) {
        const [a, b] = [...activePtrs.values()];
        const d = Math.hypot(b.x - a.x, b.y - a.y) || 1;
        targetCam.dist = Math.max(480, Math.min(2200, pinchCamDist0 * (pinchDist0 / d)));
        wake();
        return;
      }
      if (dragging && activePtrs.size === 1) {
        const dx = e.clientX - lastMouse.x;
        const dy = e.clientY - lastMouse.y;
        if (!movedDuringDrag && Math.hypot(e.clientX - dragOrigin.x, e.clientY - dragOrigin.y) > 4) {
          movedDuringDrag = true;
        }
        targetCam.yaw -= dx * 0.006;
        targetCam.pitch = Math.max(0.22, Math.min(1.25, targetCam.pitch + dy * 0.005));
        lastMouse = { x: e.clientX, y: e.clientY };
        wake();
        return;
      }
      if (e.pointerType === "mouse") {
        const rect = canvas.getBoundingClientRect();
        const hit = hitTest(e.clientX - rect.left, e.clientY - rect.top);
        if (hit !== hoverId) {
          hoverId = hit;
          wake();
        }
        canvas.style.cursor = hit ? "pointer" : "grab";
      }
    });

    const endPtr = (e) => {
      activePtrs.delete(e.pointerId);
      if (activePtrs.size < 2) pinchDist0 = 0;
      if (activePtrs.size === 0) dragging = false;
    };
    canvas.addEventListener("pointerup", endPtr);
    canvas.addEventListener("pointercancel", endPtr);

    canvas.addEventListener("click", (e) => {
      if (movedDuringDrag) { movedDuringDrag = false; return; }
      const rect = canvas.getBoundingClientRect();
      const hit = hitTest(e.clientX - rect.left, e.clientY - rect.top);
      if (hit) {
        setPlaying(false);
        if (sceneMode === "algorithm") {
          const stepIdx = ALGO_NODES.findIndex((n) => n.id === hit);
          if (stepIdx >= 0) { goToStep(stepIdx); wake(); return; }
        }
        selectedId = hit;
        renderInspector(hit);
        wake();
      }
    });
    canvas.addEventListener("wheel", (e) => {
      e.preventDefault();
      targetCam.dist = Math.max(480, Math.min(2200, targetCam.dist + e.deltaY * 0.6));
      wake();
    }, { passive: false });

    // Wake animation loop whenever user interacts with controls inside the 3D shell.
    root.addEventListener("click", wake);

    setSceneMode("algorithm", 0);

    let prev = performance.now();
    function frame(now) {
      if (!visible) { rafId = 0; return; }
      const dt = Math.min(0.05, (now - prev) / 1000);
      prev = now;

      if (playing) {
        playTimer += dt;
        if (playTimer >= 2.6) {
          playTimer = 0;
          const len = curJourney().steps.length;
          if (activeStep < len - 1) goToStep(activeStep + 1);
          else setPlaying(false);
        }
      }

      const ease = prefersReducedMotion ? 1 : (1 - Math.exp(-dt * 7));
      let camMoving = false;
      for (const k of ["yaw", "pitch", "dist", "tx", "ty", "tz"]) {
        const diff = targetCam[k] - cam[k];
        if (Math.abs(diff) > 0.0005) camMoving = true;
        cam[k] += diff * ease;
      }

      ctx.clearRect(0, 0, viewW, viewH);
      const sortedZones = curZones().map((z) => ({ z, depth: project(z.x, z.y, z.z).z }))
        .sort((a, b) => b.depth - a.depth);
      for (const item of sortedZones) drawZone(item.z);
      for (const e of curEdges()) drawEdge(e);

      projectedBoxes = [];
      const sortedNodes = curNodes().map((n) => ({ n, depth: project(n.x, n.y, n.z).z }))
        .sort((a, b) => b.depth - a.depth);
      for (const item of sortedNodes) drawBoxNode(item.n, now);

      drawRipplesAndPackets(dt);

      const hasFx = Boolean(stepPacket) || ripples.length > 0;
      if (playing || dragging || activePtrs.size > 0 || camMoving || hasFx) {
        rafId = requestAnimationFrame(frame);
      } else {
        rafId = 0;
      }
    }

    root._p3dStart = () => {
      resize();
      prev = performance.now();
      if (!rafId) rafId = requestAnimationFrame(frame);
    };
  }

  function setVisible(root, on) {
    visible = Boolean(on);
    if (visible && root && root._p3dStart) {
      root._p3dStart();
    } else if (!visible && rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
  }

  return { mount, setVisible };
})();
