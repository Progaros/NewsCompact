/* Shared helpers for all pages (loaded first). */

// Theme switcher: Soft Slate (nordic-slate) is the default; users can switch across all 5 designs
// and 4 subtle tint sub-variants in Settings -> Profile.
const _THEMES = [
  ["nordic-slate", "Soft Slate"],
  ["swiss-wire", "Wire Desk"],
  ["editorial-ink", "Broadsheet Dark"],
  ["warm-paper", "Daylight Paper"],
  ["classic", "Classic Cards"],
];
const _THEME_IDS = new Set(_THEMES.map(([id]) => id));
const _THEME_KEY = "nc_theme";

const _TINTS = [
  ["default", "Original", "#3b82f6"],
  ["charcoal", "Neutral Charcoal", "#52525b"],
  ["stone", "Warm Stone", "#78716c"],
  ["sage", "Muted Sage", "#5f7161"],
];
const _TINT_IDS = new Set(_TINTS.map(([id]) => id));
const _TINT_KEY = "nc_tint";

function getTheme() {
  try {
    const saved = localStorage.getItem(_THEME_KEY);
    if (saved && _THEME_IDS.has(saved)) return saved;
  } catch { /* ignore */ }
  const def = document.documentElement.dataset.defaultTheme;
  return def && _THEME_IDS.has(def) ? def : "nordic-slate";
}

function applyTheme(id) {
  const next = _THEME_IDS.has(id) ? id : "nordic-slate";
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem(_THEME_KEY, next); } catch { /* ignore */ }
}

function getTint() {
  try {
    const saved = localStorage.getItem(_TINT_KEY);
    if (saved && _TINT_IDS.has(saved)) return saved;
  } catch { /* ignore */ }
  const def = document.documentElement.dataset.defaultTint;
  return def && _TINT_IDS.has(def) ? def : "default";
}

function applyTint(id) {
  const next = _TINT_IDS.has(id) ? id : "default";
  if (next === "default") delete document.documentElement.dataset.tint;
  else document.documentElement.dataset.tint = next;
  try { localStorage.setItem(_TINT_KEY, next); } catch { /* ignore */ }
}

function applyMaxWidth(val) {
  const clean = String(val || "").trim();
  if (/^(?:100%|[5-9]\d\dpx|[1-3]\d{3}px|[5-9]\d%)$/.test(clean)) {
    document.documentElement.style.setProperty("--container-max-width", clean);
    document.documentElement.dataset.maxWidth = clean;
  }
}

applyTheme(getTheme());
applyTint(getTint());
if (document.documentElement.dataset.maxWidth) {
  applyMaxWidth(document.documentElement.dataset.maxWidth);
}

