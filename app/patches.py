"""Self-tracking one-time database patches (run automatically on startup via ``db.init_db``).

Each patch is identified by a unique string ID stored in ``DbPatch`` so it executes at most
once per database without leaving one-off scripts in ``scripts/``.
"""
from __future__ import annotations

import logging
import sqlite3
from collections.abc import Callable

log = logging.getLogger("news.patches")

# Curated review of the 295 pending TagAlias pairs from 2026-11-23.
# Only touches rows still in status='pending' (never overrides manual decisions).
_TAG_REVIEW_2026_11_23_REJECT: tuple[tuple[str, str], ...] = (
    ("air quality", "air pollution"),
    ("app issue", "app crash"),
    ("b1", "b1 level"),  # B1 highway vs B1 German language level
    ("bav", "bavaria"),  # bAV = betriebliche Altersvorsorge
    ("beverages", "food beverage"),
    ("budget cuts", "cost cutting"),
    ("c c", "c"),  # C/C++ vs C
    ("catholic church", "kirche"),
    ("consumer frustration", "consumer complaints"),
    ("detention", "detainees"),
    ("domestic violence", "intimate partner violence"),
    ("elderly", "aging"),
    ("essen", "dining"),  # ambiguous: city Essen vs eating
    ("essen", "food"),  # ambiguous: city Essen vs food
    ("file manager", "file management"),
    ("food security", "food insecurity"),  # opposites
    ("forum discussion", "forum advice"),
    ("german parliament", "parlament"),
    ("gifts", "gift ideas"),
    ("government funding", "federal funding"),
    ("gpu optimization", "gpu acceleration"),
    ("growing", "grow"),
    ("hardware issue", "hardware failure"),
    ("legal dispute", "lawsuit"),
    ("natural gas", "gas"),
    ("nature conservation", "environmental protection"),
    ("pharmacy", "pharma"),
    ("police search", "police raid"),
    ("product update", "feature update"),
    ("public debate", "community debate"),
    ("public reaction", "community reaction"),
    ("publishing", "publishers"),
    ("remembrance", "memorial"),
    ("security breach", "security leak"),
    ("security leak", "data leak"),
    ("sexual assault", "rape"),
    ("sexual violence", "sexual assault"),
    ("shipwreck", "maritime accident"),
    ("social event", "community event"),
    ("television", "fernseher"),
    ("trading", "trade"),
    ("unrest", "riots"),
    ("user feedback", "community feedback"),
    ("vaporizer", "vaping"),
    ("voice control", "voice assistant"),
    ("washington", "washington d c"),  # state vs DC
    ("water scarcity", "water crisis"),
    ("website", "web"),
    ("weekly thread", "weekly roundup"),
    ("workplace accident", "industrial accident"),
)

