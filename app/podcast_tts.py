"""TTS text cleaning, German/English normalization, and dialogue chunking for podcasts."""
from __future__ import annotations

import re
from typing import Any

from . import llm

_DE_MONTHS = (
    "", "Januar", "Februar", "März", "April", "Mai", "Juni",
    "Juli", "August", "September", "Oktober", "November", "Dezember",
)
_EN_MONTHS = (
    "", "January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December",
)


def _is_german(code: str) -> bool:
    return (code or "de").strip().lower().startswith("de")


def _fmt_duration(seconds: float | None) -> str:
    if not seconds or seconds <= 0:
        return "0m"
    m, s = divmod(int(round(seconds)), 60)
    h, m = divmod(m, 60)
    if h:
        return f"{h}h {m:02d}m"
    return f"{m}m {s:02d}s" if m else f"{s}s"


def clean_for_tts(text: str) -> str:
    """Strip thinking tags, markdown, URLs and stage directions so TTS voices read cleanly."""
    if not text:
        return ""
    s = llm.strip_thinking(text)
    s = re.sub(r"\[([^\]]+)\]\([^)]+\)", r"\1", s)
    s = re.sub(r"https?://\S+", "", s)
    s = re.sub(r"\[(?:musik|jingle|pause|applaus|lacht|intro|outro|music|sound|sfx|chime)[^\]]*\]", "", s, flags=re.I)
    s = re.sub(r"\((?:musik|jingle|pause|kurze pause|lacht|schmunzelt|seufzt|music|laughs|chuckles|pause)\)", "", s, flags=re.I)
    s = re.sub(r"[*_`#>]+", "", s)
    s = re.sub(r"^\s*[-•–—]\s+", "", s, flags=re.MULTILINE)
    s = re.sub(r"\n{3,}", "\n\n", s)
    s = re.sub(r"[ \t]{2,}", " ", s)
    return s.strip()


_DE_ABBREVS: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"\bz\.\s*B\.", re.I), "zum Beispiel"),
    (re.compile(r"\bu\.\s*a\.", re.I), "unter anderem"),
    (re.compile(r"\bd\.\s*h\.", re.I), "das heißt"),
    (re.compile(r"\bbzw\.", re.I), "beziehungsweise"),
    (re.compile(r"\bca\.", re.I), "circa"),
    (re.compile(r"\bMio\.", re.I), "Millionen"),
    (re.compile(r"\bMrd\.", re.I), "Milliarden"),
    (re.compile(r"\bNr\.", re.I), "Nummer"),
    (re.compile(r"\binkl\.", re.I), "inklusive"),
    (re.compile(r"\bzzgl\.", re.I), "zuzüglich"),
    (re.compile(r"\bggf\.", re.I), "gegebenenfalls"),
    (re.compile(r"\busw\.", re.I), "und so weiter"),
    (re.compile(r"\bvs\.", re.I), "gegen"),
)


def expand_german_for_tts(text: str) -> str:
    """Expand common German written abbreviations so TTS engines read them naturally."""
    s = text
    for pat, repl in _DE_ABBREVS:
        s = pat.sub(repl, s)
    return s


_RE_NUM_DATE = re.compile(r"\b(\d{1,2})\.(\d{1,2})\.(20\d{2})\b")
_RE_THOUSANDS_DE = re.compile(r"(?<!\d)(\d{1,3}(?:\.\d{3})+)(?!\.\d|\d)")
_RE_YEAR_VERSION = re.compile(r"\b(20\d{2})\.(\d{1,2})\b")
_RE_LABEL_VERSION = re.compile(r"\b(Version|Release|Build|v)(\s*)(\d+)\.(\d{1,2})\b", re.I)
_RE_DECIMAL_DOT = re.compile(r"(?<!\d)(\d+)\.(\d{1,2})(?!\.\d|\d)")
_RE_ORDINAL_MONTH_DE = re.compile(
    r"\b(\d{1,2})\.\s+(Januar|Februar|März|April|Mai|Juni|Juli|August|September|Oktober|November|Dezember)\b"
)

_DE_ORDINALS = (
    "", "ersten", "zweiten", "dritten", "vierten", "fünften", "sechsten", "siebten", "achten",
    "neunten", "zehnten", "elften", "zwölften", "dreizehnten", "vierzehnten", "fünfzehnten",
    "sechzehnten", "siebzehnten", "achtzehnten", "neunzehnten", "zwanzigsten", "einundzwanzigsten",
    "zweiundzwanzigsten", "dreiundzwanzigsten", "vierundzwanzigsten", "fünfundzwanzigsten",
    "sechsundzwanzigsten", "siebenundzwanzigsten", "achtundzwanzigsten", "neunundzwanzigsten",
    "dreißigsten", "einunddreißigsten",
)