// Lightweight DE/EN UI dictionary & translation mode controller.
const _I18N_DICT = {
  en: {
    "nav.stories": "Stories",
    "nav.chats": "Chats",
    "nav.podcasts": "Podcasts",
    "nav.analytics": "Analytics",
    "nav.feeds": "Feeds",
    "lang.mix": "Mix",
    "lang.original": "Original",
    "lang.title": "Switch story & UI language",
    "undo": "Undo",
    "saved": "Saved",
    "cancel": "Cancel",
    "confirm": "Confirm",
    "brief.title": "Quick Heads Up",
    "brief.regen": "↻ Regenerate",
    "brief.share": "Share",
    "feed.search": "Search stories and article titles…",
    "feed.forYou": "For you",
    "feed.everyone": "Everyone",
    "feed.active": "Active",
    "feed.archive": "Archive",
    "feed.showRead": "Show read",
    "feed.reload": "↻ Reload feed",
    "feed.loadMore": "Load more",
    "set.profile": "Profile",
    "set.tags": "Tags",
    "set.sources": "Sources",
    "set.watches": "Watches",
    "set.alerts": "Alerts",
    "set.schedules": "Schedules",
    "set.users": "Users",
    "set.synonyms": "Tag Synonyms",
    "set.system": "System",
    "set.password": "Password & Security",
    "set.savePw": "Save password",
    "set.shares": "Shared links",
    "set.session": "Session",
    "set.signout": "Sign out",
    "prof.appearance": "Appearance",
    "prof.theme": "Theme",
    "prof.colorTone": "Color tone",
    "prof.colorToneHint": "subtle sub-variant (removes blue cast)",
    "prof.langSection": "Language & Translation",
    "prof.showLangToggle": "Show language toggle in top bar",
    "prof.showLangToggleHint": "switches between original languages (Mix) and your target language + UI language",
    "prof.targetLang": "Target translation language",
    "prof.uiLang": "Profile / UI language",
    "prof.uiLangBrowser": "Auto (Browser)",
    "prof.uiLangDefault": "Server default",
    "prof.reader": "Reader profile",
    "prof.about": "About you",
    "prof.aboutHint": "a few words about yourself (job, interests, location) — tailors heads-up, chat, podcasts, and semantic matching; never shared",
    "prof.aboutPh": "e.g. Engineer in Munich, follows AI, energy and European tech",
    "prof.homeCity": "Home city",
    "prof.homeCityHint": "stories there rank higher",
    "prof.country": "Country",
    "prof.regions": "Interest regions",
    "prof.regionsHint": "comma-separated",
    "prof.locations": "Locations",
    "prof.feedDisplay": "Feed display",
    "prof.minQuality": "Minimum story quality",
    "prof.minQualityHint": "0 = show everything",
    "prof.showVotes": "Show voting buttons on stories",
    "prof.showVotesHint": "votes teach \"For you\" gently without editing your tag list",
    "prof.semantic": "Semantic topic matching",
    "prof.semanticHint": "boosts stories close in meaning to your tags, votes, and \"About you\"",
    "ana.overview": "Stories & Coverage",
    "ana.outlets": "Outlets & Bias",
    "ana.usage": "AI Usage",
    "ana.articles": "Pipeline & Articles",
    "ana.visitors": "Visitors",
    "ana.pipeline3d": "Pipeline 3D",
    "feeds.add": "Add feed",
    "feeds.addBtn": "Add",
    "feeds.search": "Filter feeds, URLs, or categories…",
    "feeds.onlyFailing": "only failing",
    "feeds.onlyEnabled": "only enabled",
    "feeds.hint": "Disabled feeds stop fetching & AI processing · Trust (0–1) weights quality & confirmation (empty = category default).",
    "story.related": "Related stories",
    "story.showMore": "+{n} more",
    "story.showLess": "Show less",
    "story.source": "source",
    "story.sources": "sources",
    "story.article": "article",
    "story.articles": "articles",
    "story.discussion": "Open discussion",
    "story.updatedSince": "Updated since you read",
    "story.breaking": "Breaking",
    "story.noTags": "no tags",
    "story.quality": "Quality",
    "story.outlets": "outlets",
    "story.status.Ongoing": "Ongoing",
    "story.status.Breaking": "Breaking",
    "story.status.Resolved": "Resolved",
    "share.story": "Story",
    "share.rankForYou": "Rank (For you)",
    "share.rankEveryone": "Rank (Everyone)",
    "share.of": "of",
    "share.priority": "Priority",
    "share.everyone": "Everyone",
    "share.outlet": "outlet",
    "share.artShort": "art.",
    "share.urgency": "Urgency",
    "share.urgency.critical": "Critical",
    "share.urgency.high": "High",
    "share.urgency.medium": "Medium",
    "share.urgency.low": "Low",
    "share.impact.Local": "Local",
    "share.impact.Regional": "Regional",
    "share.impact.National": "National",
    "share.impact.International": "International",
    "share.impact.Global": "Global",
    "share.freshness": "Freshness",
    "share.ageOld": "old",
    "share.halfLife": "half-life",
    "share.yourState": "Your state",
    "share.read": "Read",
    "share.updatedSinceRead": "Updated since read",
    "share.liked": "Liked",
    "share.disliked": "Disliked",
    "share.updates24h": "updates / 24h",
    "share.scoreBreakdown": "Score breakdown",
    "share.value": "Value",
    "share.part.quality": "Reporting quality",
    "share.part.coverage": "Source coverage",
    "share.part.urgency": "Urgency",
    "share.part.impact": "Impact",
    "share.part.velocity": "Development",
    "share.part.status": "Status",
    "share.part.tags": "Your tags",
    "share.part.semantic": "Topic similarity",
    "share.part.geo": "Location",
    "share.part.news": "Latest new facts",
    "share.shared": "Shared",
    "share.personal": "personal",
    "share.storyChat": "Story chat",
    "share.notFound": "This link doesn't exist (anymore).",
    "auth.signIn": "Sign in",
    "auth.settings": "Settings",
    "auth.loginHint": "Sign in for your personal feed, chat and preferences.",
    "auth.username": "User name",
    "auth.password": "Password",
    "auth.cancel": "Cancel",
    "auth.netErr": "Network error — could not reach server.",
    "auth.tooMany": "Too many attempts — wait a minute.",
    "auth.wrongCreds": "Wrong user name or password.",
    "auth.needLogin": "Not signed in — full access requires login.",
    "card.urgencyWord": "urgency",
    "card.impactWord": "impact",
    "card.whyInFeed": "Why it is in your feed",
    "card.howComputed": "how it is computed",
    "card.valueHint": "sum, bent towards 100 above 80",
    "card.alreadyRead": "Already read",
    "card.youReadIt": "you read it",
    "card.newFactsSinceRead": "new facts since you read it",
    "card.variety": "Variety",
    "card.belowSimilar": "placed below a similar story",
    "card.sinceNews": "since news",
    "card.today": "today",
    "watch.activeAlerts": "Active Alerts",
    "watch.allAlerts": "All alerts →",
    "watch.manageWatches": "Manage watches",
    "watch.dismissAll": "Dismiss all",
    "watch.following": "Following this story",
    "watch.followForAlerts": "Follow for alerts",
    "watch.thisStory": "This story",
    "watch.alertTrigger": "Alert trigger",
    "watch.specificContext": "Specific context",
    "watch.optional": "(optional)",
    "watch.sensitivity": "Sensitivity",
    "watch.major": "Major (3)",
    "watch.material": "Material (2)",
    "watch.any": "Any (1)",
    "watch.unfollow": "Unfollow",
    "watch.manageAll": "Manage all",
    "watch.save": "Save",
    "watch.follow": "Follow",
    "tts.soloVoice": "Solo speaker voice",
    "tts.host1Voice": "Podcast speaker 1",
    "tts.host2Voice": "Podcast speaker 2",
    "tts.sameVoice": "same voice",
    "tts.serverDefault": "(server default)",
    "tts.previewText": "Preview sample text",
    "tts.filterVoices": "Filter voices…",
    "tts.generateShown": "Generate shown",
    "tts.stop": "Stop",
    "tts.showAllLangs": "Show all languages",
    "tts.multilingualHint": "Assigns Solo / H1 / H2 and previews for {lang} (server voices are multilingual).",
    "pod.optLength": "Length",
    "pod.optStyle": "Style",
    "pod.optSetting": "Setting",
    "pod.optFormat": "Format",
    "pod.optFeed": "Feed",
    "pod.optTopStories": "Top stories",
    "pod.optFactCheck": "Fact-check",
    "pod.optNotify": "Notify via ntfy",
    "pod.optScriptOnly": "Script only",
    "p3d.overview": "Overview",
    "p3d.ingest": "1. Ingest & Filter",
    "p3d.ai": "2. AI Pipeline",
    "p3d.serve": "3. Store & Serve",
    "p3d.focusOff": "Focus Step: Off",
    "p3d.play": "▶ Play",
    "p3d.prev": "← Prev",
    "p3d.next": "Next →",
    "pod.transcript": "Transcript",
    "pod.sourceStories": "Source stories",
    "pod.download": "Download",
    "pod.compact": "Compact",
    "pod.copyPublicRss": "Copy public RSS",
    "pod.publicTitle": "Public news podcasts",
    "pod.publicHint": "Public episodes for everyone — no personal data.",
    "pod.publicEpisodes": "{n} public episodes",
    "pod.episodes": "{n} episodes",
    "pod.episode": "1 episode",
    "pod.publicEpisode": "1 public episode",
    "set.logs": "Logs",
    "set.shortcuts": "Shortcuts",
    "set.ttsTab": "Audio & TTS",
    "set.jobsTab": "Jobs & Logs",
    "set.watchesAlerts": "Watches & Alerts",
    "set.groupPersonal": "Personal",
    "set.groupAdmin": "Administration",
    "set.resetShortcuts": "Reset defaults",
    "set.addWatch": "Add watch",
    "chats.search": "Search your chats…",
    "chats.markAllRead": "Mark all read",
    "chats.all": "All chats",
    "chats.earlier": "Earlier",
    "chats.unreadInProgress": "Unread & in progress",
    "chats.you": "You",
    "chats.question": "question",
    "chats.questions": "questions",
    "chats.deleteTitle": "Delete chat",
    "chat.placeholder": "Ask about this story…",
    "chat.send": "Send",
    "chat.stop": "Stop",
    "chat.stopping": "Stopping…",
    "chat.webSearch": "Web search",
    "chat.working": "Working…",
    "chat.foot": "Local model · Enter to send · Shift+Enter for newline · click beside the chat to minimize · drag top/left edge to resize",
    "chat.resizeReset": "Double-click to reset size",
    "common.reload": "Reload",
    "common.refresh": "Refresh",
    "common.all": "All",
    "common.active": "Active",
    "common.create": "Create",
    "common.never": "never",
    "feed.headsUp": "Quick Heads Up",
    "pod.newEpisode": "New Podcast Episode",
    "pod.generate": "Generate podcast",
    "pod.copyPrivateRss": "Copy private RSS",
    "pod.rotateLink": "Rotate private link",
    "set.kbTitle": "Keyboard Shortcuts & Quick Triage",
    "set.interestMap": "Your Interest Map",
    "set.tagList": "Tag list",
    "set.resetAll": "reset all",
    "set.learnedInterests": "Learned interests",
    "set.hiddenSources": "Hidden sources",
    "set.showAll": "show all",
    "set.activeWatches": "Active watches",
    "set.watchAlerts": "Watch Alerts",
    "set.dismissed": "Dismissed",
    "set.markAllSeen": "Mark all seen",
    "set.headsUpSchedule": "Heads-up schedule",
    "set.ntfyReports": "Scheduled ntfy reports & daily podcasts",
    "set.addBtn": "+ add",
    "set.addUser": "Add user",
    "set.tagSynReview": "Tag synonym review",
    "set.approveHigh": "Approve all ≥ 0.88",
    "set.approveShown": "Approve all shown",
    "set.sysConfig": "System Configuration",
    "set.sysResetAll": "Reset all DB overrides",
    "set.ttsVoices": "TTS Voices & Preview",
    "set.ttsRefresh": "Refresh voices",
    "set.cidrLabels": "Network CIDR Labels",
    "set.cidrAdd": "+ Add CIDR rule",
    "set.jobsTitle": "Background & External Jobs",
    "set.liveLogs": "Live Server Logs",
    "job.colJob": "Job",
    "job.colStatus": "Status",
    "job.colProgress": "Progress / Result",
    "job.colLastRun": "Last run",
    "job.runNow": "Run now",
    "job.running": "Running…",
    "job.status.idle": "IDLE",
    "job.status.running": "RUNNING",
    "job.status.ok": "OK",
    "job.status.error": "ERROR",
    "job.pipeline.label": "Article & Story Pipeline",
    "job.pipeline.desc": "Drain pending articles through clustering, harness, and Prompt 2.",
    "job.merge.label": "Story Merge Pass",
    "job.merge.desc": "Find and merge duplicate stories using embeddings + LLM verification.",
    "job.split.label": "Story Split Pass",
    "job.split.desc": "Split overly broad catch-all stories into coherent sub-stories.",
    "job.tag_merge.label": "Tag Synonym Merge",
    "job.tag_merge.desc": "Discover tag synonym candidates via embeddings + LLM verifier.",
    "job.media_analysis.label": "Outlet Bias Sampling",
    "job.media_analysis.desc": "Sample unanalyzed full-text articles for Outlets & Bias metrics.",
    "job.translate_backfill.label": "Translation Backfill",
    "job.translate_backfill.desc": "Backfill missing target-language translations for active stories.",
    "job.retention.label": "Retention Cleanup",
    "job.retention.desc": "Retire expired stories/articles and archive StorySkeletons.",
    "job.backup.label": "Database Backup",
    "job.backup.desc": "Create a WAL-safe daily SQLite snapshot in backups/.",
    "job.heads_up.label": "Heads-Up Brief",
    "job.heads_up.desc": "Force-regenerate the public Quick Heads Up brief.",
    "job.mmdb_update.label": "IPinfo MMDB Update",
    "job.mmdb_update.desc": "Download latest ipinfo_lite.mmdb using IPINFO_TOKEN and swap atomically.",
    "ana.corpus": "News Corpus & Coverage",
    "ana.dailyVol": "Daily Story & Article Volume",
    "ana.qualSpeed": "Quality vs. Reporting Speed",
    "ana.topStories": "Top Covered Stories",
    "ana.topicLandscape": "Topic Landscape (Top Tags)",
    "ana.outletOverlap": "Outlet Coverage Overlap",
    "ana.outletAnalysis": "Outlet Analysis",
    "ana.sample5": "Sample 5 articles",
    "ana.grpNews": "News",
    "ana.grpTech": "Tech",
    "ana.grpScience": "Science",
    "ana.grpOfficial": "Official",
    "ana.grpAgg": "Aggregators",
    "ana.compass": "Political Compass",
    "ana.space3d": "3D Space",
    "ana.cbTone": "Clickbait vs. Tone",
    "ana.qualCb": "Quality vs. Clickbait",
    "ana.resetView": "Reset view",
    "ana.dailyTokens": "Daily tokens",
    "ana.byRole": "By role",
    "ana.models": "Models",
    "ana.healthDrift": "Pipeline Health & Drift",
    "ana.newestFirst": "newest first",
    "ana.loadMore": "Load more",
    "ana.visitorsTitle": "Visitor & Interaction Analytics",
    "ana.prune30": "Prune >30d",
    "ana.usersVisitors": "Users & Visitors",
    "ana.dailyViews": "Daily Page Views & Interactions",
    "ana.hourlyLocal": "Hourly Activity (Local)",
    "ana.byEvent": "Interactions by Type",
    "ana.topPages": "Top Pages",
    "ana.mostEngaged": "Most Engaged Stories",
    "ana.p3dTitle": "Interactive 3D Pipeline Explorer",
    "ana.algoTitle": "How the Algorithm Works — From RSS to Sorted List",
    "th.story": "Story",
    "th.outlets": "Outlets",
    "th.articles": "Articles",
    "th.quality": "Quality",
    "th.urgency": "Urgency",
    "th.status": "Status",
    "th.updated": "Updated",
    "th.tag": "Tag",
    "th.stories": "Stories",
    "th.share": "Share",
    "th.avgQ": "Avg Q",
    "th.avgOutlets": "Avg Outlets",
    "th.outletA": "Outlet A",
    "th.outletB": "Outlet B",
    "th.overlap": "Overlap %",
    "th.shared": "Shared",
    "th.outlet": "Outlet",
    "th.articlesFt": "Articles (FT)",
    "th.firstPct": "First %",
    "th.samples": "Samples",
    "th.clickbait": "Clickbait ≥4",
    "th.tone": "Tone",
    "th.compass": "Compass",
    "th.role": "Role",
    "th.calls": "Calls",
    "th.input": "Input",
    "th.output": "Output",
    "th.tokens": "Tokens",
    "th.model": "Model",
    "th.roles": "Roles",
    "th.userSubnet": "User / Subnet",
    "th.ipPrefix": "IP Prefix",
    "th.deviceBrowser": "Device / Browser",
    "th.days": "Days",
    "th.sessions": "Sessions",
    "th.views": "Views",
    "th.interactions": "Interactions",
    "th.total": "Total",
    "th.lastSeen": "Last seen",
    "th.event": "Event",
    "th.count": "Count",
    "th.page": "Page",
    "th.expands": "Expands",
    "th.articleClicks": "Article Clicks",
    "th.chats": "Chats",
    "th.shares": "Shares",
    "common.loading": "Loading…",
    "common.window": "window",
    "common.days7": "7 days",
    "common.days14": "14 days",
    "common.days30": "30 days",
    "common.days90": "90 days",
    "common.experimental": "Experimental",
    "common.retry": "Retry",
    "brief.loading": "Loading brief…",
    "wire.signalTime": "Signal / Time",
    "wire.headlineBrief": "Cluster Headline & Brief",
    "wire.actions": "Actions",
    "chats.loading": "Loading chats…",
    "feeds.loading": "Loading feeds…",
    "feeds.colUrl": "Feed URL",
    "feeds.colTitle": "Title",
    "feeds.colCategory": "Category",
    "feeds.titlePh": "Auto-fetched if empty",
    "feeds.catPh": "Pick or type…",
    "pod.checkingTts": "checking TTS…",
    "pod.length": "Length",
    "pod.min": "min",
    "pod.language": "Language",
    "pod.langAuto": "Auto (profile)",
    "pod.style": "Style",
    "pod.styleInformative": "Informative",
    "pod.styleEntertaining": "Entertaining",
    "pod.styleAnalytical": "Analytical",
    "pod.styleBriefing": "Executive briefing",
    "pod.setting": "Setting",
    "pod.setNeutral": "Neutral",
    "pod.setAuto": "Auto (time)",
    "pod.setMorning": "Morning",
    "pod.setMidday": "Midday",
    "pod.setAfternoon": "Afternoon",
    "pod.setEvening": "Evening",
    "pod.format": "Format",
    "pod.fmtSolo": "Solo host",
    "pod.fmtDialogue": "Two hosts (dialogue)",
    "pod.feed": "Feed",
    "pod.feedPersonal": "For you",
    "pod.feedPublic": "For everyone (public)",
    "pod.topStories": "Top stories",
    "pod.factCheck": "Fact-check script",
    "pod.notifyNtfy": "Notify via ntfy when ready",
    "pod.scriptOnly": "Script only (no audio)",
    "pod.subscribeHint": "Subscribe in your podcast app:",
    "set.loadingProfile": "Loading profile…",
    "set.pwHint": "Change your password directly — uses its own Save button.",
    "set.pwCurrentPh": "Current password",
    "set.pwNewPh": "New password (min. 8)",
    "set.kbHint": "Click any key binding below and press a new key to rebind it (saved to your profile). Press ? on the Stories page anytime for the cheat sheet.",
    "set.mapHint": "2D semantic map of your explicit tags, real reading focus (3–180s dwell time), and profile matches (t-SNE on 1024D embeddings). Click any node to filter Stories.",
    "set.loadingInsights": "Loading insights…",
    "set.tagsHint": "Your own weights (−10 … 10): 1 = a bit, 3 = clearly, 10 = must see; −10 mutes a tag in “For you”. Changes save automatically.",
    "set.learnedHint": "From your votes and story chats; they fade over weeks and count less for common tags. Click one to put it on your tag list.",
    "set.sourcesHint": "Hide specific sources from your “For you” feed (exclusive stories are hidden and source links are omitted). Changes save automatically.",
    "set.sourcesPh": "Filter sources or categories…",
    "set.alertsHint": "Active alerts also appear at the top of your Stories feed until dismissed. Past alerts stay accessible here.",
    "set.loadingAlerts": "Loading alerts…",
    "set.watchHint": "Track specific projects, releases, breaking changes, or security alerts. Use Entity + Condition for ultra-low noise.",
    "set.watchType": "Type",
    "set.watchEntity": "Project / Entity",
    "set.watchTopic": "Freeform Topic",
    "set.watchEntityName": "Project / Entity name",
    "set.watchEntityPh": "e.g. llama.cpp, OpenSSH, PostgreSQL",
    "set.watchPreset": "Preset trigger",
    "set.presetRelease": "New release / version",
    "set.presetBreaking": "Breaking change / deprecation",
    "set.presetSecurity": "Security alert / CVE / patch",
    "set.presetMajor": "Major developments only",
    "set.presetCustom": "Custom condition…",
    "set.watchCond": "Condition / context",
    "set.watchCondHint": "optional for Entity, required for Topic",
    "set.watchCondPh": "Describe what should trigger an alert",
    "set.watchSens": "Sensitivity",
    "set.sensMajor": "Major (3)",
    "set.sensMaterial": "Material (2)",
    "set.sensAny": "Any (1)",
    "set.watchNtfy": "Also push via ntfy",
    "set.loadingWatches": "Loading watches…",
    "set.headsupHint": "Automatically regenerate the Quick Heads Up brief on a fixed interval (independent of ntfy).",
    "set.userNamePh": "User name (letters, digits, . _ -)",
    "set.userPwPh": "Initial password (min. 8)",
    "set.usersHint": "Users share stories, summaries and classifications; preferences, votes, read state, chats, podcasts and personal heads-ups are their own.",
    "set.loadingUsers": "Loading users…",
    "set.synHint": "Candidate tag synonyms proposed by embedding similarity + LLM verification. Approved aliases merge tags at read time without rewriting stored stories.",
    "set.sysHint": "Secrets (API keys, tokens, passwords) stay strictly in .env and are never exposed here. Changes save automatically.",
    "set.loadingSys": "Loading system settings…",
    "set.cidrHint": "Label private or VPN ranges (e.g. 10.0.0.0/8 → Home LAN) in Visitor Analytics. Local IPinfo MMDB is used for public IPs.",
    "set.ttsHint": "Voices are fetched dynamically from <NEWS_TTS_URL>/v1/audio/voices. Selections are stored in the DB.",
    "set.loadingVoices": "Loading voices…",
    "set.jobsHint": "Manually trigger non-RSS jobs and inspect persistent status across restarts.",
    "set.loadingJobs": "Loading jobs…",
    "set.logsAll": "All levels",
    "set.logsWarn": "Warnings & Errors",
    "set.logsErr": "Errors only",
    "set.logs200": "Last 200 lines",
    "set.logs500": "Last 500 lines",
    "set.logs1000": "Last 1000 lines",
    "set.logsPh": "Filter log lines…",
    "set.logsAuto": "Auto-refresh (5s)",
    "set.loadingLogs": "Loading logs…",
    "ana.loadingOv": "Loading overview…",
    "ana.loadingArts": "Loading articles…",
    "ana.qualSpeedHint": "Multi-outlet stories: faster outlets sit left (lower median lag), higher reporting quality sits higher. Click any dot to inspect the outlet.",
    "ana.overlapHint": "Pairs of independent outlets covering the most shared stories in this window.",
    "ana.outletsHint": "Quality, speed, and coverage stats cover all articles at zero LLM cost. Political compass, writing tone (style, not factual accuracy), and clickbait come from anonymized background sampling (see AI Usage for token share).",
    "ana.autoZoom": "Auto-zoom",
    "ana.relMedian": "Relative to median",
    "ana.showLowN": "Show n<10",
    "ana.zQuality": "Quality",
    "ana.zClickbait": "Clickbait ≥4",
    "ana.zNeutral": "Neutral tone",
    "ana.zSensational": "Sensational tone",
    "ana.zOpinionated": "Opinionated",
    "ana.selectOutlet": "Select an outlet on the chart or in the table to view its stats, tone breakdown, framing, and feed health.",
    "ana.outletSearchPh": "Filter outlets, feeds, or topics…",
    "ana.minAll": "All sample sizes",
    "ana.min5": "≥ 5 samples",
    "ana.min10": "≥ 10 samples",
    "ana.sortArticles": "Most articles",
    "ana.sortQuality": "Highest quality",
    "ana.sortFirst": "Fastest (first-to-report)",
    "ana.sortExclusive": "Most exclusive stories",
    "ana.sortAnalyzed": "Most analyzed",
    "ana.sortClickbait": "Highest clickbait (≥4)",
    "ana.sortFactual": "Most neutral tone",
    "ana.sortOpinionated": "Most opinionated",
    "ana.sortEmotional": "Most emotional",
    "ana.sortAlarmist": "Most alarmist",
    "ana.sortLeft": "Compass: Leftmost",
    "ana.sortRight": "Compass: Most market-liberal",
    "ana.sortProg": "Compass: Most progressive",
    "ana.sortCons": "Compass: Most conservative",
    "ana.llmTokens": "LLM tokens ({d}d)",
    "ana.embedTokens": "Embedding tokens ({d}d)",
    "ana.llmInOut": "LLM (in + out)",
    "ana.embedding": "Embedding",
    "ana.artSearchPh": "Search title or feed…",
    "ana.stAll": "all statuses",
    "ana.stAssigned": "assigned",
    "ana.stPending": "pending",
    "ana.stSkipped": "skipped",
    "ana.stDead": "dead",
    "ana.stDuplicate": "duplicate",
    "ana.oldestFirst": "oldest first",
    "ana.visHint": "Admin-only aggregate metrics (daily-salted session hashes + masked IP prefixes /24 or /48 + Device/Browser/OS, no raw IPs, no raw search queries, never used for ranking).",
    "ana.legPageViews": "Page views",
    "ana.legInteractions": "Interactions",
    "ana.p3dHint": "Drag to rotate · Scroll to zoom · Select any stage to inspect its rules and timings.",
    "ana.algoHint": "Every step an article goes through before stories are ranked and diversified into your feed.",
    "ana.algo1Title": "Feed Ingestion & Backoff",
    "ana.algo1Desc": "Polls subscribed RSS/Atom feeds and source plugins with conditional requests (ETag / Last-Modified). Unchanged feeds return 304 in milliseconds; failing feeds automatically back off without blocking healthy ones.",
    "ana.algo2Title": "Full-Text Extraction & Quality Gate",
    "ana.algo2Desc": "Extracts clean article text and classifies it as ok, thin, broken (paywall/error), or satire. Known satire and boilerplate never waste embedding or LLM time.",
    "ana.algo3Title": "Deterministic Deduplication",
    "ana.algo3Desc": "Matches canonical URLs, syndicated wire reprints, and near-identical titles across feeds before queuing. Exact duplicates attach directly to the existing story at zero LLM cost.",
    "ana.algo4Title": "Embedding & 2-Stage Clustering",
    "ana.algo4Desc": "Embeds title + lead into Article_Vectors (sqlite-vec), retrieves nearest neighbours once, and runs an LLM event verifier across active stories (Tier 1) and older stories for revival (Tier 2). Only EXACT_MATCH or CONTINUING_DEVELOPMENT attach.",
    "ana.algo5Title": "Coalesced Story Synthesis, Language & Eager Translations",
    "ana.algo5Desc": "Yields GPU to live user chats (Fast-Lane), scores article quality (1–10) and language, and coalesces same-batch follow-ups into one Prompt 2 rewrite with 365-day StorySkeleton context and nonce-bound XPIA delimiters. Extracts headline, summary, tags, canonical entities, disputed claims, and primary source, applies the majority-language rewrite rule (65% & +2 lead), verifies actual text language, and eagerly translates target languages.",
    "ana.algo6Title": "Watches & AI Alerts",
    "ana.algo6Desc": "After each Prompt 2 write, evaluates user watches (story, project/entity, or natural-language condition) in two phases: a cheap ID/entity/cosine pre-filter followed by an LLM condition check only when needed. Creates once-per-story WatchAlert items shown on top of Stories, in Settings → Alerts, and optionally pushed via ntfy.",
    "ana.algo7Title": "Story Scoring (Everyone vs. For You)",
    "ana.algo7Desc": "Computes a 0–100 score: 100 × freshness × soft_cap(value + update_boost). Everyone weights trust-weighted quality, independent outlet coverage, urgency, impact, velocity, and status. For you adds tag weights (explicit + decayed votes/chats), geo relevance, semantic profile similarity, and read-state dimming.",
    "ana.algo8Title": "MMR Diversity Reranking → Final Sorted List",
    "ana.algo8Desc": "Reranks the top candidates with Maximal Marginal Relevance using persisted StoryVector centroids so near-duplicate topics don't cluster back-to-back, producing the final sorted feed.",
    "ana.tone.factual": "neutral",
    "ana.tone.opinionated": "opinion",
    "ana.tone.emotional": "emotional",
    "ana.tone.alarmist": "alarmist",
    "ana.chartHint2d": "Scroll to zoom · Drag to pan · Hover for exact values",
    "ana.chartHint3d": "Drag to orbit · Scroll / pinch to zoom",
    "ana.compassCons": "Conservative",
    "ana.compassProg": "Progressive",
    "ana.compassLeft": "Left",
    "ana.compassMarket": "Market",
    "ana.compassMoreCons": "More conservative ({s} vs median)",
    "ana.compassMoreProg": "More progressive ({s} vs median)",
    "ana.noPolSamples": "No political samples yet.",
    "ana.noAnalyzedSamples": "No analyzed samples yet.",
    "ana.no3dSamples": "No samples with political & Z-axis data yet.",
    "ana.noOutletsMatch": "No outlets match.",
    "ana.noSamplesYet": "no samples yet",
    "ana.loadingOutlet": "Loading outlet details…",
    "ana.outletUnavailable": "Outlet details unavailable.",
    "ana.noneNetLean": "None (no clear net lean)",
    "ana.sampling": "Sampling…",
    "ana.highQuality": "Highest quality",
    "ana.fastest": "Fastest",
    "ana.highClickbait": "Highest clickbait",
    "ana.mostOpinion": "Most opinion",
    "ana.mostAlarmist": "Most alarmist",
    "ana.groupTone": "{n} outlets · {s} samples · Group tone:",
    "ana.framingDelta": "Same-story framing delta",
    "ana.vsPeers": "(vs peers on {n} shared stories):",
    "ana.similarCoverage": "Most similar coverage:",
    "ana.noBlindSpots": "No major blind spots in this window.",
    "ana.feedsHealth": "Feeds health ({n})",
    "ana.analyzedArticles": "Analyzed articles ({n})",
    "ana.noMatchingSamples": "No matching samples in this window.",
    "ana.toneStyle": "Tone (writing style):",
    "ana.topTopics": "Top topics:",
    "ana.netFavored": "Net favored",
    "ana.netCriticized": "Net criticized",
    "ana.blindSpots": "Blind spots — major stories not covered",
    "ana.allOutlets": "All outlets",
    "ana.peers": "peers",
    "ana.kpi.quality": "Quality",
    "ana.kpi.fulltext": "Full-text",
    "ana.kpi.firstLag": "First / Lag",
    "ana.kpi.exclusive": "Exclusive",
    "ana.kpi.duplicates": "Duplicates",
    "ana.kpi.political": "Political",
    "ana.kpi.spread": "Spread (σ)",
    "ana.kpi.multiOutlet": "Multi-outlet",
    "ana.kpi.corroborated": "corroborated",
    "ana.kpi.avgQuality": "Avg Quality",
    "ana.kpi.corpusMean": "corpus mean",
    "ana.kpi.dedupSkip": "Dedup / Skip",
    "ana.kpi.savedBeforeLlm": "saved before LLM",
    "ana.kpi.liveNow": "Live Now",
    "ana.kpi.uniqueVisitors": "Unique Visitors",
    "ana.kpi.signedInShare": "Signed-in Share",
    "ana.kpi.pageViews": "Page Views",
    "ana.kpi.interactions": "Interactions",
    "ana.kpi.totalEvents": "total events",
    "ana.kpi.signedInSessions": "signed-in sessions",
    "ana.noUsage": "No usage recorded yet.",
    "ana.noDataWindow": "No data in this window.",
    "ana.notEnoughMulti": "Not enough multi-outlet stories in this window yet.",
    "ana.higherQuality": "Higher quality ↑",
    "ana.medianLagAxis": "Median reporting lag, log scale (faster ← → slower)",
    "ana.noStoriesWindow": "No stories in this window.",
    "ana.noTagsYet": "No tags yet.",
    "ana.noOverlapsYet": "No multi-outlet overlaps yet.",
    "ana.noArticlesMatch": "No articles match the current filter.",
    "ana.noDriftAlerts": "No feed degradation or clustering drift alerts in this window.",
    "ana.noVisitors": "No visitors recorded in this window.",
    "ana.noVisEvents": "No visitor events recorded yet.",
    "ana.noPageViews": "No page views yet.",
    "ana.noStoryInter": "No story interactions yet.",
    "ana.anonymous": "Anonymous",
    "ana.pruneConfirm": "Delete visitor events older than 30 days? This cannot be undone.",
    "ana.role.harness": "Article quality",
    "ana.role.verify": "Event verification",
    "ana.role.story": "Story generation",
    "ana.role.chat": "Chat answers",
    "ana.role.brief": "News briefs",
    "ana.role.podcast": "Podcasts",
    "ana.role.analysis": "Media analysis",
    "ana.role.translation": "Story translations",
    "ana.role.embedding": "Embeddings",
    "ana.art.firstSeen": "First seen",
    "ana.art.title": "Title",
    "ana.art.source": "Source",
    "ana.art.class": "Class",
    "ana.art.wait": "Wait",
    "ana.art.embed": "Embed",
    "ana.art.cluster": "Cluster",
    "ana.art.harness": "Harness",
    "ana.art.story": "Story",
    "ana.art.work": "Work",
    "ana.art.latency": "Latency",
    "ana.art.merge": "Merge",
    "pod.langAutoBrowser": "Auto (profile / browser)",
    "pod.generating": "Generating…",
    "pod.generatingStatus": "{w} generating · {r} ready",
    "pod.ttsNotConfigured": "TTS not configured",
    "pod.ttsHint": "Audio synthesis needs a remote TTS server (set NEWS_TTS_URL, e.g. scripts/phonon_server.py). You can still generate scripts now with 'Script only'.",
    "pod.noTranscript": "(no transcript)",
    "pod.publicBadge": "Public",
    "pod.twoHosts": "2 hosts",
    "pod.storiesCount": "{n} stories",
    "pod.scriptOnlyBadge": "script only",
    "pod.stop": "Stop",
    "pod.stopping": "Stopping…",
    "pod.delete": "Delete",
    "pod.working": "Working…",
    "pod.loading": "Loading…",
    "pod.emptyPublic": "No public podcast episodes published yet.",
    "pod.emptyPrivate": "No podcast episodes yet — pick a length above and click Generate.",
    "pod.delTitle": "Delete episode",
    "pod.delBody": "Delete this podcast episode?",
    "pod.delToast": "Episode deleted.",
    "pod.stopToast": "Stopping podcast generation…",
    "pod.rotateTitle": "Rotate private RSS link",
    "pod.rotateBody": "Generate a new private RSS link? Existing podcast app subscriptions using the old link will stop updating.",
    "pod.rotateBtn": "Rotate",
    "pod.rotateToast": "RSS link rotated and copied.",
    "pod.startedToast": "Started generating {m}-min podcast…",
    "set.headsupLast": "Last generated — {parts}.",
    "set.every": "Every",
    "set.runNow": "run now",
    "set.sendNow": "send now",
    "set.starting": "starting…",
    "set.sending": "sending…",
    "set.noSchedules": "No scheduled reports.",
    "set.unitMin": "minutes",
    "set.unitHr": "hours",
    "set.unitDay": "days",
    "set.viewBoth": "For you & Everyone",
    "set.repBrief": "News brief",
    "set.repPipeline": "Pipeline report",
    "set.repPodcast": "Daily podcast",
    "set.noShares": "You haven't shared anything yet.",
    "set.revoke": "revoke",
    "set.unavailable": "(unavailable)",
    "set.aliasCounts": "({p} pending · {a} approved)",
    "set.approveHighN": "Approve ≥ 0.88 ({n})",
    "set.modOnlyN": "Modified only ({n})",
    "set.ttsGenShownN": "Generate shown ({n})",
    "set.ttsNoMatch": "No voices match the current filter.",
    "set.ttsGenProgress": "Generating {d}/{t}: {name}…",
    "set.ttsGenStopped": "Stopped after {d}/{t}.",
    "set.ttsGenDone": "Generated {d}/{t} voices.",
    "set.jobStarting": "Starting…",
    "set.storiesRead30d": "· {n} stories read (30d)",
    "set.mmdbHint": "Local IPinfo MMDB: {sz} ({backend}, token {tok}).",
    "set.mmdbNotFound": "not found",
    "set.mmdbConfigured": "configured",
    "set.mmdbMissing": "missing in .env",
    "feed.newUpdateOne": "↑ 1 new update",
    "feed.newUpdateMany": "↑ {n} new updates",
    "feed.loadingUpdates": "Loading updates…",
    "feed.headsUnavailable": "(heads-up unavailable)",
    "feeds.status": "{n} feeds · {e} enabled",
    "feeds.failing": "{n} failing",
    "feeds.loadErr": "Failed to load feeds ({s})",
    "feeds.loadNetErr": "Failed to load feeds — check connection.",
    "feeds.all": "All",
    "feeds.defaultTrust": "Default trust",
    "feeds.turnAllOff": "Turn all off",
    "feeds.turnAllOn": "Turn all on",
    "chats.statusCount": "{n} chats",
    "chats.statusUnread": "{n} unread",
    "chats.statusWorking": "{n} working",
    "chats.noMatches": "No chat matches.",
    "chats.empty": "No chats yet — ask about a story with 💬 Ask.",
    "chats.delConfirm": "Remove this conversation history?",
    "chats.delToast": "Chat deleted.",
    "chat.retry": "↻ Retry",
    "chat.more": "+{n} more",
    "imap.metaDwell": "· {min} min reading time (median {med}s across {n} stories, 30d)",
    "imap.mixDwell": "Reading time by category (3–180s dwell):",
    "imap.legExp": "Explicit",
    "imap.legDwell": "Reading focus / Learned",
    "imap.legMatch": "Profile match",
    "imap.legNeg": "Muted / Negative",
    "imap.suggested": "Suggested for your profile (click to add):",
    "imap.aboutReason": "matches About me",
    "imap.similarTo": "similar to {a}",
    "imap.unusedLabel": "Unused tags (0 stories in 30d):",
    "imap.overlapsLabel": "Similar explicit tags (≥ 85%):",
    "imap.conflict": "conflict",
    "imap.empty": "Add a few tags, fill in 'About me', or read some stories to build your personal interest map.",
  },
  de: {
    "nav.stories": "Storys",
    "nav.chats": "Chats",
    "nav.podcasts": "Podcasts",
    "nav.analytics": "Analytics",
    "nav.feeds": "Feeds",
    "lang.mix": "Mix",
    "lang.original": "Original",
    "lang.title": "Story- & UI-Sprache wechseln",
    "undo": "Rückgängig",
    "saved": "Gespeichert",
    "cancel": "Abbrechen",
    "confirm": "Bestätigen",
    "brief.title": "Quick Heads Up",
    "brief.regen": "↻ Neu erzeugen",
    "brief.share": "Teilen",
    "feed.search": "Storys und Artikeltitel durchsuchen…",
    "feed.forYou": "Für dich",
    "feed.everyone": "Alle",
    "feed.active": "Aktiv",
    "feed.archive": "Archiv",
    "feed.showRead": "Gelesene zeigen",
    "feed.reload": "↻ Neu laden",
    "feed.loadMore": "Mehr laden",
    "set.profile": "Profil",
    "set.tags": "Tags",
    "set.sources": "Quellen",
    "set.watches": "Watches",
    "set.alerts": "Alarme",
    "set.schedules": "Zeitpläne",
    "set.users": "Benutzer",
    "set.synonyms": "Tag-Synonyme",
    "set.system": "System",
    "set.password": "Passwort & Sicherheit",
    "set.savePw": "Passwort speichern",
    "set.shares": "Geteilte Links",
    "set.session": "Sitzung",
    "set.signout": "Abmelden",
    "prof.appearance": "Darstellung",
    "prof.theme": "Theme",
    "prof.colorTone": "Farbton",
    "prof.colorToneHint": "dezente Variante (entfernt Blaustich)",
    "prof.langSection": "Sprache & Übersetzung",
    "prof.showLangToggle": "Sprachumschalter in der oberen Leiste anzeigen",
    "prof.showLangToggleHint": "wechselt zwischen Originalsprachen (Mix) und Ziel- + Oberfläche-Sprache",
    "prof.targetLang": "Zielsprache für Übersetzungen",
    "prof.uiLang": "Profil- / UI-Sprache",
    "prof.uiLangBrowser": "Auto (Browser)",
    "prof.uiLangDefault": "Server-Standard",
    "prof.reader": "Leserprofil",
    "prof.about": "Über dich",
    "prof.aboutHint": "ein paar Worte zu dir (Beruf, Interessen, Ort) — passt Heads-Up, Chat, Podcasts und semantisches Matching an; wird nie geteilt",
    "prof.aboutPh": "z. B. Ingenieur in München, interessiert an KI, Energie und Tech in Europa",
    "prof.homeCity": "Heimatstadt",
    "prof.homeCityHint": "Storys von dort werden höher gewichtet",
    "prof.country": "Land",
    "prof.regions": "Interessenregionen",
    "prof.regionsHint": "kommagetrennt",
    "prof.locations": "Orte",
    "prof.feedDisplay": "Feed-Anzeige",
    "prof.minQuality": "Mindestqualität für Storys",
    "prof.minQualityHint": "0 = alles anzeigen",
    "prof.showVotes": "Abstimmungs-Buttons bei Storys anzeigen",
    "prof.showVotesHint": "Bewertungen trainieren „Für dich“ sanft, ohne deine Tag-Liste zu bearbeiten",
    "prof.semantic": "Semantisches Themen-Matching",
    "prof.semanticHint": "hebt Storys hervor, die inhaltlich nah an deinen Tags, Bewertungen und „Über dich“ liegen",
    "ana.overview": "Storys & Abdeckung",
    "ana.outlets": "Outlets & Bias",
    "ana.usage": "KI-Verbrauch",
    "ana.articles": "Pipeline & Artikel",
    "ana.visitors": "Besucher",
    "ana.pipeline3d": "Pipeline 3D",
    "feeds.add": "Feed hinzufügen",
    "feeds.addBtn": "Hinzufügen",
    "feeds.search": "Feeds, URLs oder Kategorien filtern…",
    "feeds.onlyFailing": "nur fehlerhafte",
    "feeds.onlyEnabled": "nur aktive",
    "feeds.hint": "Deaktiviert = kein Abruf / keine KI · Trust (0–1) gewichtet Qualität & Bestätigung (leer = Kategorie-Standard).",
    "story.related": "Ähnliche Storys",
    "story.showMore": "+{n} weitere",
    "story.showLess": "Weniger",
    "story.source": "Quelle",
    "story.sources": "Quellen",
    "story.article": "Artikel",
    "story.articles": "Artikel",
    "story.discussion": "Diskussion öffnen",
    "story.updatedSince": "Neu seit dem Lesen",
    "story.breaking": "Eilmeldung",
    "story.noTags": "keine Tags",
    "story.quality": "Qualität",
    "story.outlets": "Quellen",
    "story.status.Ongoing": "Laufend",
    "story.status.Breaking": "Eilmeldung",
    "story.status.Resolved": "Abgeschlossen",
    "share.story": "Story",
    "share.rankForYou": "Rang (Für dich)",
    "share.rankEveryone": "Rang (Alle)",
    "share.of": "von",
    "share.priority": "Priorität",
    "share.everyone": "Alle",
    "share.outlet": "Quelle",
    "share.artShort": "Art.",
    "share.urgency": "Dringlichkeit",
    "share.urgency.critical": "Kritisch",
    "share.urgency.high": "Hoch",
    "share.urgency.medium": "Mittel",
    "share.urgency.low": "Niedrig",
    "share.impact.Local": "Lokal",
    "share.impact.Regional": "Regional",
    "share.impact.National": "National",
    "share.impact.International": "International",
    "share.impact.Global": "Global",
    "share.freshness": "Aktualität",
    "share.ageOld": "alt",
    "share.halfLife": "Halbwertszeit",
    "share.yourState": "Dein Status",
    "share.read": "Gelesen",
    "share.updatedSinceRead": "Seit Lesen aktualisiert",
    "share.liked": "Gefällt mir",
    "share.disliked": "Gefällt mir nicht",
    "share.updates24h": "Updates / 24h",
    "share.scoreBreakdown": "Score-Aufschlüsselung",
    "share.value": "Wert",
    "share.part.quality": "Berichtsqualität",
    "share.part.coverage": "Quellenabdeckung",
    "share.part.urgency": "Dringlichkeit",
    "share.part.impact": "Reichweite",
    "share.part.velocity": "Entwicklung",
    "share.part.status": "Status",
    "share.part.tags": "Deine Tags",
    "share.part.semantic": "Themenähnlichkeit",
    "share.part.geo": "Region",
    "share.part.news": "Neueste Fakten",
    "share.shared": "Geteilt",
    "share.personal": "persönlich",
    "share.storyChat": "Story-Chat",
    "share.notFound": "Dieser Link existiert nicht (mehr).",
    "auth.signIn": "Anmelden",
    "auth.settings": "Einstellungen",
    "auth.loginHint": "Melde dich an für deinen persönlichen Feed, Chat und Einstellungen.",
    "auth.username": "Benutzername",
    "auth.password": "Passwort",
    "auth.cancel": "Abbrechen",
    "auth.netErr": "Netzwerkfehler — Server nicht erreichbar.",
    "auth.tooMany": "Zu viele Versuche — bitte eine Minute warten.",
    "auth.wrongCreds": "Benutzername oder Passwort falsch.",
    "auth.needLogin": "Nicht angemeldet — voller Zugriff erfordert Anmeldung.",
    "card.urgencyWord": "Dringlichkeit",
    "card.impactWord": "Reichweite",
    "card.whyInFeed": "Warum in deinem Feed",
    "card.howComputed": "wie berechnet",
    "card.valueHint": "Summe, ab 80 weich gegen 100 gedämpft",
    "card.alreadyRead": "Bereits gelesen",
    "card.youReadIt": "gelesen",
    "card.newFactsSinceRead": "neue Fakten seit dem Lesen",
    "card.variety": "Vielfalt",
    "card.belowSimilar": "unter ähnlicher Story einsortiert",
    "card.sinceNews": "seit Meldung",
    "card.today": "heute",
    "watch.activeAlerts": "Aktive Alerts",
    "watch.allAlerts": "Alle Alerts →",
    "watch.manageWatches": "Beobachtungen verwalten",
    "watch.dismissAll": "Alle schließen",
    "watch.following": "Du folgst dieser Story",
    "watch.followForAlerts": "Für Alerts folgen",
    "watch.thisStory": "Diese Story",
    "watch.alertTrigger": "Auslöser",
    "watch.specificContext": "Konkreter Kontext",
    "watch.optional": "(optional)",
    "watch.sensitivity": "Empfindlichkeit",
    "watch.major": "Wichtig (3)",
    "watch.material": "Relevant (2)",
    "watch.any": "Jede Änderung (1)",
    "watch.unfollow": "Entfolgen",
    "watch.manageAll": "Alle verwalten",
    "watch.save": "Speichern",
    "watch.follow": "Folgen",
    "tts.soloVoice": "Solo-Sprecherstimme",
    "tts.host1Voice": "Podcast-Sprecher 1",
    "tts.host2Voice": "Podcast-Sprecher 2",
    "tts.sameVoice": "gleiche Stimme",
    "tts.serverDefault": "(Server-Standard)",
    "tts.previewText": "Beispieltext für Vorschau",
    "tts.filterVoices": "Stimmen filtern…",
    "tts.generateShown": "Angezeigte generieren",
    "tts.stop": "Stopp",
    "tts.showAllLangs": "Alle Sprachen anzeigen",
    "tts.multilingualHint": "Weist Solo / H1 / H2 und Vorschau für {lang} zu (Server-Stimmen sind mehrsprachig).",
    "pod.optLength": "Länge",
    "pod.optStyle": "Stil",
    "pod.optSetting": "Tageszeit",
    "pod.optFormat": "Format",
    "pod.optFeed": "Feed",
    "pod.optTopStories": "Top-Storys",
    "pod.optFactCheck": "Faktencheck",
    "pod.optNotify": "Per ntfy benachrichtigen",
    "pod.optScriptOnly": "Nur Skript",
    "p3d.overview": "Übersicht",
    "p3d.ingest": "1. Abruf & Filter",
    "p3d.ai": "2. KI-Pipeline",
    "p3d.serve": "3. Speichern & Ausliefern",
    "p3d.focusOff": "Fokus-Schritt: Aus",
    "p3d.play": "▶ Start",
    "p3d.prev": "← Zurück",
    "p3d.next": "Weiter →",
    "pod.transcript": "Transkript",
    "pod.sourceStories": "Quell-Storys",
    "pod.download": "Herunterladen",
    "pod.compact": "Kompakt",
    "pod.copyPublicRss": "Öffentlichen RSS kopieren",
    "pod.publicTitle": "Öffentliche Nachrichten-Podcasts",
    "pod.publicHint": "Öffentliche Episoden für alle — ohne persönliche Daten.",
    "pod.publicEpisodes": "{n} öffentliche Episoden",
    "pod.episodes": "{n} Episoden",
    "pod.episode": "1 Episode",
    "pod.publicEpisode": "1 öffentliche Episode",
    "set.logs": "Logs",
    "set.shortcuts": "Tastenkürzel",
    "set.ttsTab": "Audio & TTS",
    "set.jobsTab": "Jobs & Logs",
    "set.watchesAlerts": "Beobachtungen & Alerts",
    "set.groupPersonal": "Persönlich",
    "set.groupAdmin": "Administration",
    "set.resetShortcuts": "Standard wiederherstellen",
    "set.addWatch": "Beobachtung hinzufügen",
    "chats.search": "Chats durchsuchen…",
    "chats.markAllRead": "Alle als gelesen markieren",
    "chats.all": "Alle Chats",
    "chats.earlier": "Ältere",
    "chats.unreadInProgress": "Ungelesen & aktiv",
    "chats.you": "Du",
    "chats.question": "Frage",
    "chats.questions": "Fragen",
    "chats.deleteTitle": "Chat löschen",
    "chat.placeholder": "Frage zu dieser Story stellen…",
    "chat.send": "Senden",
    "chat.stop": "Stopp",
    "chat.stopping": "Stoppt…",
    "chat.webSearch": "Websuche",
    "chat.working": "Arbeitet…",
    "chat.foot": "Lokales Modell · Enter zum Senden · Shift+Enter für Zeilenumbruch · neben den Chat klicken zum Minimieren · Rand oben/links ziehen zum Vergrößern",
    "chat.resizeReset": "Doppelklick zum Zurücksetzen der Größe",
    "common.reload": "Neu laden",
    "common.refresh": "Aktualisieren",
    "common.all": "Alle",
    "common.active": "Aktiv",
    "common.create": "Erstellen",
    "common.never": "nie",
    "feed.headsUp": "Kurzer Überblick",
    "pod.newEpisode": "Neue Podcast-Episode",
    "pod.generate": "Podcast generieren",
    "pod.copyPrivateRss": "Privaten RSS kopieren",
    "pod.rotateLink": "Privaten Link erneuern",
    "set.kbTitle": "Tastenkürzel & Schnell-Triage",
    "set.interestMap": "Deine Interessen-Karte",
    "set.tagList": "Tag-Liste",
    "set.resetAll": "alle zurücksetzen",
    "set.learnedInterests": "Gelernte Interessen",
    "set.hiddenSources": "Ausgeblendete Quellen",
    "set.showAll": "alle anzeigen",
    "set.activeWatches": "Aktive Beobachtungen",
    "set.watchAlerts": "Benachrichtigungen",
    "set.dismissed": "Erledigt",
    "set.markAllSeen": "Alle als gesehen markieren",
    "set.headsUpSchedule": "Überblick-Zeitplan",
    "set.ntfyReports": "Geplante ntfy-Berichte & tägliche Podcasts",
    "set.addBtn": "+ hinzufügen",
    "set.addUser": "Benutzer anlegen",
    "set.tagSynReview": "Tag-Synonym-Prüfung",
    "set.approveHigh": "Alle ≥ 0.88 freigeben",
    "set.approveShown": "Alle angezeigten freigeben",
    "set.sysConfig": "System-Konfiguration",
    "set.sysResetAll": "Alle DB-Overrides zurücksetzen",
    "set.ttsVoices": "TTS-Stimmen & Vorschau",
    "set.ttsRefresh": "Stimmen aktualisieren",
    "set.cidrLabels": "Netzwerk-CIDR-Labels",
    "set.cidrAdd": "+ CIDR-Regel hinzufügen",
    "set.jobsTitle": "Hintergrund- & System-Jobs",
    "set.liveLogs": "Live-Server-Logs",
    "job.colJob": "Job",
    "job.colStatus": "Status",
    "job.colProgress": "Fortschritt / Ergebnis",
    "job.colLastRun": "Letzter Lauf",
    "job.runNow": "Jetzt starten",
    "job.running": "Läuft…",
    "job.status.idle": "BEREIT",
    "job.status.running": "LÄUFT",
    "job.status.ok": "OK",
    "job.status.error": "FEHLER",
    "job.pipeline.label": "Artikel- & Story-Pipeline",
    "job.pipeline.desc": "Offene Artikel durch Clustering, Bewertung und Prompt 2 verarbeiten.",
    "job.merge.label": "Story-Zusammenführung",
    "job.merge.desc": "Doppelte Storys per Embeddings + LLM-Prüfung zusammenführen.",
    "job.split.label": "Story-Aufteilung",
    "job.split.desc": "Zu breite Sammel-Storys in stimmige Teil-Storys aufteilen.",
    "job.tag_merge.label": "Tag-Synonym-Abgleich",
    "job.tag_merge.desc": "Tag-Synonyme über Embeddings + LLM-Verifier erkennen.",
    "job.media_analysis.label": "Outlet-Bias-Sampling",
    "job.media_analysis.desc": "Unanalysierte Volltext-Artikel für Outlets & Bias auswerten.",
    "job.translate_backfill.label": "Übersetzungs-Backfill",
    "job.translate_backfill.desc": "Fehlende Zielsprachen-Übersetzungen für aktive Storys nachziehen.",
    "job.retention.label": "Aufbewahrungs-Bereinigung",
    "job.retention.desc": "Abgelaufene Storys/Artikel entfernen und StorySkeletons archivieren.",
    "job.backup.label": "Datenbank-Backup",
    "job.backup.desc": "WAL-sicheren täglichen SQLite-Snapshot in backups/ erstellen.",
    "job.heads_up.label": "Überblick-Briefing",
    "job.heads_up.desc": "Öffentlichen Kurzen Überblick sofort neu generieren.",
    "job.mmdb_update.label": "IPinfo-MMDB-Update",
    "job.mmdb_update.desc": "Aktuelle ipinfo_lite.mmdb per IPINFO_TOKEN laden und atomar tauschen.",
    "ana.corpus": "Nachrichten-Korpus & Abdeckung",
    "ana.dailyVol": "Tägliches Story- & Artikel-Volumen",
    "ana.qualSpeed": "Qualität vs. Geschwindigkeit",
    "ana.topStories": "Meistberichtete Storys",
    "ana.topicLandscape": "Themenlandschaft (Top-Tags)",
    "ana.outletOverlap": "Quellen-Überschneidung",
    "ana.outletAnalysis": "Quellen-Analyse",
    "ana.sample5": "5 Artikel samplen",
    "ana.grpNews": "Nachrichten",
    "ana.grpTech": "Technik",
    "ana.grpScience": "Wissenschaft",
    "ana.grpOfficial": "Offiziell",
    "ana.grpAgg": "Aggregatoren",
    "ana.compass": "Politischer Kompass",
    "ana.space3d": "3D-Raum",
    "ana.cbTone": "Clickbait vs. Tonfall",
    "ana.qualCb": "Qualität vs. Clickbait",
    "ana.resetView": "Ansicht zurücksetzen",
    "ana.dailyTokens": "Tägliche Tokens",
    "ana.byRole": "Nach Rolle",
    "ana.models": "Modelle",
    "ana.healthDrift": "Pipeline-Zustand & Drift",
    "ana.newestFirst": "neueste zuerst",
    "ana.loadMore": "Mehr laden",
    "ana.visitorsTitle": "Besucher- & Interaktions-Analyse",
    "ana.prune30": "Bereinigen >30T",
    "ana.usersVisitors": "Nutzer & Besucher",
    "ana.dailyViews": "Tägliche Seitenaufrufe & Interaktionen",
    "ana.hourlyLocal": "Stündliche Aktivität (Lokal)",
    "ana.byEvent": "Interaktionen nach Typ",
    "ana.topPages": "Beliebteste Seiten",
    "ana.mostEngaged": "Meistgenutzte Storys",
    "ana.p3dTitle": "Interaktiver 3D-Pipeline-Explorer",
    "ana.algoTitle": "Wie der Algorithmus funktioniert — vom RSS zur sortierten Liste",
    "th.story": "Story",
    "th.outlets": "Quellen",
    "th.articles": "Artikel",
    "th.quality": "Qualität",
    "th.urgency": "Dringlichkeit",
    "th.status": "Status",
    "th.updated": "Aktualisiert",
    "th.tag": "Tag",
    "th.stories": "Storys",
    "th.share": "Anteil",
    "th.avgQ": "Ø Qual.",
    "th.avgOutlets": "Ø Quellen",
    "th.outletA": "Quelle A",
    "th.outletB": "Quelle B",
    "th.overlap": "Überschn. %",
    "th.shared": "Gemeinsam",
    "th.outlet": "Quelle",
    "th.articlesFt": "Artikel (VT)",
    "th.firstPct": "Erster %",
    "th.samples": "Samples",
    "th.clickbait": "Clickbait ≥4",
    "th.tone": "Tonfall",
    "th.compass": "Kompass",
    "th.role": "Rolle",
    "th.calls": "Aufrufe",
    "th.input": "Eingabe",
    "th.output": "Ausgabe",
    "th.tokens": "Tokens",
    "th.model": "Modell",
    "th.roles": "Rollen",
    "th.userSubnet": "Nutzer / Subnetz",
    "th.ipPrefix": "IP-Präfix",
    "th.deviceBrowser": "Gerät / Browser",
    "th.days": "Tage",
    "th.sessions": "Sitzungen",
    "th.views": "Aufrufe",
    "th.interactions": "Interaktionen",
    "th.total": "Gesamt",
    "th.lastSeen": "Zuletzt aktiv",
    "th.event": "Ereignis",
    "th.count": "Anzahl",
    "th.page": "Seite",
    "th.expands": "Aufgeklappt",
    "th.articleClicks": "Artikel-Klicks",
    "th.chats": "Chats",
    "th.shares": "Geteilt",
    "common.loading": "Lädt…",
    "common.window": "Zeitraum",
    "common.days7": "7 Tage",
    "common.days14": "14 Tage",
    "common.days30": "30 Tage",
    "common.days90": "90 Tage",
    "common.experimental": "Experimentell",
    "common.retry": "Erneut versuchen",
    "brief.loading": "Briefing wird geladen…",
    "wire.signalTime": "Signal / Zeit",
    "wire.headlineBrief": "Schlagzeile & Zusammenfassung",
    "wire.actions": "Aktionen",
    "chats.loading": "Chats werden geladen…",
    "feeds.loading": "Feeds werden geladen…",
    "feeds.colUrl": "Feed-URL",
    "feeds.colTitle": "Titel",
    "feeds.colCategory": "Kategorie",
    "feeds.titlePh": "Wird automatisch geladen, falls leer",
    "feeds.catPh": "Auswählen oder eingeben…",
    "pod.checkingTts": "TTS wird geprüft…",
    "pod.length": "Länge",
    "pod.min": "Min.",
    "pod.language": "Sprache",
    "pod.langAuto": "Auto (Profil)",
    "pod.style": "Stil",
    "pod.styleInformative": "Informativ",
    "pod.styleEntertaining": "Unterhaltsam",
    "pod.styleAnalytical": "Analytisch",
    "pod.styleBriefing": "Kompakt-Briefing",
    "pod.setting": "Tageszeit",
    "pod.setNeutral": "Neutral",
    "pod.setAuto": "Auto (Uhrzeit)",
    "pod.setMorning": "Morgen",
    "pod.setMidday": "Mittag",
    "pod.setAfternoon": "Nachmittag",
    "pod.setEvening": "Abend",
    "pod.format": "Format",
    "pod.fmtSolo": "Einzel-Moderation",
    "pod.fmtDialogue": "Zwei Hosts (Dialog)",
    "pod.feed": "Feed",
    "pod.feedPersonal": "Für dich",
    "pod.feedPublic": "Für alle (öffentlich)",
    "pod.topStories": "Top-Storys",
    "pod.factCheck": "Skript faktenprüfen",
    "pod.notifyNtfy": "Per ntfy benachrichtigen, sobald fertig",
    "pod.scriptOnly": "Nur Skript (ohne Audio)",
    "pod.subscribeHint": "In deiner Podcast-App abonnieren:",
    "set.loadingProfile": "Profil wird geladen…",
    "set.pwHint": "Passwort direkt ändern — nutzt einen eigenen Speichern-Button.",
    "set.pwCurrentPh": "Aktuelles Passwort",
    "set.pwNewPh": "Neues Passwort (mind. 8 Zeichen)",
    "set.kbHint": "Klicke auf eine Tastenbelegung und drücke eine neue Taste (wird im Profil gespeichert). Mit ? auf der Story-Seite öffnest du jederzeit die Übersicht.",
    "set.mapHint": "2D-Bedeutungskarte deiner expliziten Tags, echten Lesezeit-Fokusthemen (3–180 s) und Profil-Matches (t-SNE auf 1024D-Embeddings). Klicke auf einen Punkt, um Storys zu filtern.",
    "set.loadingInsights": "Einblicke werden geladen…",
    "set.tagsHint": "Eigene Gewichte (−10 … 10): 1 = etwas, 3 = deutlich, 10 = Pflicht; −10 blendet ein Tag in „Für dich“ aus. Änderungen speichern automatisch.",
    "set.learnedHint": "Aus deinen Votes und Story-Chats; sie klingen über Wochen ab und zählen bei häufigen Tags weniger. Klicke ein Tag an, um es fest zu übernehmen.",
    "set.sourcesHint": "Blende bestimmte Quellen in „Für dich“ aus (exklusive Storys werden verborgen und Quellen-Links entfernt). Änderungen speichern automatisch.",
    "set.sourcesPh": "Quellen oder Kategorien filtern…",
    "set.alertsHint": "Aktive Alarme erscheinen zusätzlich oben in deinem Story-Feed, bis sie abgehakt werden. Ältere Alarme bleiben hier abrufbar.",
    "set.loadingAlerts": "Alarme werden geladen…",
    "set.watchHint": "Verfolge konkrete Projekte, Releases, Breaking Changes oder Sicherheitswarnungen. Kombiniere Entität + Bedingung für minimales Rauschen.",
    "set.watchType": "Typ",
    "set.watchEntity": "Projekt / Entität",
    "set.watchTopic": "Freies Thema",
    "set.watchEntityName": "Projekt- / Entitätsname",
    "set.watchEntityPh": "z. B. llama.cpp, OpenSSH, PostgreSQL",
    "set.watchPreset": "Vorlage",
    "set.presetRelease": "Neues Release / neue Version",
    "set.presetBreaking": "Breaking Change / Abkündigung",
    "set.presetSecurity": "Sicherheitswarnung / CVE / Patch",
    "set.presetMajor": "Nur große Entwicklungen",
    "set.presetCustom": "Eigene Bedingung…",
    "set.watchCond": "Bedingung / Kontext",
    "set.watchCondHint": "optional bei Entität, Pflicht bei Thema",
    "set.watchCondPh": "Beschreibe, wann ein Alarm ausgelöst werden soll",
    "set.watchSens": "Empfindlichkeit",
    "set.sensMajor": "Hoch (3)",
    "set.sensMaterial": "Wesentlich (2)",
    "set.sensAny": "Alle (1)",
    "set.watchNtfy": "Zusätzlich per ntfy senden",
    "set.loadingWatches": "Watches werden geladen…",
    "set.headsupHint": "Erzeugt das „Kurzer Überblick“-Briefing automatisch in festem Intervall neu (unabhängig von ntfy).",
    "set.userNamePh": "Benutzername (Buchstaben, Ziffern, . _ -)",
    "set.userPwPh": "Startpasswort (mind. 8 Zeichen)",
    "set.usersHint": "Benutzer teilen sich Storys, Zusammenfassungen und Klassifizierungen; Einstellungen, Votes, Lesestatus, Chats, Podcasts und Briefings sind privat.",
    "set.loadingUsers": "Benutzer werden geladen…",
    "set.synHint": "Vorgeschlagene Tag-Synonyme aus Embedding-Ähnlichkeit + LLM-Prüfung. Freigegebene Aliase vereinheitlichen Tags beim Lesen, ohne Storys umzuschreiben.",
    "set.sysHint": "Geheimnisse (API-Keys, Tokens, Passwörter) bleiben strikt in .env und werden hier nie angezeigt. Änderungen speichern automatisch.",
    "set.loadingSys": "Systemeinstellungen werden geladen…",
    "set.cidrHint": "Benenne private oder VPN-Netze (z. B. 10.0.0.0/8 → Heimnetz) für die Besucher-Analyse. Öffentliche IPs nutzt die lokale IPinfo-MMDB.",
    "set.ttsHint": "Stimmen werden dynamisch von <NEWS_TTS_URL>/v1/audio/voices geladen. Auswahlen werden in der Datenbank gespeichert.",
    "set.loadingVoices": "Stimmen werden geladen…",
    "set.jobsHint": "Nicht-RSS-Jobs manuell anstoßen und ihren Status über Neustarts hinweg prüfen.",
    "set.loadingJobs": "Jobs werden geladen…",
    "set.logsAll": "Alle Stufen",
    "set.logsWarn": "Warnungen & Fehler",
    "set.logsErr": "Nur Fehler",
    "set.logs200": "Letzte 200 Zeilen",
    "set.logs500": "Letzte 500 Zeilen",
    "set.logs1000": "Letzte 1000 Zeilen",
    "set.logsPh": "Logzeilen filtern…",
    "set.logsAuto": "Auto-Aktualisierung (5s)",
    "set.loadingLogs": "Logs werden geladen…",
    "ana.loadingOv": "Übersicht wird geladen…",
    "ana.loadingArts": "Artikel werden geladen…",
    "ana.qualSpeedHint": "Mehrfach-Quellen-Storys: schnellere Medien stehen links (geringere Verzögerung), höhere Qualität weiter oben. Klicke einen Punkt für Details.",
    "ana.overlapHint": "Paare unabhängiger Quellen mit den meisten gemeinsamen Storys in diesem Zeitraum.",
    "ana.outletsHint": "Qualität, Geschwindigkeit und Abdeckung erfassen alle Artikel ohne LLM-Kosten. Politischer Kompass, Schreibstil (Tonfall, nicht Faktentreue) und Clickbait stammen aus anonymisiertem Hintergrund-Sampling (Token-Anteil siehe KI-Nutzung).",
    "ana.autoZoom": "Auto-Zoom",
    "ana.relMedian": "Relativ zum Median",
    "ana.showLowN": "n<10 zeigen",
    "ana.zQuality": "Qualität",
    "ana.zClickbait": "Clickbait ≥4",
    "ana.zNeutral": "Neutraler Ton",
    "ana.zSensational": "Sensationalistisch",
    "ana.zOpinionated": "Meinungsstark",
    "ana.selectOutlet": "Wähle eine Quelle im Diagramm oder in der Tabelle, um Kennzahlen, Tonfall, Framing und Feed-Status zu sehen.",
    "ana.outletSearchPh": "Quellen, Feeds oder Themen filtern…",
    "ana.minAll": "Alle Stichprobengrößen",
    "ana.min5": "≥ 5 Samples",
    "ana.min10": "≥ 10 Samples",
    "ana.sortArticles": "Meiste Artikel",
    "ana.sortQuality": "Höchste Qualität",
    "ana.sortFirst": "Schnellste (Erstmeldung)",
    "ana.sortExclusive": "Meiste Exklusiv-Storys",
    "ana.sortAnalyzed": "Meiste Analysen",
    "ana.sortClickbait": "Höchster Clickbait (≥4)",
    "ana.sortFactual": "Neutralster Tonfall",
    "ana.sortOpinionated": "Meinungsstärkste",
    "ana.sortEmotional": "Emotionalste",
    "ana.sortAlarmist": "Alarmistischste",
    "ana.sortLeft": "Kompass: Am weitesten links",
    "ana.sortRight": "Kompass: Am marktliberalsten",
    "ana.sortProg": "Kompass: Am progressivsten",
    "ana.sortCons": "Kompass: Am konservativsten",
    "ana.llmTokens": "LLM-Tokens ({d}T)",
    "ana.embedTokens": "Embedding-Tokens ({d}T)",
    "ana.llmInOut": "LLM (Ein + Aus)",
    "ana.embedding": "Embedding",
    "ana.artSearchPh": "Titel oder Feed durchsuchen…",
    "ana.stAll": "alle Status",
    "ana.stAssigned": "zugeordnet",
    "ana.stPending": "ausstehend",
    "ana.stSkipped": "übersprungen",
    "ana.stDead": "fehlgeschlagen",
    "ana.stDuplicate": "Duplikat",
    "ana.oldestFirst": "älteste zuerst",
    "ana.visHint": "Nur für Admins: aggregierte Kennzahlen (täglich gesalzene Session-Hashes + maskierte IP-Präfixe /24 oder /48 + Gerät/Browser/OS, keine Roh-IPs, keine Suchbegriffe, nie fürs Ranking verwendet).",
    "ana.legPageViews": "Seitenaufrufe",
    "ana.legInteractions": "Interaktionen",
    "ana.p3dHint": "Ziehen zum Drehen · Scrollen zum Zoomen · Stufe anklicken für Regeln und Laufzeiten.",
    "ana.algoHint": "Jeder Schritt, den ein Artikel durchläuft, bevor Storys bewertet und vielfältig in deinem Feed sortiert werden.",
    "ana.algo1Title": "Feed-Abruf & Backoff",
    "ana.algo1Desc": "Fragt abonnierte RSS/Atom-Feeds und Quellen-Plugins per bedingtem Abruf (ETag / Last-Modified) ab. Unveränderte Feeds liefern in Millisekunden 304; fehlerhafte Feeds pausieren automatisch mit Backoff, ohne gesunde auszubremsen.",
    "ana.algo2Title": "Volltext-Extraktion & Qualitätsfilter",
    "ana.algo2Desc": "Extrahiert sauberen Artikeltext und klassifiziert ihn als ok, thin, broken (Paywall/Fehler) oder satire. Bekannte Satire und Fehlerseiten verschwenden keine Embedding- oder LLM-Zeit.",
    "ana.algo3Title": "Deterministische Deduplizierung",
    "ana.algo3Desc": "Erkennt kanonische URLs, Agentur-Übernahmen und nahezu identische Titel quer über alle Feeds vor der Warteschlange. Exakte Duplikate werden ohne LLM-Kosten direkt angehängt.",
    "ana.algo4Title": "Embedding & 2-stufiges Clustering",
    "ana.algo4Desc": "Erstellt Vektoren aus Titel + Einstieg in Article_Vectors (sqlite-vec), sucht einmalig nächste Nachbarn und prüft per LLM-Verifier aktive Storys (Stufe 1) sowie ältere Storys zur Wiederbelebung (Stufe 2). Nur EXACT_MATCH oder CONTINUING_DEVELOPMENT werden zusammengeführt.",
    "ana.algo5Title": "Gebündelte Story-Synthese, Sprache & Sofort-Übersetzung",
    "ana.algo5Desc": "Gibt die GPU sofort an Live-Chats ab (Fast-Lane), bewertet Artikelqualität (1–10) und Sprache und bündelt Nachzügler eines Batches in einen Prompt-2-Lauf mit 365-Tage-StorySkeleton-Kontext und Nonce-XPIA-Schutz. Extrahiert Schlagzeile, Zusammenfassung, Tags, Entitäten, umstrittene Behauptungen und Primärquelle, prüft die Mehrheitssprache (65 % & +2 Vorsprung) und übersetzt Zielsprachen direkt mit.",
    "ana.algo6Title": "Watches & KI-Alarme",
    "ana.algo6Desc": "Prüft nach jedem Prompt-2-Lauf persönliche Watches (Story, Projekt/Entität oder Freitext-Bedingung) in zwei Phasen: schneller ID-/Entitäten-/Kosinus-Vorfilter, danach LLM-Prüfung nur bei Treffern. Erstellt pro Story einmalige Alarme oben im Feed, unter Einstellungen → Alarme und optional per ntfy.",
    "ana.algo7Title": "Story-Bewertung (Alle vs. Für dich)",
    "ana.algo7Desc": "Berechnet einen Score von 0–100: 100 × Aktualität × soft_cap(Wert + Update-Boost). „Alle“ gewichtet Qualität, unabhängige Quellen, Dringlichkeit, Tragweite, Dynamik und Status. „Für dich“ ergänzt Tag-Gewichte (explizit + abklingende Votes/Chats), Geo-Relevanz, semantische Profil-Ähnlichkeit und Lesestatus.",
    "ana.algo8Title": "MMR-Vielfalts-Reranking → Fertige Liste",
    "ana.algo8Desc": "Sortiert die Top-Kandidaten per Maximal Marginal Relevance anhand gespeicherter StoryVector-Zentroide um, damit sehr ähnliche Themen nicht direkt hintereinander kleben.",
    "ana.tone.factual": "neutral",
    "ana.tone.opinionated": "Meinung",
    "ana.tone.emotional": "emotional",
    "ana.tone.alarmist": "alarmistisch",
    "ana.chartHint2d": "Scrollen zum Zoomen · Ziehen zum Verschieben · Hover für exakte Werte",
    "ana.chartHint3d": "Ziehen zum Drehen · Scrollen / Pinchen zum Zoomen",
    "ana.compassCons": "Konservativ",
    "ana.compassProg": "Progressiv",
    "ana.compassLeft": "Links",
    "ana.compassMarket": "Marktliberal",
    "ana.compassMoreCons": "Konservativer ({s} ggü. Median)",
    "ana.compassMoreProg": "Progressiver ({s} ggü. Median)",
    "ana.noPolSamples": "Noch keine politischen Samples.",
    "ana.noAnalyzedSamples": "Noch keine analysierten Samples.",
    "ana.no3dSamples": "Noch keine Samples mit Politik- & Z-Achsen-Daten.",
    "ana.noOutletsMatch": "Keine passenden Quellen.",
    "ana.noSamplesYet": "noch keine Samples",
    "ana.loadingOutlet": "Quellendetails werden geladen…",
    "ana.outletUnavailable": "Quellendetails nicht verfügbar.",
    "ana.noneNetLean": "Keine (keine klare Netto-Tendenz)",
    "ana.sampling": "Analysiere…",
    "ana.highQuality": "Höchste Qualität",
    "ana.fastest": "Schnellste",
    "ana.highClickbait": "Höchster Clickbait",
    "ana.mostOpinion": "Meiste Meinung",
    "ana.mostAlarmist": "Am alarmistischsten",
    "ana.groupTone": "{n} Quellen · {s} Samples · Gruppen-Tonfall:",
    "ana.framingDelta": "Framing-Differenz bei gleichen Storys",
    "ana.vsPeers": "(ggü. anderen bei {n} gemeinsamen Storys):",
    "ana.similarCoverage": "Ähnlichste Berichterstattung:",
    "ana.noBlindSpots": "Keine größeren blinden Flecken in diesem Zeitraum.",
    "ana.feedsHealth": "Feed-Zustand ({n})",
    "ana.analyzedArticles": "Analysierte Artikel ({n})",
    "ana.noMatchingSamples": "Keine passenden Samples in diesem Zeitraum.",
    "ana.toneStyle": "Tonfall (Schreibstil):",
    "ana.topTopics": "Top-Themen:",
    "ana.netFavored": "Netto wohlwollend",
    "ana.netCriticized": "Netto kritisch",
    "ana.blindSpots": "Blinde Flecken — wichtige nicht abgedeckte Storys",
    "ana.allOutlets": "Alle Quellen",
    "ana.peers": "Gruppe",
    "ana.kpi.quality": "Qualität",
    "ana.kpi.fulltext": "Volltext",
    "ana.kpi.firstLag": "Erster / Verzug",
    "ana.kpi.exclusive": "Exklusiv",
    "ana.kpi.duplicates": "Duplikate",
    "ana.kpi.political": "Politisch",
    "ana.kpi.spread": "Streuung (σ)",
    "ana.kpi.multiOutlet": "Mehrfach-Quellen",
    "ana.kpi.corroborated": "mehrfach bestätigt",
    "ana.kpi.avgQuality": "Ø Qualität",
    "ana.kpi.corpusMean": "Korpus-Schnitt",
    "ana.kpi.dedupSkip": "Dedup / Skip",
    "ana.kpi.savedBeforeLlm": "vor LLM gespart",
    "ana.kpi.liveNow": "Gerade aktiv",
    "ana.kpi.uniqueVisitors": "Eindeutige Besucher",
    "ana.kpi.signedInShare": "Angemeldet-Anteil",
    "ana.kpi.pageViews": "Seitenaufrufe",
    "ana.kpi.interactions": "Interaktionen",
    "ana.kpi.totalEvents": "Ereignisse gesamt",
    "ana.kpi.signedInSessions": "angemeldete Sitzungen",
    "ana.noUsage": "Noch keine Nutzung aufgezeichnet.",
    "ana.noDataWindow": "Keine Daten in diesem Zeitraum.",
    "ana.notEnoughMulti": "Noch nicht genug Mehrfach-Quellen-Storys in diesem Zeitraum.",
    "ana.higherQuality": "Höhere Qualität ↑",
    "ana.medianLagAxis": "Median-Verzögerung, Log-Skala (schneller ← → langsamer)",
    "ana.noStoriesWindow": "Keine Storys in diesem Zeitraum.",
    "ana.noTagsYet": "Noch keine Tags.",
    "ana.noOverlapsYet": "Noch keine Quellen-Überschneidungen.",
    "ana.noArticlesMatch": "Keine Artikel für den aktuellen Filter.",
    "ana.noDriftAlerts": "Keine Feed- oder Clustering-Drift-Warnungen in diesem Zeitraum.",
    "ana.noVisitors": "Keine Besucher in diesem Zeitraum.",
    "ana.noVisEvents": "Noch keine Besucher-Ereignisse.",
    "ana.noPageViews": "Noch keine Seitenaufrufe.",
    "ana.noStoryInter": "Noch keine Story-Interaktionen.",
    "ana.anonymous": "Anonym",
    "ana.pruneConfirm": "Besucher-Ereignisse älter als 30 Tage löschen? Dies kann nicht rückgängig gemacht werden.",
    "ana.role.harness": "Artikelqualität",
    "ana.role.verify": "Event-Prüfung",
    "ana.role.story": "Story-Erstellung",
    "ana.role.chat": "Chat-Antworten",
    "ana.role.brief": "Briefings",
    "ana.role.podcast": "Podcasts",
    "ana.role.analysis": "Medienanalyse",
    "ana.role.translation": "Story-Übersetzungen",
    "ana.role.embedding": "Embeddings",
    "ana.art.firstSeen": "Zuerst gesehen",
    "ana.art.title": "Titel",
    "ana.art.source": "Quelle",
    "ana.art.class": "Klasse",
    "ana.art.wait": "Wartezeit",
    "ana.art.embed": "Embed",
    "ana.art.cluster": "Cluster",
    "ana.art.harness": "Bewertung",
    "ana.art.story": "Story",
    "ana.art.work": "Arbeit",
    "ana.art.latency": "Latenz",
    "ana.art.merge": "Merge",
    "pod.langAutoBrowser": "Auto (Profil / Browser)",
    "pod.generating": "Wird generiert…",
    "pod.generatingStatus": "{w} in Arbeit · {r} fertig",
    "pod.ttsNotConfigured": "TTS nicht konfiguriert",
    "pod.ttsHint": "Für die Audio-Erzeugung wird ein TTS-Server benötigt (NEWS_TTS_URL setzen, z. B. scripts/phonon_server.py). Mit „Nur Skript“ kannst du trotzdem Skripte erstellen.",
    "pod.noTranscript": "(kein Transkript)",
    "pod.publicBadge": "Öffentlich",
    "pod.twoHosts": "2 Hosts",
    "pod.storiesCount": "{n} Storys",
    "pod.scriptOnlyBadge": "nur Skript",
    "pod.stop": "Stoppen",
    "pod.stopping": "Wird gestoppt…",
    "pod.delete": "Löschen",
    "pod.working": "Wird erstellt…",
    "pod.loading": "Wird geladen…",
    "pod.emptyPublic": "Noch keine öffentlichen Podcast-Episoden veröffentlicht.",
    "pod.emptyPrivate": "Noch keine Podcast-Episoden — wähle oben eine Länge und klicke auf Generieren.",
    "pod.delTitle": "Episode löschen",
    "pod.delBody": "Diese Podcast-Episode wirklich löschen?",
    "pod.delToast": "Episode gelöscht.",
    "pod.stopToast": "Podcast-Erstellung wird gestoppt…",
    "pod.rotateTitle": "Privaten RSS-Link erneuern",
    "pod.rotateBody": "Neuen privaten RSS-Link erzeugen? Bestehende Podcast-App-Abos mit dem alten Link erhalten danach keine Updates mehr.",
    "pod.rotateBtn": "Erneuern",
    "pod.rotateToast": "RSS-Link erneuert und kopiert.",
    "pod.startedToast": "Podcast-Erstellung ({m} Min.) gestartet…",
    "set.headsupLast": "Zuletzt erzeugt — {parts}.",
    "set.every": "Alle",
    "set.runNow": "jetzt starten",
    "set.sendNow": "jetzt senden",
    "set.starting": "wird gestartet…",
    "set.sending": "wird gesendet…",
    "set.noSchedules": "Keine geplanten Berichte.",
    "set.unitMin": "Minuten",
    "set.unitHr": "Stunden",
    "set.unitDay": "Tage",
    "set.viewBoth": "Für dich & Alle",
    "set.repBrief": "Nachrichten-Briefing",
    "set.repPipeline": "Pipeline-Bericht",
    "set.repPodcast": "Täglicher Podcast",
    "set.noShares": "Du hast noch nichts geteilt.",
    "set.revoke": "widerrufen",
    "set.unavailable": "(nicht verfügbar)",
    "set.aliasCounts": "({p} offen · {a} freigegeben)",
    "set.approveHighN": "≥ 0.88 freigeben ({n})",
    "set.modOnlyN": "Nur geänderte ({n})",
    "set.ttsGenShownN": "Angezeigte erzeugen ({n})",
    "set.ttsNoMatch": "Keine Stimmen entsprechen dem aktuellen Filter.",
    "set.ttsGenProgress": "Erzeuge {d}/{t}: {name}…",
    "set.ttsGenStopped": "Gestoppt nach {d}/{t}.",
    "set.ttsGenDone": "{d}/{t} Stimmen erzeugt.",
    "set.jobStarting": "Wird gestartet…",
    "set.storiesRead30d": "· {n} Storys gelesen (30T)",
    "set.mmdbHint": "Lokale IPinfo-MMDB: {sz} ({backend}, Token {tok}).",
    "set.mmdbNotFound": "nicht gefunden",
    "set.mmdbConfigured": "konfiguriert",
    "set.mmdbMissing": "fehlt in .env",
    "feed.newUpdateOne": "↑ 1 neues Update",
    "feed.newUpdateMany": "↑ {n} neue Updates",
    "feed.loadingUpdates": "Updates werden geladen…",
    "feed.headsUnavailable": "(Überblick nicht verfügbar)",
    "feeds.status": "{n} Feeds · {e} aktiv",
    "feeds.failing": "{n} fehlerhaft",
    "feeds.loadErr": "Feeds konnten nicht geladen werden ({s})",
    "feeds.loadNetErr": "Feeds konnten nicht geladen werden — Verbindung prüfen.",
    "feeds.all": "Alle",
    "feeds.defaultTrust": "Standard-Trust",
    "feeds.turnAllOff": "Alle deaktivieren",
    "feeds.turnAllOn": "Alle aktivieren",
    "chats.statusCount": "{n} Chats",
    "chats.statusUnread": "{n} ungelesen",
    "chats.statusWorking": "{n} aktiv",
    "chats.noMatches": "Keine passenden Chats.",
    "chats.empty": "Noch keine Chats — stell bei einer Story eine Frage mit 💬 Fragen.",
    "chats.delConfirm": "Diesen Gesprächsverlauf wirklich löschen?",
    "chats.delToast": "Chat gelöscht.",
    "chat.retry": "↻ Erneut",
    "chat.more": "+{n} weitere",
    "imap.metaDwell": "· {min} Min. Lesezeit (Median {med} s bei {n} Storys, 30T)",
    "imap.mixDwell": "Lesezeit nach Kategorie (3–180 s Verweildauer):",
    "imap.legExp": "Explizit",
    "imap.legDwell": "Lesezeit-Fokus / Gelernt",
    "imap.legMatch": "Profil-Match",
    "imap.legNeg": "Stumm / Negativ",
    "imap.suggested": "Passend zu deinem Profil (Klick zum Hinzufügen):",
    "imap.aboutReason": "passt zu „Über mich“",
    "imap.similarTo": "ähnlich zu {a}",
    "imap.unusedLabel": "Ungenutzte Tags (0 Storys in 30T):",
    "imap.overlapsLabel": "Ähnliche explizite Tags (≥ 85 %):",
    "imap.conflict": "Konflikt",
    "imap.empty": "Füge ein paar Tags hinzu, fülle „Über mich“ aus oder lies einige Storys für deine Interessen-Karte.",
  },
};