_TAG_REVIEW_2026_11_23_APPROVE: tuple[tuple[str, str], ...] = (
    ("3d druck", "3d printing"),
    ("administration", "verwaltung"),
    ("advertising", "ads"),
    ("agentic systems", "agentic ai"),
    ("app release", "app launch"),
    ("astrophysics", "astronomie"),
    ("attack", "assault"),
    ("batteriespeicher", "battery storage"),
    ("bayern munchen", "bayern munich"),
    ("bayern munich", "fc bayern munich"),
    ("bicycle", "cycling"),
    ("bioinformatics", "computational biology"),
    ("bittorrent", "torrents"),
    ("blood test", "bluttest"),
    ("blue card", "eu blue card"),
    ("book launch", "book release"),
    ("books", "buch"),
    ("border control", "border security"),
    ("business strategy", "corporate strategy"),
    ("charite", "charite berlin"),
    ("climate crisis", "climate change"),
    ("climbing", "mountaineering"),
    ("clinical trial", "clinical study"),
    ("cloud", "cloud computing"),
    ("coalition talks", "koalitionsverhandlungen"),
    ("community discussion", "community debate"),
    ("community question", "community q a"),
    ("community support", "community help"),
    ("consumer dispute", "consumer complaints"),
    ("consumer prices", "consumer costs"),
    ("consumer rights", "consumer protection"),
    ("consumer tech", "consumer electronics"),
    ("consumer tips", "consumer advice"),
    ("control theory", "control systems"),
    ("cost optimization", "cost efficiency"),
    ("cost saving", "cost cutting"),
    ("cost saving", "cost optimization"),
    ("court trial", "court case"),
    ("court verdict", "court ruling"),
    ("courts", "court"),
    ("critical raw materials", "critical minerals"),
    ("cultural policy", "kulturpolitik"),
    ("customer complaint", "consumer complaints"),
    ("customer complaints", "consumer complaints"),
    ("customer experience", "consumer experience"),
    ("datenschutz", "data privacy"),
    ("deal", "deals"),
    ("democrats", "democrat"),
    ("demokraten", "democrat"),
    ("demokraten", "democrats"),
    ("dental health", "dental care"),
    ("dentistry", "dental care"),
    ("digitale souveranitat", "digital sovereignty"),
    ("disaster response", "disaster relief"),
    ("drone strike", "drone attack"),
    ("elektromobilitat", "electric car"),
    ("emergency response", "disaster response"),
    ("emigration", "auswanderung"),
    ("energy prices", "energy costs"),
    ("energy saving", "energy efficiency"),
    ("erneuerbare energien", "clean energy"),
    ("eu legislation", "eu law"),
    ("eu recht", "eu law"),
    ("event planning", "event management"),
    ("exile", "exil"),
    ("expatriate experience", "expat"),
    ("expatriate experience", "expat life"),
    ("family policy", "familienpolitik"),
    ("fatal crash", "fatal collision"),
    ("fc schalke 04", "schalke 04"),
    ("fernsehen", "television"),
    ("fiber optic", "fiber"),
    ("fines", "fine"),
    ("finnland", "finland"),
    ("fintech", "financial technology"),
    ("fishing", "fischerei"),
    ("flughafen", "airport"),
    ("foreign policy", "foreign affairs"),
    ("formula 1", "f1"),
    ("forum post", "forum discussion"),
    ("fossile energien", "fossil fuels"),
    ("fuel prices", "kraftstoffpreise"),
    ("funding", "finanzierung"),
    ("gdpr", "dsgvo"),
    ("gefangnis", "detention"),
    ("genealogy", "family history"),
    ("german language learning", "deutsch lernen"),
    ("gesundheitssystem", "gesundheitswesen"),
    ("grapheneos", "graphene os"),
    ("griechenland", "greece"),
    ("gynecology", "gynakologie"),
    ("handel", "trade"),
    ("hannover", "hanover"),
    ("hardware architecture", "computer architecture"),
    ("hdd", "hard drive"),
    ("health study", "health research"),
    ("healthcare crisis", "health crisis"),
    ("healthcare technology", "health tech"),
    ("healthcare technology", "medical technology"),
    ("herbst", "autumn"),
    ("home security", "home safety"),
    ("home theater", "home cinema"),
    ("hpc", "high performance computing"),
    ("influenza", "flu"),
    ("investitionen", "investing"),
    ("iran krieg", "iran conflict"),
    ("it infrastructure", "digital infrastructure"),
    ("jobs", "employment"),
    ("jobs", "job market"),
    ("kaffeevollautomat", "coffee machine"),
    ("kapitalmarkt", "capital markets"),
    ("klimapolitik", "climate policy"),
    ("kolumbien", "colombia"),
    ("krankenhauser", "hospital"),
    ("krankenversicherung", "health insurance"),
    ("krankenversicherung", "krankenkassen"),
    ("krebs", "cancer"),
    ("labor law", "employment law"),
    ("labor market", "job market"),
    ("labor rights", "employee rights"),
    ("labor rights", "employment rights"),
    ("lawsuit", "court case"),
    ("legal action", "lawsuit"),
    ("legal proceedings", "court case"),
    ("legal proceedings", "legal action"),
    ("lgbtq rights", "queer rights"),
    ("lifestyle", "lebensstil"),
    ("lmu", "lmu munich"),
    ("markt", "market"),
    ("medical care", "healthcare"),
    ("medical innovation", "healthcare innovation"),
    ("medical policy", "health policy"),
    ("medication", "arzneimittel"),
    ("medicine", "arzneimittel"),
    ("medienpolitik", "media policy"),
    ("mountaineering", "alpinism"),
    ("municipal elections", "local elections"),
    ("municipal politics", "local politics"),
    ("myths", "mythology"),
    ("naturschutz", "conservation"),
    ("naturschutz", "wildlife conservation"),
    ("net zero", "climate neutrality"),
    ("netzwerktechnik", "networking"),
    ("nlp", "natural language processing"),
    ("novels", "novel"),
    ("nuclear fusion", "fusion energy"),
    ("nuremberg", "nurnberg"),
    ("nutrition", "ernahrung"),
    ("nyc", "new york"),
    ("obdachlosigkeit", "homelessness"),
    ("olympics", "olympia"),
    ("online learning", "online education"),
    ("online safety", "digital safety"),
    ("online security", "cyber security"),
    ("palliativmedizin", "palliative care"),
    ("payments", "payment systems"),
    ("pediatrics", "pediatric care"),
    ("personal story", "personal anecdote"),
    ("pharmaindustrie", "pharma"),
    ("physical activity", "exercise"),
    ("polarisierung", "polarization"),
    ("police violence", "police brutality"),
    ("poll", "opinion poll"),
    ("prediction", "forecast"),
    ("press freedom", "media freedom"),
    ("pricing", "preise"),
    ("product review", "consumer review"),
    ("production", "manufacturing"),
    ("prognose", "forecast"),
    ("programming", "coding"),
    ("psychische gesundheit", "mental health"),
    ("public debt", "national debt"),
    ("public funding", "government funding"),
    ("public perception", "public opinion"),
    ("quality control", "quality assurance"),
    ("raids", "raid"),
    ("rail transport", "rail"),
    ("railway", "rail transport"),
    ("real estate", "immobilien"),
    ("reality tv", "reality show"),
    ("rechtsextremismus", "right wing extremism"),
    ("rechtsstreit", "legal dispute"),
    ("recruitment", "hiring"),
    ("relocation", "moving"),
    ("republicans", "republican party"),
    ("retirement savings", "retirement planning"),
    ("road accidents", "car accident"),
    ("romania", "rumanien"),
    ("sachsen anhalt", "saxony anhalt"),
    ("sanierung", "renovation"),
    ("sanktionen", "sanctions"),
    ("scam", "fraud"),
    ("security incident", "security breach"),
    ("soccer", "football"),
    ("social", "gesellschaft"),
    ("socializing", "social interaction"),
    ("space science", "space research"),
    ("sports news", "sport"),
    ("sports policy", "sportpolitik"),
    ("staff shortage", "labor shortage"),
    ("staffing", "personnel"),
    ("stammzellen", "stem cells"),
    ("standards", "standardization"),
    ("stock market", "aktienmarkt"),
    ("stocks", "aktie"),
    ("streik", "labor strike"),
    ("streit", "conflict"),
    ("strike", "streik"),
    ("tax", "steuer"),
    ("tax law", "steuerrecht"),
    ("tech discussion", "tech debate"),
    ("technik", "tech"),
    ("telekommunikation", "telecom"),
    ("trains", "railway"),
    ("tv shows", "tv series"),
    ("two factor authentication", "2fa"),
    ("uefa nations league", "nations league"),
    ("ui update", "ui change"),
    ("ukraine krieg", "russia ukraine war"),
    ("umfragen", "survey"),
    ("umweltpolitik", "environmental policy"),
    ("urheberrecht", "copyright"),
    ("us midterm elections", "midterm elections"),
    ("vaccination", "impfung"),
    ("verbraucherrecht", "consumer law"),
    ("verkehr", "traffic"),
    ("verkehr", "transport"),
    ("verkehrspolitik", "traffic policy"),
    ("verkehrsunfall", "road accidents"),
    ("vertragsrecht", "contract law"),
    ("vertrauen", "trust"),
    ("video games", "gaming"),
    ("vr", "virtual reality"),
    ("wages", "salaries"),
    ("war in ukraine", "ukraine krieg"),
    ("weapons export", "arms exports"),
    ("weather", "wetter"),
    ("web security", "online security"),
    ("well being", "wellness"),
    ("weltraum", "space"),
    ("werbung", "advertising"),
    ("winterreifen", "winter tires"),
    ("workplace culture", "corporate culture"),
    ("zinsen", "zinssatz"),
    ("zinssatz", "interest rates"),
)