def _de_ordinal_day(day: int) -> str:
    return _DE_ORDINALS[day] if 1 <= day <= 31 else str(day)


def normalize_for_tts(text: str, lang: str = "") -> str:
    """Eliminate raw date/decimal/thousands dots that cause TTS models to insert long pauses."""
    if not text:
        return ""
    de = _is_german(lang)
    s = text
    if de:
        s = expand_german_for_tts(s)

    def _repl_date(m: re.Match[str]) -> str:
        day, month, year = int(m.group(1)), int(m.group(2)), m.group(3)
        if 1 <= day <= 31 and 1 <= month <= 12:
            if de:
                return f"{_de_ordinal_day(day)} {_DE_MONTHS[month]} {year}"
            return f"{_EN_MONTHS[month]} {day} {year}"
        return m.group(0)

    s = _RE_NUM_DATE.sub(_repl_date, s)
    if de:
        s = _RE_THOUSANDS_DE.sub(lambda m: m.group(1).replace(".", ""), s)
        s = _RE_ORDINAL_MONTH_DE.sub(lambda m: f"{_de_ordinal_day(int(m.group(1)))} {m.group(2)}", s)
        s = _RE_YEAR_VERSION.sub(r"\1 Punkt \2", s)
        s = _RE_LABEL_VERSION.sub(r"\1\2\3 Punkt \4", s)
        s = _RE_DECIMAL_DOT.sub(r"\1 Komma \2", s)
    else:
        s = _RE_DECIMAL_DOT.sub(r"\1 point \2", s)
    return s


def dialogue_chunks(text: str, lang: str, max_chars: int = 600) -> list[dict[str, Any]]:
    """Parse ``HOST1:`` / ``HOST2:`` turns into TTS chunk dicts with speaker host index."""
    turns: list[tuple[int, str]] = []
    cur_host = 1
    buf: list[str] = []
    for raw_line in clean_for_tts(text).splitlines():
        line = raw_line.strip()
        if not line:
            if buf:
                turns.append((cur_host, " ".join(buf)))
                buf = []
            continue
        m = re.match(r"^(?:HOST\s*([12])|Host\s*([12])|Speaker\s*([12])|Moderation|Co-Moderation)\s*:\s*(.*)$", line, re.I)
        if m:
            if buf:
                turns.append((cur_host, " ".join(buf)))
                buf = []
            low = line.lower()
            if low.startswith("co-moderation"):
                cur_host = 2
            elif low.startswith("moderation"):
                cur_host = 1
            else:
                cur_host = int(m.group(1) or m.group(2) or m.group(3) or 1)
            rest = (m.group(4) or "").strip()
            if rest:
                buf.append(rest)
        else:
            buf.append(line)
    if buf:
        turns.append((cur_host, " ".join(buf)))

    out: list[dict[str, Any]] = []
    for host, body in turns:
        for piece in split_paragraphs(body, max_chars=max_chars, lang=lang):
            out.append({"text": piece, "host": 2 if host == 2 else 1})
    return out


def format_dialogue_transcript(text: str, lang: str) -> str:
    """Normalize HOST1/HOST2 prefixes into readable labels for the stored transcript."""
    h1, h2 = ("Moderation", "Co-Moderation") if _is_german(lang) else ("Host 1", "Host 2")
    s = re.sub(r"(?im)^HOST\s*1\s*:", f"{h1}:", clean_for_tts(text))
    s = re.sub(r"(?im)^HOST\s*2\s*:", f"{h2}:", s)
    return s


def split_paragraphs(text: str, max_chars: int = 600, lang: str = "") -> list[str]:
    """Split cleaned script text into TTS-sized paragraph/sentence chunks."""
    cleaned = normalize_for_tts(clean_for_tts(text), lang=lang)
    chunks: list[str] = []
    for raw_para in re.split(r"\n\s*\n", cleaned):
        para = " ".join(raw_para.split()).strip()
        if not para:
            continue
        if len(para) <= max_chars:
            chunks.append(para)
            continue
        sentences = re.split(r"(?<!\d)(?<=[.!?])\s+", para)
        cur = ""
        for sent in sentences:
            if not sent:
                continue
            if cur and len(cur) + 1 + len(sent) > max_chars:
                chunks.append(cur)
                cur = sent
            else:
                cur = f"{cur} {sent}".strip() if cur else sent
        if cur:
            chunks.append(cur)
    return chunks