const DEFAULT_SHORTCUTS = Object.freeze({
  next: "j",
  prev: "k",
  open: "Enter",
  open_alt: "Space", // jump to next story & expand it
  read: "m",
  sources: "s",
  chat: "c",
  watch: "w",
  search: "/",
});
const _SHORTCUTS_KEY = "nc_shortcuts";

function getShortcuts() {
  try {
    const raw = JSON.parse(localStorage.getItem(_SHORTCUTS_KEY) || "null");
    if (raw && typeof raw === "object") {
      const out = { ...DEFAULT_SHORTCUTS };
      for (const k of Object.keys(DEFAULT_SHORTCUTS)) {
        if (typeof raw[k] === "string" && raw[k].trim()) out[k] = raw[k].trim();
      }
      return out;
    }
  } catch { /* ignore */ }
  return { ...DEFAULT_SHORTCUTS };
}

function saveLocalShortcuts(map) {
  try {
    if (map && typeof map === "object") localStorage.setItem(_SHORTCUTS_KEY, JSON.stringify(map));
    else localStorage.removeItem(_SHORTCUTS_KEY);
  } catch { /* ignore */ }
}

const _LANG_KEY = "nc_lang_mode";

const I18n = (() => {
  let _configured = false;
  let _profileLang = "";
  let _signedIn = false;
  let _showToggle = false;
  let _userTarget = "";

  function enabled() {
    return document.documentElement.dataset.translationEnabled !== "0";
  }

  function targets() {
    const raw = (document.documentElement.dataset.translationTargets || "de,en").trim();
    return raw ? raw.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean) : [];
  }

  function browserLang() {
    const nav = (navigator.language || "en").slice(0, 2).toLowerCase();
    return nav === "de" ? "de" : "en";
  }

  function getMode() {
    if (!enabled()) return "mix";
    try {
      const saved = localStorage.getItem(_LANG_KEY);
      if (saved && (saved === "mix" || targets().includes(saved))) return saved;
    } catch { /* ignore */ }
    return "mix";
  }

  function uiLang() {
    const mode = getMode();
    if (mode !== "mix" && _I18N_DICT[mode]) return mode;
    if (_profileLang && _I18N_DICT[_profileLang]) return _profileLang;
    const bLang = browserLang();
    if (_I18N_DICT[bLang]) return bLang;
    const defLang = (document.documentElement.dataset.defaultLang || "").trim().toLowerCase();
    if (defLang && _I18N_DICT[defLang]) return defLang;
    return "en";
  }

  function t(key, fallback) {
    const lang = uiLang();
    return (_I18N_DICT[lang] && _I18N_DICT[lang][key]) || _I18N_DICT.en[key] || fallback || key;
  }

  function applyDom() {
    const lang = uiLang();
    document.documentElement.lang = lang;
    document.querySelectorAll("[data-i18n]").forEach((el) => {
      el.textContent = t(el.dataset.i18n, el.textContent);
    });
    document.querySelectorAll("[data-i18n-placeholder]").forEach((el) => {
      el.placeholder = t(el.dataset.i18nPlaceholder, el.placeholder);
    });
    renderTopbarControl();
  }

  function setMode(mode, { broadcast = true } = {}) {
    const valid = mode === "mix" || targets().includes(mode) ? mode : "mix";
    try { localStorage.setItem(_LANG_KEY, valid); } catch { /* ignore */ }
    applyDom();
    window.dispatchEvent(new CustomEvent("nc:langchange", { detail: { mode: valid, uiLang: uiLang() } }));
    if (broadcast && typeof broadcastSync === "function") broadcastSync("lang", { mode: valid });
  }

  function configure({ signedIn = false, showToggle = false, targetLang = "", profileLang = "", forceMode = false } = {}) {
    const wasConfigured = _configured;
    const prevMode = getMode();
    const prevUi = uiLang();
    _configured = true;
    _signedIn = !!signedIn;
    _showToggle = !!showToggle;
    _userTarget = (targetLang || "").trim().toLowerCase();
    _profileLang = (profileLang || "").trim().toLowerCase();
    let hasSaved = false;
    try {
      const s = localStorage.getItem(_LANG_KEY);
      hasSaved = !!(s && (s === "mix" || targets().includes(s)));
    } catch { /* ignore */ }
    if (_signedIn && _userTarget && (_userTarget === "mix" || targets().includes(_userTarget))) {
      if (forceMode || !_showToggle || !hasSaved) {
        try { localStorage.setItem(_LANG_KEY, _userTarget); } catch { /* ignore */ }
      }
    }
    applyDom();
    const nextMode = getMode();
    const nextUi = uiLang();
    if (wasConfigured && (nextMode !== prevMode || nextUi !== prevUi)) {
      window.dispatchEvent(new CustomEvent("nc:langchange", { detail: { mode: nextMode, uiLang: nextUi } }));
    }
  }

  function mixLabel(tgs = targets()) {
    if (tgs.length === 2) return tgs.map((l) => l.toUpperCase()).join("/");
    return t("lang.original", "Original");
  }

  function renderTopbarControl() {
    const slot = document.getElementById("lang-toggle-slot");
    if (!slot) return;
    slot.innerHTML = "";
    const tgs = targets();
    if (!_configured || !enabled() || !tgs.length) { slot.hidden = true; return; }
    if (_signedIn && !_showToggle) { slot.hidden = true; return; }
    slot.hidden = false;

    const mode = getMode();
    const origLbl = mixLabel(tgs);
    if (_signedIn) {
      if (_userTarget && _userTarget !== "mix" && tgs.includes(_userTarget)) {
        const active = mode === _userTarget;
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = `btn lang-toggle-btn${active ? " active" : ""}`;
        btn.title = t("lang.title");
        btn.setAttribute("aria-pressed", String(active));
        btn.textContent = active ? _userTarget.toUpperCase() : origLbl;
        btn.onclick = () => setMode(active ? "mix" : _userTarget);
        slot.appendChild(btn);
        return;
      }
      const modes = ["mix", ...tgs];
      const idx = Math.max(0, modes.indexOf(mode));
      const next = modes[(idx + 1) % modes.length];
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `btn lang-toggle-btn${mode !== "mix" ? " active" : ""}`;
      btn.title = `${t("lang.title")} (${[origLbl, ...tgs.map((m) => m.toUpperCase())].join(" · ")})`;
      btn.textContent = mode === "mix" ? origLbl : mode.toUpperCase();
      btn.onclick = () => setMode(next);
      slot.appendChild(btn);
      return;
    }

    // Signed-out ("For Everyone"): dropdown if >2 target languages, else compact cycle button.
    if (tgs.length > 2) {
      const sel = document.createElement("select");
      sel.className = "lang-select";
      sel.setAttribute("aria-label", t("lang.title"));
      sel.innerHTML = `<option value="mix"${mode === "mix" ? " selected" : ""}>${esc(origLbl)}</option>`
        + tgs.map((l) => `<option value="${esc(l)}"${mode === l ? " selected" : ""}>${esc(l.toUpperCase())}</option>`).join("");
      sel.onchange = () => setMode(sel.value);
      slot.appendChild(sel);
    } else {
      const modes = ["mix", ...tgs];
      const idx = Math.max(0, modes.indexOf(mode));
      const next = modes[(idx + 1) % modes.length];
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `btn lang-toggle-btn${mode !== "mix" ? " active" : ""}`;
      btn.title = `${t("lang.title")} (${[origLbl, ...tgs.map((m) => m.toUpperCase())].join(" · ")})`;
      btn.textContent = mode === "mix" ? origLbl : mode.toUpperCase();
      btn.onclick = () => setMode(next);
      slot.appendChild(btn);
    }
  }

  return { enabled, targets, mixLabel, getMode, setMode, uiLang, t, applyDom, configure, renderTopbarControl };
})();