# Curated review of the 100 shown pending TagAlias pairs from 2026-12-11.
# Only touches rows still in status='pending' (never overrides manual decisions).
_TAG_REVIEW_2026_12_11_REJECT: tuple[tuple[str, str], ...] = (
    ("coop", "co op"),  # Swiss supermarket Coop vs co-op multiplayer gaming
    ("cooperative", "coop"),  # Genossenschaft vs Swiss supermarket Coop
    ("energy costs", "electricity prices"),  # broader vs narrower (gas/fuel/heating)
    ("film", "cinema"),  # films/streaming vs movie theaters
    ("forests", "forestry"),  # ecosystem vs timber/forestry industry
    ("glp 1", "glp"),  # GLP-1 drugs (Ozempic) vs Swiss party GLP (Grünliberale)
    ("hochschule", "higher education"),  # institution vs education sector
    ("pc games", "gaming pc"),  # software vs hardware
    ("portuguese", "portugal"),  # language (Brazil, etc.) vs country
    ("shut down", "discontinuation"),  # ambiguous (e.g. government shutdown)
    ("survey research", "academic survey"),  # broader vs narrower
    ("swiss super league", "swiss national league"),  # football vs ice hockey
    ("ticketing", "ticket sale"),  # broader/ambiguous (transit/IT ticketing vs event sales)
    ("vaporizer", "vape"),  # dry-herb/medical vaporizers vs e-cigarettes
    ("wage negotiations", "salary negotiation"),  # collective bargaining vs individual pay talk
    ("web browsers", "web browsing"),  # software vs activity
    ("wireless networks", "wireless communication"),  # narrower vs broader
)

_TAG_REVIEW_2026_12_11_APPROVE: tuple[tuple[str, str], ...] = (
    ("amazon alexa", "alexa"),
    ("atomwaffen", "nuclear weapons"),
    ("autoindustrie", "auto industry"),
    ("bundesregierung", "german government"),
    ("carplay", "apple carplay"),
    ("civil servants", "civil service"),
    ("clinical study", "clinical research"),
    ("community diskussion", "community debate"),
    ("computational complexity", "complexity theory"),
    ("concurrent programming", "concurrency"),
    ("consumer guide", "consumer advice"),
    ("consumer products", "consumer goods"),
    ("consumer trends", "consumer behavior"),
    ("contract", "vertrag"),
    ("death sentence", "death penalty"),
    ("deeptech", "deep tech"),
    ("deutsche bahn", "german railways"),
    ("deutsche politik", "german politics"),
    ("digital policy", "digitalpolitik"),
    ("donbas", "donbass"),
    ("eishockey", "ice hockey"),
    ("electric scooter", "e scooter"),
    ("employment law", "arbeitsrecht"),
    ("energy transition", "energiewende"),
    ("ermittlungen", "investigation"),
    ("exhibition", "ausstellung"),
    ("explanation", "explainer"),
    ("fernsehserie", "tv serie"),
    ("feuerwehr", "fire brigade"),
    ("firefighting", "feuerwehr"),
    ("fossils", "fossil"),
    ("german bundestag", "german parliament"),
    ("hackerangriff", "cyberangriff"),
    ("harvest", "ernte"),
    ("healthcare", "gesundheitswesen"),
    ("home network", "heimnetzwerk"),
    ("information security", "cyber security"),
    ("interior ministers conference", "innenministerkonferenz"),
    ("interpretable ai", "explainable ai"),
    ("iot", "internet of things"),
    ("jugendliche", "youth"),
    ("kriminalitat", "crime"),
    ("kuba", "cuba"),
    ("laliga", "la liga"),
    ("leaks", "leak"),
    ("legal battle", "court case"),
    ("legislature", "parlament"),
    ("marijuana", "cannabis"),
    ("microsoft intune", "intune"),
    ("mobile tariff", "mobile plans"),
    ("mobile telecommunications", "mobile networks"),
    ("mobilfunk", "mobile telecom"),
    ("monetary policy", "geldpolitik"),
    ("neonazi", "neo nazis"),
    ("niederlande", "netherlands"),
    ("online discourse", "online debate"),
    ("personal stories", "personal anecdote"),
    ("play store", "google play"),
    ("post quanten kryptografie", "post quantum cryptography"),
    ("price comparison", "cost comparison"),
    ("prize", "award"),
    ("ps5", "playstation 5"),
    ("service disruption", "outage"),
    ("sex work", "prostitution"),
    ("social insurance", "sozialversicherung"),
    ("software engineering", "software development"),
    ("software release", "software launch"),
    ("solar energy", "photovoltaics"),
    ("speech to text", "speech recognition"),
    ("spy", "espionage"),
    ("succession", "nachfolge"),
    ("suche", "search"),
    ("tenants", "tenancy"),
    ("text to speech", "speech synthesis"),
    ("theoretical cs", "theoretical computer science"),
    ("university", "hochschule"),
    ("urteil", "verdict"),
    ("veranstaltung", "event"),
    ("vw", "volkswagen"),
    ("weltcup", "world cup"),
    ("weltmeisterschaft", "world championship"),
    ("x twitter", "twitter"),
    ("youth protection", "jugendschutz"),
)