// Cross-tab live sync for profile preferences, language mode, and admin system UI settings.
const _SYNC_CHANNEL = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel("nc_sync") : null;
const _SYNC_STORAGE_KEY = "nc_sync_event";

function _handleSyncMessage(msg) {
  if (!msg || typeof msg !== "object") return;
  if (msg.kind === "prefs" && msg.payload && typeof Auth !== "undefined" && typeof Auth.applyPrefs === "function") {
    Auth.applyPrefs(msg.payload.preferences || {}, { broadcast: false, forceMode: !!msg.payload.forceMode });
  } else if (msg.kind === "lang" && msg.payload && typeof I18n !== "undefined") {
    I18n.setMode(msg.payload.mode || "mix", { broadcast: false });
  } else if (msg.kind === "system" && msg.payload) {
    const p = msg.payload;
    if (p.uiMaxWidth !== undefined && typeof applyMaxWidth === "function") applyMaxWidth(p.uiMaxWidth);
    if (p.translationEnabled !== undefined) {
      document.documentElement.dataset.translationEnabled = p.translationEnabled ? "1" : "0";
    }
    if (p.translationTargets !== undefined) {
      document.documentElement.dataset.translationTargets = Array.isArray(p.translationTargets)
        ? p.translationTargets.join(",") : String(p.translationTargets || "");
    }
    if (p.defaultLang !== undefined) {
      document.documentElement.dataset.defaultLang = String(p.defaultLang || "").trim().toLowerCase();
    }
    if (p.defaultTheme !== undefined) {
      document.documentElement.dataset.defaultTheme = String(p.defaultTheme || "");
    }
    if (p.defaultTint !== undefined) {
      document.documentElement.dataset.defaultTint = String(p.defaultTint || "");
    }
    if (typeof I18n !== "undefined") I18n.applyDom();
  }
}