def _apply_tag_review(
    conn: sqlite3.Connection,
    approve: tuple[tuple[str, str], ...],
    reject: tuple[tuple[str, str], ...],
) -> str:
    approved = 0
    rejected = 0
    for alias, canonical in approve:
        approved += conn.execute(
            "UPDATE TagAlias SET status = 'approved', reviewed_at = datetime('now') "
            "WHERE alias = ? AND canonical = ? AND status = 'pending'",
            (alias, canonical),
        ).rowcount
    for alias, canonical in reject:
        rejected += conn.execute(
            "UPDATE TagAlias SET status = 'rejected', reviewed_at = datetime('now') "
            "WHERE alias = ? AND canonical = ? AND status = 'pending'",
            (alias, canonical),
        ).rowcount
    return f"approved={approved}, rejected={rejected}"


def _patch_tag_alias_review_2026_11_23(conn: sqlite3.Connection) -> str:
    return _apply_tag_review(conn, _TAG_REVIEW_2026_11_23_APPROVE, _TAG_REVIEW_2026_11_23_REJECT)


def _patch_tag_alias_review_2026_12_11(conn: sqlite3.Connection) -> str:
    return _apply_tag_review(conn, _TAG_REVIEW_2026_12_11_APPROVE, _TAG_REVIEW_2026_12_11_REJECT)


def _patch_schema_columns_v1(conn: sqlite3.Connection) -> str:
    """Ensure legacy DBs have all columns & indexes added since initial release."""
    added: list[str] = []
    checks: list[tuple[str, str, str]] = [
        ("PodcastEpisode", "style", "ALTER TABLE PodcastEpisode ADD COLUMN style TEXT NOT NULL DEFAULT 'informative'"),
        ("PodcastEpisode", "format", "ALTER TABLE PodcastEpisode ADD COLUMN format TEXT NOT NULL DEFAULT 'solo'"),
        ("PodcastEpisode", "daypart", "ALTER TABLE PodcastEpisode ADD COLUMN daypart TEXT NOT NULL DEFAULT 'none'"),
        ("Story", "entities", "ALTER TABLE Story ADD COLUMN entities TEXT NOT NULL DEFAULT '[]'"),
        ("Story", "disputed_claims", "ALTER TABLE Story ADD COLUMN disputed_claims TEXT NOT NULL DEFAULT '[]'"),
        ("Story", "incremental_updates", "ALTER TABLE Story ADD COLUMN incremental_updates INTEGER NOT NULL DEFAULT 0"),
        ("VisitorEvent", "ip_prefix", "ALTER TABLE VisitorEvent ADD COLUMN ip_prefix TEXT NOT NULL DEFAULT ''"),
        ("VisitorEvent", "client_info", "ALTER TABLE VisitorEvent ADD COLUMN client_info TEXT NOT NULL DEFAULT ''"),
        ("Watch", "notify", "ALTER TABLE Watch ADD COLUMN notify INTEGER NOT NULL DEFAULT 0"),
        ("Article", "language", "ALTER TABLE Article ADD COLUMN language TEXT"),
    ]
    cols_cache: dict[str, set[str]] = {}
    for table, col, ddl in checks:
        if table not in cols_cache:
            cols_cache[table] = {r[1] for r in conn.execute(f"PRAGMA table_info({table})").fetchall()}
        if col not in cols_cache[table]:
            conn.execute(ddl)
            cols_cache[table].add(col)
            added.append(f"{table}.{col}")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_visitorevent_ip ON VisitorEvent(ip_prefix, event_at DESC)")
    return f"added={len(added)}" + (f" ({','.join(added)})" if added else "")


def _patch_fts_triggers_v2(conn: sqlite3.Connection) -> str:
    """Upgrade StorySearch FTS5 triggers to include entities, translations, and WHEN guards."""
    from pathlib import Path

    for name in (
        "story_search_insert", "story_search_update",
        "article_search_insert", "article_search_update", "article_search_delete",
        "translation_search_insert", "translation_search_update", "translation_search_delete",
    ):
        conn.execute(f"DROP TRIGGER IF EXISTS {name}")
    schema_sql = Path(__file__).with_name("schema.sql").read_text(encoding="utf-8")
    conn.executescript(schema_sql)
    return "recreated FTS5 triggers"


def _patch_article_discussion_url(conn: sqlite3.Connection) -> str:
    """Add Article.discussion_url for aggregator thread links (Reddit, HN, Lobsters, Bluesky, Mastodon)."""
    cols = {r[1] for r in conn.execute("PRAGMA table_info(Article)").fetchall()}
    if "discussion_url" not in cols:
        conn.execute("ALTER TABLE Article ADD COLUMN discussion_url TEXT")
        return "added Article.discussion_url"
    return "already present"


_PATCHES: list[tuple[str, Callable[[sqlite3.Connection], str]]] = [
    ("2026-schema-columns-v1", _patch_schema_columns_v1),
    ("2026-fts-triggers-v2", _patch_fts_triggers_v2),
    ("2026-11-23-tag-alias-review", _patch_tag_alias_review_2026_11_23),
    ("2026-12-11-tag-alias-review", _patch_tag_alias_review_2026_12_11),
    ("2026-12-18-article-discussion-url", _patch_article_discussion_url),
]


def apply_pending(conn: sqlite3.Connection) -> list[str]:
    """Run any unapplied patches in order and record them in ``DbPatch``."""
    applied = {r[0] for r in conn.execute("SELECT id FROM DbPatch").fetchall()}
    ran: list[str] = []
    for patch_id, fn in _PATCHES:
        if patch_id in applied:
            continue
        # executescript() commits implicitly, so only wrap non-script patches in BEGIN IMMEDIATE.
        if patch_id == "2026-fts-triggers-v2":
            summary = fn(conn)
            conn.execute("INSERT INTO DbPatch (id, summary) VALUES (?, ?)", (patch_id, summary))
            conn.commit()
        else:
            conn.execute("BEGIN IMMEDIATE")
            try:
                summary = fn(conn)
                conn.execute("INSERT INTO DbPatch (id, summary) VALUES (?, ?)", (patch_id, summary))
                conn.execute("COMMIT")
            except BaseException:
                if conn.in_transaction:
                    conn.execute("ROLLBACK")
                raise
        ran.append(patch_id)
        log.info("applied DB patch %s (%s)", patch_id, summary)
    return ran