function broadcastSync(kind, payload) {
  const msg = { kind, payload, ts: Date.now() };
  if (_SYNC_CHANNEL) {
    try { _SYNC_CHANNEL.postMessage(msg); } catch { /* ignore */ }
  }
  try { localStorage.setItem(_SYNC_STORAGE_KEY, JSON.stringify(msg)); } catch { /* ignore */ }
}

if (_SYNC_CHANNEL) {
  _SYNC_CHANNEL.onmessage = (e) => _handleSyncMessage(e.data);
}
window.addEventListener("storage", (e) => {
  if (e.key === _SYNC_STORAGE_KEY && e.newValue) {
    try { _handleSyncMessage(JSON.parse(e.newValue)); } catch { /* ignore */ }
  } else if (e.key === _LANG_KEY && typeof I18n !== "undefined") {
    I18n.applyDom();
    window.dispatchEvent(new CustomEvent("nc:langchange", { detail: { mode: I18n.getMode(), uiLang: I18n.uiLang() } }));
  }
});

// Single-slot 6s hover-pausable Undo Toast (rapid changes replace current toast).
let _undoToastTimer = 0;
let _undoToastRemaining = 0;
let _undoToastStarted = 0;

function hideUndoToast() {
  clearTimeout(_undoToastTimer);
  _undoToastTimer = 0;
  document.getElementById("undo-toast")?.remove();
}

function showUndoToast(message, undoFn, durationMs = 6000) {
  hideUndoToast();
  const el = document.createElement("div");
  el.id = "undo-toast";
  el.className = "undo-toast";
  el.setAttribute("role", "status");
  el.innerHTML = `<span class="undo-toast-msg">${esc(message)}</span>`
    + (typeof undoFn === "function" ? `<button type="button" class="btn undo-toast-btn">${esc(I18n.t("undo", "Undo"))}</button>` : "")
    + `<button type="button" class="undo-toast-x" aria-label="Close">\u00d7</button>`;
  document.body.appendChild(el);

  _undoToastRemaining = durationMs;
  const startTimer = () => {
    _undoToastStarted = Date.now();
    _undoToastTimer = setTimeout(hideUndoToast, _undoToastRemaining);
  };
  el.addEventListener("mouseenter", () => {
    clearTimeout(_undoToastTimer);
    _undoToastRemaining = Math.max(400, _undoToastRemaining - (Date.now() - _undoToastStarted));
  });
  el.addEventListener("mouseleave", startTimer);
  el.querySelector(".undo-toast-x").onclick = hideUndoToast;
  const undoBtn = el.querySelector(".undo-toast-btn");
  if (undoBtn) {
    undoBtn.onclick = async () => {
      hideUndoToast();
      try { await undoFn(); } catch { /* handled by caller */ }
    };
  }
  startTimer();
}

// Accessible modal confirmation popup for complex deletes.
function confirmModal(title, message, confirmLabel = "Delete") {
  return new Promise((resolve) => {
    document.getElementById("confirm-modal")?.remove();
    const overlay = document.createElement("div");
    overlay.id = "confirm-modal";
    overlay.className = "modal-overlay";
    overlay.innerHTML = `
      <div class="login-panel confirm-panel" role="dialog" aria-modal="true" aria-labelledby="confirm-title">
        <h2 id="confirm-title">${esc(title)}</h2>
        <p class="confirm-msg">${esc(message)}</p>
        <div class="confirm-actions">
          <button type="button" class="btn" id="confirm-cancel">${esc(I18n.t("cancel", "Cancel"))}</button>
          <button type="button" class="btn danger" id="confirm-ok">${esc(confirmLabel)}</button>
        </div>
      </div>`;
    document.body.appendChild(overlay);
    const done = (val) => { overlay.remove(); resolve(val); };
    overlay.querySelector("#confirm-cancel").onclick = () => done(false);
    overlay.querySelector("#confirm-ok").onclick = () => done(true);
    overlay.addEventListener("click", (e) => { if (e.target === overlay) done(false); });
    overlay.addEventListener("keydown", (e) => { if (e.key === "Escape") done(false); });
    overlay.querySelector("#confirm-ok").focus();
  });
}

// Shared watch alert presets (used by Stories Follow popover and Settings -> Watches).
const WATCH_PRESETS = [
  ["major", "Major developments only", "", 3, false],
  ["release", "New release / version", "A new official release, GA launch, or version is announced", 2, false],
  ["breaking", "Breaking change / deprecation", "A breaking change, deprecation, or required migration is reported", 2, false],
  ["security", "Security alert / CVE / patch", "A critical vulnerability, CVE, exploit, or urgent security patch is reported", 2, true],
  ["resolution", "Resolution / final outcome", "A final decision, verdict, vote, or resolution is reached", 2, false],
  ["custom", "Custom condition…", "", 2, false],
];

function setUnreadAlertsBadge(count) {
  const el = document.getElementById("alerts-topbar-badge");
  if (!el) return;
  const n = Number(count) || 0;
  el.hidden = n <= 0;
  if (n > 0) el.textContent = `\u{1F514} ${n}`;
}

function safePathOrUrl(u) {
  const s = (u ?? "").toString().trim();
  if (s.startsWith("/") && !s.startsWith("//")) return s;
  return safeUrl(s);
}

function esc(s) {
  return (s ?? "").toString().replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

// Only http(s) links are rendered as hrefs (feed/LLM content could carry javascript: URLs).
function safeUrl(url) {
  return /^https?:\/\//i.test(url || "") ? url : "#";
}

function hostname(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

// Copies an absolute link for `path`; the clipboard API needs HTTPS, so fall back to a copyable input.
async function copyLink(path) {
  const url = new URL(path, location.origin).href;
  try {
    await navigator.clipboard.writeText(url);
    if (typeof Auth !== "undefined") Auth.toast("Link copied.");
  } catch {
    const ta = document.createElement("textarea");
    ta.value = url;
    ta.className = "sr-copy-ta";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand?.("copy");
    ta.remove();
    if (ok) {
      if (typeof Auth !== "undefined") Auth.toast("Link copied.");
      return;
    }
    showCopyDialog(url);
  }
}

function showCopyDialog(url) {
  document.getElementById("copy-modal")?.remove();
  const overlay = document.createElement("div");
  overlay.id = "copy-modal";
  overlay.className = "modal-overlay";
  overlay.innerHTML = `
    <div class="login-panel">
      <h2>Copy link</h2>
      <div class="pw-row copy-modal-row">
        <input type="text" readonly value="${esc(url)}" aria-label="Link URL" />
        <button type="button" class="btn" id="copy-close">Close</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);
  const input = overlay.querySelector("input");
  input.focus();
  input.select();
  const close = () => overlay.remove();
  overlay.addEventListener("click", (e) => { if (e.target === overlay) close(); });
  overlay.addEventListener("keydown", (e) => { if (e.key === "Escape") close(); });
  overlay.querySelector("#copy-close").onclick = close;
}

// Server timestamps are naive UTC "YYYY-MM-DD HH:MM:SS".
function parseUtc(s) {
  if (!s) return NaN;
  // Older rows kept the feed's ISO offset ("…T06:15:00+02:00").
  if (/[zZ]|[+-]\d\d:?\d\d$/.test(s.slice(10))) return Date.parse(s);
  return Date.parse(s.replace(" ", "T") + "Z");
}

function fmtUtc(s) {
  const t = parseUtc(s);
  return isNaN(t) ? (s || "–") : new Date(t).toLocaleString();
}

// Compact "12.10. 10:59"-style timestamp for dense tables.
function fmtShort(s) {
  const t = parseUtc(s);
  if (isNaN(t)) return s || "–";
  return new Date(t).toLocaleString(undefined, { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}

function timeAgo(s) {
  const t = parseUtc(s);
  if (isNaN(t)) return s || "–";
  const m = Math.floor(Math.max(0, (Date.now() - t) / 60000));
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

// Seconds → "8.2s" / "3m 05s" / "2h 10m"; null → "–".
function fmtDuration(v) {
  if (v == null || isNaN(Number(v))) return "–";
  const s = Number(v);
  if (s < 60) return `${s.toFixed(1)}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${String(Math.round(s % 60)).padStart(2, "0")}s`;
  return `${Math.floor(s / 3600)}h ${String(Math.round((s % 3600) / 60)).padStart(2, "0")}m`;
}

// Reusable top navigation bar (<news-topbar active="/stats" status-id="stats-status">).
// Replaces itself with <header class="topbar"> synchronously when common.js loads so
// sticky positioning, auth.js (#auth-btn), chat.js (#chats-link) and page scripts all
// see the standard header structure without duplicating markup across HTML pages.
const _TOPBAR_NAV = [
  { href: "/", label: "Stories", i18n: "nav.stories" },
  { href: "/chats", label: "Chats", i18n: "nav.chats", id: "chats-link", cls: "signed-only" },
  { href: "/podcasts", label: "Podcasts", i18n: "nav.podcasts" },
  { href: "/analytics", label: "Analytics", i18n: "nav.analytics" },
  { href: "/feeds", label: "Feeds", i18n: "nav.feeds", id: "feeds-link", cls: "admin-link" },
];

class NewsTopbar extends HTMLElement {
  connectedCallback() {
    const active = this.getAttribute("active") || "";
    const statusId = this.getAttribute("status-id") || "";
    const minimal = this.hasAttribute("minimal");
    const extra = [...this.childNodes];

    const header = document.createElement("header");
    header.className = "topbar";
    const items = minimal ? _TOPBAR_NAV.slice(0, 1) : _TOPBAR_NAV;
    const links = items.map((item) => {
      const classes = [item.cls, item.href === active ? "active" : ""].filter(Boolean).join(" ");
      const idAttr = item.id ? ` id="${item.id}"` : "";
      const clsAttr = classes ? ` class="${classes}"` : "";
      const i18nAttr = item.i18n ? ` data-i18n="${item.i18n}"` : "";
      return `<a href="${item.href}"${idAttr}${clsAttr}${i18nAttr}>${I18n.t(item.i18n, item.label)}</a>`;
    }).join("");
    header.innerHTML =
      `<a href="/" class="brand"><img class="logo" src="/static/logo.svg" alt="" width="28" height="28" /><h1>News</h1></a>`
      + `<nav class="nav">${links}</nav>`;

    const controls = document.createElement("div");
    controls.className = "controls";
    if (!minimal && statusId) {
      const span = document.createElement("span");
      span.id = statusId;
      span.className = "status";
      span.textContent = "loading…";
      controls.appendChild(span);
    }
    if (!minimal) {
      const alertLink = document.createElement("a");
      alertLink.id = "alerts-topbar-badge";
      alertLink.href = "/settings#alerts";
      alertLink.className = "btn lang-toggle-btn active";
      alertLink.title = "Unread watch alerts";
      alertLink.hidden = true;
      controls.appendChild(alertLink);
    }
    const langSlot = document.createElement("span");
    langSlot.id = "lang-toggle-slot";
    langSlot.className = "lang-toggle-slot";
    langSlot.hidden = true;
    controls.appendChild(langSlot);
    if (!minimal) {
      for (const node of extra) controls.appendChild(node);
    }
    header.appendChild(controls);
    this.replaceWith(header);
    I18n.applyDom();
    const brand = header.querySelector(".brand");
    if (brand) _wireNewsMatrixEasterEgg(brand);
  }
}
customElements.define("news-topbar", NewsTopbar);

// Easter egg: long-press the top-left News logo (~800ms) to launch a Live-News Matrix rain
// made from real current tags, outlets, and headlines in the active theme's accent color.
// Any click/tap anywhere or Esc dismisses it immediately.
let _matrixCleanup = null;

function _wireNewsMatrixEasterEgg(brand) {
  let holdTimer = 0;
  let suppressClick = false;

  const cancelHold = () => {
    if (holdTimer) {
      clearTimeout(holdTimer);
      holdTimer = 0;
    }
    brand.classList.remove("brand-charging");
  };

  brand.addEventListener("pointerdown", (e) => {
    if (e.button && e.button !== 0) return;
    cancelHold();
    suppressClick = false;
    brand.classList.add("brand-charging");
    holdTimer = setTimeout(() => {
      holdTimer = 0;
      suppressClick = true;
      brand.classList.remove("brand-charging");
      _startNewsMatrix();
    }, 800);
  });

  brand.addEventListener("pointerup", cancelHold);
  brand.addEventListener("pointerleave", cancelHold);
  brand.addEventListener("pointercancel", cancelHold);
  brand.addEventListener("contextmenu", (e) => {
    if (holdTimer || suppressClick) e.preventDefault();
  });
  brand.addEventListener("click", (e) => {
    if (suppressClick) {
      e.preventDefault();
      e.stopPropagation();
      suppressClick = false;
    }
  });
}

function _collectMatrixTokens() {
  const tokens = [];
  const add = (s) => {
    const clean = String(s || "").replace(/\s+/g, " ").trim();
    if (clean.length >= 2) tokens.push(clean);
  };
  document.querySelectorAll(".tag, .wire-tag").forEach((el) => add(el.textContent));
  document.querySelectorAll(".art-outlet, .pod-title, .cr-title").forEach((el) => add(el.textContent));
  document.querySelectorAll(".headline").forEach((el) => {
    const words = String(el.textContent || "").trim().split(/\s+/).filter((w) => w.length >= 3);
    for (let i = 0; i < words.length; i += 2) add(words.slice(i, i + 2).join(" "));
  });
  if (tokens.length < 8) {
    tokens.push("#news", "#ai", "#tech", "#breaking", "LIVE", "RSS", "PODCAST", "SIGNAL", "WIRE", "CLUSTER");
  }
  return tokens;
}

function _startNewsMatrix() {
  if (_matrixCleanup) {
    _matrixCleanup();
    return;
  }
  const overlay = document.createElement("div");
  overlay.className = "news-matrix-overlay";
  overlay.setAttribute("role", "dialog");
  overlay.setAttribute("aria-label", "Live News Matrix");

  const canvas = document.createElement("canvas");
  canvas.className = "news-matrix-canvas";
  overlay.appendChild(canvas);

  const hint = document.createElement("div");
  hint.className = "news-matrix-hint";
  hint.textContent = "LIVE NEWS MATRIX · Click / Tap / Esc";
  overlay.appendChild(hint);

  document.body.appendChild(overlay);
  requestAnimationFrame(() => overlay.classList.add("is-open"));

  const ctx = canvas.getContext("2d");
  const cs = getComputedStyle(document.documentElement);
  const accent = cs.getPropertyValue("--accent").trim() || "#38bdf8";
  const accent2 = cs.getPropertyValue("--accent-2").trim() || accent;

  const pool = _collectMatrixTokens();
  // Silently enrich with live stories if available (useful on /settings, /podcasts, /feeds, etc.).
  fetch("/api/stories?limit=30", { credentials: "same-origin" })
    .then((r) => (r.ok ? r.json() : null))
    .then((data) => {
      const list = Array.isArray(data?.stories) ? data.stories : [];
      for (const s of list) {
        if (Array.isArray(s.tags)) for (const t of s.tags) if (t) pool.push(`#${t}`);
        if (s.headline) {
          const w = String(s.headline).split(/\s+/).filter((x) => x.length >= 4).slice(0, 4);
          if (w.length) pool.push(w.join(" "));
        }
        if (Array.isArray(s.articles)) {
          for (const a of s.articles.slice(0, 2)) if (a.feed) pool.push(a.feed);
        }
      }
    })
    .catch(() => {});

  const pickToken = () => `${pool[Math.floor(Math.random() * pool.length)]}   `;
  let w = 0;
  let h = 0;
  const colW = 20;
  const fontSize = 14;
  let cols = [];

  const resize = () => {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    w = window.innerWidth;
    h = window.innerHeight;
    canvas.width = Math.floor(w * dpr);
    canvas.height = Math.floor(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const count = Math.max(8, Math.ceil(w / colW));
    const next = [];
    for (let i = 0; i < count; i++) {
      next.push(cols[i] || {
        y: -Math.random() * h,
        speed: 1.4 + Math.random() * 2.8,
        text: pickToken(),
        idx: 0,
        alt: Math.random() < 0.25,
      });
    }
    cols = next;
  };
  resize();
  window.addEventListener("resize", resize);

  let raf = 0;
  let lastTs = performance.now();
  const draw = (now) => {
    const dt = Math.min(50, now - lastTs);
    lastTs = now;
    // Translucent dark veil leaves glowing trails while letting the page faintly show through.
    ctx.fillStyle = "rgba(8, 12, 18, 0.14)";
    ctx.fillRect(0, 0, w, h);
    ctx.font = `600 ${fontSize}px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;
    ctx.textAlign = "center";

    for (let i = 0; i < cols.length; i++) {
      const c = cols[i];
      const prevRow = Math.floor(c.y / (fontSize + 3));
      c.y += c.speed * (dt / 16.6);
      const curRow = Math.floor(c.y / (fontSize + 3));
      if (curRow !== prevRow && c.y > 0) {
        const ch = c.text[c.idx % c.text.length];
        c.idx++;
        if (c.idx >= c.text.length) {
          c.text = pickToken();
          c.idx = 0;
          c.alt = Math.random() < 0.25;
        }
        const x = i * colW + colW * 0.5;
        const y = curRow * (fontSize + 3);
        // Bright leading glyph + subtle glow
        ctx.save();
        ctx.shadowColor = c.alt ? accent2 : accent;
        ctx.shadowBlur = 10;
        ctx.fillStyle = "#ffffff";
        ctx.fillText(ch, x, y);
        ctx.restore();
        // Colorize the glyph just above the head
        if (curRow > 1) {
          const prevCh = c.text[(c.idx - 2 + c.text.length) % c.text.length];
          ctx.fillStyle = c.alt ? accent2 : accent;
          ctx.fillText(prevCh, x, (curRow - 1) * (fontSize + 3));
        }
      }
      if (c.y > h + 80) {
        c.y = -Math.random() * 240;
        c.speed = 1.4 + Math.random() * 2.8;
        c.text = pickToken();
        c.idx = 0;
      }
    }
    raf = requestAnimationFrame(draw);
  };
  raf = requestAnimationFrame(draw);

  const startedAt = performance.now();
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    cancelAnimationFrame(raf);
    window.removeEventListener("resize", resize);
    document.removeEventListener("keydown", onKey);
    _matrixCleanup = null;
    overlay.classList.remove("is-open");
    setTimeout(() => overlay.remove(), 220);
  };
  const onKey = (e) => {
    if (e.key === "Escape") close();
  };
  overlay.addEventListener("pointerdown", (e) => {
    if (performance.now() - startedAt < 250) return;
    e.preventDefault();
    e.stopPropagation();
    close();
  });
  document.addEventListener("keydown", onKey);
  _matrixCleanup = close;
}

// Lightweight first-party interaction beacon (admin aggregate stats only; never used for ranking).
(function initVisitorTracker() {
  const SID_KEY = "nc_sid";
  let sid = "";
  try {
    sid = sessionStorage.getItem(SID_KEY) || "";
    if (!sid) {
      sid = (crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2) + Date.now().toString(36)).slice(0, 32);
      sessionStorage.setItem(SID_KEY, sid);
    }
  } catch { sid = ""; }

  const queue = [];
  let timer = 0;

  function flush() {
    clearTimeout(timer);
    timer = 0;
    if (!queue.length) return;
    const payload = JSON.stringify({ sid, events: queue.splice(0, 20) });
    try {
      if (navigator.sendBeacon) {
        const blob = new Blob([payload], { type: "application/json" });
        if (navigator.sendBeacon("/api/visitor-events", blob)) return;
      }
      fetch("/api/visitor-events", { method: "POST", headers: { "Content-Type": "application/json" }, body: payload, keepalive: true }).catch(() => {});
    } catch { /* ignore */ }
  }

  window.trackEvent = function trackEvent(type, target = "", meta = {}) {
    if (!type) return;
    queue.push({ type: String(type), page: location.pathname || "/", target: String(target || ""), meta: meta || {} });
    if (queue.length >= 8) flush();
    else if (!timer) timer = setTimeout(flush, 1500);
  };

  window.addEventListener("pagehide", flush);
  document.addEventListener("visibilitychange", () => { if (document.hidden) flush(); });
  // Record initial page view once DOM is ready.
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => window.trackEvent("page_view"), { once: true });
  } else {
    window.trackEvent("page_view");
  }
})();
