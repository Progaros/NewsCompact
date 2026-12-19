/* Story feed — vanilla JS + Web Components. Helpers from common.js. */

const feedEl = document.getElementById("feed");
const statusEl = document.getElementById("status");
const headsEl = document.getElementById("heads-up-text");
const headsStateEl = document.getElementById("heads-up-state");
let headsTimer;
const moreBtn = document.getElementById("load-more");
const searchEl = document.getElementById("search");
const chipsEl = document.getElementById("filter-chips");
const scopeBtns = { active: document.getElementById("scope-active"), archive: document.getElementById("scope-archive") };
const showReadBtn = document.getElementById("show-read");
const viewBtns = { personal: document.getElementById("view-personal"), default: document.getElementById("view-default") };
const refreshBtn = document.getElementById("refresh-btn");
const newBtn = document.getElementById("new-btn");

/* Icons are inline SVGs (24px, stroke inherits currentColor). */
const SVG_ICONS = {
  link: `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24"><path fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" /><path fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" /></svg>`,
  thumbsUp: `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24"><path fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" d="M12 7l-6 10h12z" /></svg>`,
  thumbsDown: `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24"><path fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" d="M12 17l6-10H6z" /></svg>`,
  ask: `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24"><path fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" /><circle cx="8" cy="12" r="1.2" fill="currentColor" stroke="none" /><circle cx="12" cy="12" r="1.2" fill="currentColor" stroke="none" /><circle cx="16" cy="12" r="1.2" fill="currentColor" stroke="none" /></svg>`,
  bell: `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24"><path fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>`,
};

const PAGE = 50;
const STALE_MS = 10 * 60 * 1000; // offer a refresh once the shown content is this old
const POLL_MS = 20 * 1000;
let lastPoll = 0;
// Expanded parts survive live re-renders: details (tags, metrics) and the source list.
const openIds = new Set();
const sourcesOpenIds = new Set();
// Marked read during this page visit: stay visible (faded) with their "New since you read it"
// delta until the next manual refresh or reload pill.
const sessionReadIds = new Set();
const sessionChanges = new Map();
let activeCardId = null;

function setActiveCard(card) {
  const nextId = card?._data?.id ?? null;
  if (activeCardId === nextId && (!card || card.classList.contains("is-active"))) return;
  activeCardId = nextId;
  document.querySelectorAll("story-card.is-active").forEach((el) => {
    if (el !== card) el.classList.remove("is-active");
  });
  if (card) card.classList.add("is-active");
}

function scrollStoryIntoFocus(card, wasOpen) {
  if (!card) return;
  const rect = card.getBoundingClientRect();
  const detailsH = wasOpen ? 0 : (card.querySelector(".details > div")?.scrollHeight || 0);
  const estH = rect.height + detailsH;
  const headerH = document.querySelector("header")?.getBoundingClientRect().height || 56;
  const availH = Math.max(200, window.innerHeight - headerH);
  const cardTop = window.scrollY + rect.top;
  const pad = 16;
  const offset = estH + pad * 2 <= availH
    ? headerH + (availH - estH) / 2
    : headerH + pad;
  const targetY = Math.max(0, Math.round(cardTop - offset));
  if (Math.abs(targetY - window.scrollY) < 24) return;
  const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
  window.scrollTo({ top: targetY, behavior: reduced ? "auto" : "smooth" });
}
const state = {
  stories: [],
  shown: 0,
  total: 0,
  hiddenRead: 0,
  pending: null,
  activeDays: null,
  loadedAt: 0,
  loading: false,
  scope: "active",
  query: "",
  tag: "",
  showRead: localStorage.getItem("showRead") === "1",
  view: localStorage.getItem("view") === "default" ? "default" : "personal",
};

const ICON_CHECK = `<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9.5"/><path d="M7.5 12.5l3 3 6-6.5"/></svg>`;
const ICON_UPDATED = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 12a8 8 0 1 1-2.34-5.66"/><path d="M20 4v4.5h-4.5"/><path d="M8.5 12.5l2.5 2.5 4.5-5"/></svg>`;

function utcNowDb() {
  return new Date().toISOString().slice(0, 19).replace("T", " ");
}

function qualityClass(q) {
  if (q >= 7) return "q-high";
  if (q >= 4) return "q-mid";
  return "q-low";
}

function urgencyClass(u) {
  if (u >= 7) return "u-high";
  if (u >= 5) return "u-mid";
  return "";
}

function urgencyWord(u) {
  if (u >= 8) return "Critical";
  if (u >= 6) return "High";
  if (u >= 4) return "Medium";
  return "Low";
}

const signed = (w) => `${w > 0 ? "+" : ""}${w}`;
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

// Expanded card: plain-language facts about the story (both views).
function factsHtml(d) {
  const _t = (k, fb) => (typeof I18n !== "undefined" ? I18n.t(k, fb) : fb);
  const m = d.metrics || {};
  const rel = d.relevance || {};
  const outlets = d.outlet_count ?? d.source_count ?? 0;
  const urgMap = { Critical: _t("share.urgency.critical", "Critical"), High: _t("share.urgency.high", "High"), Medium: _t("share.urgency.medium", "Medium"), Low: _t("share.urgency.low", "Low") };
  const urgWord = urgMap[urgencyWord(m.urgency_level ?? 5)] || urgencyWord(m.urgency_level ?? 5);
  const impWord = m.impact_scale ? _t(`share.impact.${m.impact_scale}`, m.impact_scale) : "";
  return [
    `<span class="fact" title="${esc(_t("share.urgency", "Urgency"))} ${m.urgency_level ?? "–"}/10">${esc(urgWord)} ${esc(_t("card.urgencyWord", "urgency"))}</span>`,
    impWord ? `<span class="fact">${esc(impWord)} ${esc(_t("card.impactWord", "impact"))}</span>` : "",
    `<span class="fact">${esc(_t("story.quality", "Quality"))} <b class="${qualityClass(d.quality_score)}">${Number(d.quality_score).toFixed(1)}</b></span>`,
    `<span class="fact">${outlets} ${esc(outlets === 1 ? _t("share.outlet", "outlet") : _t("story.outlets", "outlets"))}</span>`,
    rel.updates_24h ? `<span class="fact">${rel.updates_24h} ${esc(_t("card.today", "today"))}</span>` : "",
  ].filter(Boolean).join("");
}

// "Why it is in your feed", built only from the score breakdown (no guessing).
function whyHtml(d) {
  const _t = (k, fb) => (typeof I18n !== "undefined" ? I18n.t(k, fb) : fb);
  const rel = d.relevance || {};
  const m = d.metrics || {};
  const pick = (source, positive) => (rel.matches || [])
    .filter((x) => x.source === source && (x.signal > 0) === positive && Math.abs(x.signal) >= 0.05)
    .map((x) => `<b>#${esc(x.tag)}</b>`).join(", ");
  const lines = [];
  const mine = pick("list", true), avoided = pick("list", false);
  const liked = pick("learned", true), disliked = pick("learned", false);
  if (mine) lines.push(`On your tag list: ${mine}`);
  if (avoided) lines.push(`Turned down in your tag list: ${avoided}`);
  if (liked) lines.push(`Like stories you liked or asked about: ${liked}`);
  if (disliked) lines.push(`Like stories you voted down: ${disliked}`);
  const sm = rel.semantic_match;
  if (sm && Math.abs(sm.signal || 0) >= 0.08) {
    if (sm.source === "tag") {
      lines.push(sm.signal > 0
        ? `Semantically close to <b>${esc(sm.label)}</b>`
        : `Semantically close to turned-down <b>${esc(sm.label)}</b>`);
    } else if (sm.source === "vote") {
      lines.push(sm.signal > 0
        ? `Similar to a story you liked: ${esc(sm.label)}`
        : `Similar to a story you voted down: ${esc(sm.label)}`);
    } else if (sm.source === "about") {
      lines.push("Matches your “About you” profile");
    }
  }
  const place = m.location ? ` (${esc(m.location)})` : "";
  const geo = { city: `Near your home${place}`, country: `In your country${place}`, language: "In your language",
    region: `Your regions: ${esc((rel.regions || []).join(", "))}` }[rel.geo_reason];
  if (geo) lines.push(geo);
  if (d.read === "updated") lines.push(_t("card.newFactsSinceRead", "New facts since you read it"));
  if (!lines.length) return "";
  return `<div class="why"><span class="why-label">${esc(_t("card.whyInFeed", "Why it is in your feed"))}</span><ul>${lines.map((l) => `<li>${l}</li>`).join("")}</ul></div>`;
}

// Collapsed by default: the exact points behind the priority for the curious.
function inspectorHtml(d) {
  const _t = (k, fb) => (typeof I18n !== "undefined" ? I18n.t(k, fb) : fb);
  const rel = d.relevance || {};
  if (!rel.parts) return "";
  const sm = rel.semantic_match;
  const semDetail = sm ? `${sm.label} (${Math.round((sm.sim || 0) * 100)}%)` : (rel.semantic ? signed(rel.semantic) : "");
  const outlets = d.outlet_count ?? 0;
  const detail = { quality: `${rel.quality}/10`, coverage: `${outlets} ${outlets === 1 ? _t("share.outlet", "outlet") : _t("story.outlets", "outlets")}`,
    urgency: `${rel.urgency}/10`, impact: rel.impact ? _t(`share.impact.${rel.impact}`, rel.impact) : "–", velocity: `${rel.updates_24h || 0} ${_t("share.updates24h", "updates / 24h")}`,
    status: rel.status ? _t(`story.status.${rel.status}`, rel.status) : "–", tags: rel.affinity ? `${signed(rel.affinity)}` : "",
    semantic: semDetail, geo: rel.geo_reason || "", news: "" };
  const rows = Object.entries(rel.parts).map(([k, v]) => `<tr><td>${esc(_t(`share.part.${k}`, k))}</td>
    <td class="muted">${esc(detail[k] ?? "")}</td><td class="num">${esc(signed(v.toFixed(1)))}</td></tr>`).join("");
  return `<details class="score-inspector"><summary>${esc(_t("share.priority", "Priority"))} <b>${Math.round(d.display_score)}</b>/100 · ${esc(_t("card.howComputed", "how it is computed"))}</summary>
    ${state.view === "personal" && Auth.state.authenticated ? whyHtml(d) : ""}
    <table>${rows}
      <tr class="sum"><td>${esc(_t("share.value", "Value"))}</td><td class="muted">${esc(_t("card.valueHint", "sum, bent towards 100 above 80"))}</td><td class="num">${rel.value}</td></tr>
      <tr><td>${esc(_t("share.freshness", "Freshness"))}</td><td class="muted">${rel.age_h} h ${esc(_t("card.sinceNews", "since news"))}, ${esc(_t("share.halfLife", "half-life"))} ${rel.half_life_h} h</td><td class="num">×${rel.freshness}</td></tr>
      ${rel.reader != null && rel.reader !== 1 ? `<tr><td>${esc(_t("card.alreadyRead", "Already read"))}</td><td class="muted">${esc(d.read === "updated" ? _t("card.newFactsSinceRead", "new facts since you read it") : _t("card.youReadIt", "you read it"))}</td><td class="num">×${rel.reader}</td></tr>` : ""}
      <tr class="sum"><td>${esc(_t("share.priority", "Priority"))}</td><td></td><td class="num">${d.display_score}</td></tr>
      ${rel.similar_to ? `<tr><td>${esc(_t("card.variety", "Variety"))}</td><td class="muted" colspan="2">${esc(_t("card.belowSimilar", "placed below a similar story"))}: ${esc(rel.similar_to.headline)}</td></tr>` : ""}
    </table></details>`;
}

// "tagesschau.de - die erste Adresse für …" → "tagesschau.de"
function shortFeed(name) {
  const s = (name || "").split(/\s+[-–|>:]\s+/)[0].trim();
  return s.length > 22 ? `${s.slice(0, 21)}…` : s;
}

function toggleIn(set, id, el, cls) {
  const open = el.classList.toggle(cls);
  if (open) set.add(id); else set.delete(id);
  return open;
}

// --- read marks / votes clicked offline -------------------------------------
// A click that can't reach the server is kept in localStorage (the latest per user, story and
// kind) and replayed with its age once the server is reachable. The server drops a replay
// older than a change made meanwhile (e.g. on another device): the later click wins.
const PENDING_KEY = "pendingMarks";
const PENDING_MAX_AGE_MS = 24 * 3600 * 1000; // = OFFLINE_MARK_MAX_HOURS on the server

const sameMark = (a, b) => a.uid === b.uid && a.story === b.story && a.kind === b.kind;

function pendingMarks() {
  try {
    const ops = JSON.parse(localStorage.getItem(PENDING_KEY) || "[]");
    return Array.isArray(ops) ? ops.filter((o) => Date.now() - o.at < PENDING_MAX_AGE_MS) : [];
  } catch {
    return [];
  }
}

function savePendingMarks(ops) {
  if (ops.length) localStorage.setItem(PENDING_KEY, JSON.stringify(ops));
  else localStorage.removeItem(PENDING_KEY);
}

// kind "read": value true / false; kind "vote": "up" | "down" | null.
function newMark(kind, story, value) {
  return { uid: Auth.state.user?.id ?? null, story, kind, value, at: Date.now() };
}

function sendMark(op, keepalive = false) {
  const age = Math.max(0, (Date.now() - op.at) / 1000).toFixed(1);
  if (op.kind === "read") {
    return fetch(`/api/stories/${op.story}/read?age=${age}`, { method: op.value ? "POST" : "DELETE", keepalive });
  }
  return fetch("/api/feedback", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ story_id: op.story, kind: op.value, age: Number(age) }),
    keepalive,
  });
}

// No answer from the app: offline, or the reverse proxy in front of a stopped server.
const unreachable = (res) => !res || [502, 503, 504].includes(res.status);

/* Sends a click now; when the server can't be reached it is queued and null is returned. */
async function sendMarkNow(op) {
  savePendingMarks(pendingMarks().filter((o) => !sameMark(o, op))); // supersedes a queued click
  let res = null;
  try { res = await sendMark(op, true); } catch { /* offline */ }
  if (!unreachable(res)) return res;
  savePendingMarks([...pendingMarks().filter((o) => !sameMark(o, op)), op]);
  Auth.toast("Offline — saved on this device, it syncs when the connection is back.");
  return null;
}

let flushing = null;
/* Replays the signed-in user's queued clicks in order, until one can't get through. */
function flushMarks() {
  flushing ||= (async () => {
    const uid = Auth.state.user?.id;
    for (const op of pendingMarks()) {
      if (op.uid !== uid) continue;
      let res = null;
      try { res = await sendMark(op); } catch { /* still offline */ }
      if (unreachable(res) || res.status === 401) break;
      // Applied, overtaken by a later change, or refused for good (story gone): done either way.
      savePendingMarks(pendingMarks().filter((o) => !(sameMark(o, op) && o.at === op.at)));
    }
  })().finally(() => { flushing = null; });
  return flushing;
}

/* Clicks still queued show as made on freshly loaded stories. */
function overlayPendingMarks(stories) {
  const uid = Auth.state.user?.id;
  const ops = pendingMarks().filter((o) => o.uid === uid);
  if (!ops.length) return;
  const byId = new Map(stories.map((s) => [s.id, s]));
  for (const op of ops) {
    const s = byId.get(op.story);
    if (!s) continue;
    if (op.kind === "vote") {
      s.vote = op.value;
    } else if (op.value) {
      s.read = "read";
      sessionReadIds.add(s.id);
    } else {
      s.read = null;
    }
  }
}

// --- <story-card> ---------------------------------------------------------
const _CARD_INTERACTIVE = "a, button, input, select, textarea, label, summary, details, .tag-menu";

class StoryCard extends HTMLElement {
  constructor() {
    super();
    this.addEventListener("click", (e) => {
      if (!this._onCardClick) return;
      for (const node of e.composedPath()) {
        if (node === this) break;
        if (node instanceof Element && node.matches(_CARD_INTERACTIVE)) return;
      }
      this._onCardClick();
    });
  }

  set story(data) {
    this._data = data;
    this.render();
  }

  async _feedback(kind) {
    const prev = this._data.vote;
    const next = prev === kind ? null : kind;
    this._setVote(next);
    const res = await sendMarkNow(newMark("vote", this._data.id, next));
    if (!res) return; // queued offline
    if (Auth.unauth(res) || !res.ok) {
      this._setVote(prev);
      return;
    }
    const body = await res.json().catch(() => null);
    if (body?.profile?.tag_weights) Auth.setTagWeights(body.profile.tag_weights);
    Auth.toast(next === "up" ? "Thanks — more like this."
      : next === "down" ? "Got it — less like this." : "Vote removed.");
  }

  _setVote(vote) {
    this._data.vote = vote;
    this.querySelectorAll(".fb[data-kind]").forEach((b) => {
      const on = b.dataset.kind === vote;
      b.classList.toggle("active", on);
      b.setAttribute("aria-pressed", on);
    });
  }

  _rememberChanges() {
    const d = this._data;
    if (d.changes?.length && !sessionChanges.has(d.id)) {
      sessionChanges.set(d.id, { changes: d.changes, read_at: d.prev_read_at || d.read_at });
    }
    if (d.read_at && !d.prev_read_at) d.prev_read_at = d.read_at;
  }

  _syncReadDom() {
    const d = this._data;
    const isRead = d.read === "read";
    const updated = d.read === "updated";
    const showChanges = (updated || (isRead && sessionReadIds.has(d.id))) && d.changes?.length;
    if ((showChanges && !this.querySelector(".changes")) || (updated && !this.querySelector(".badge-updated"))) {
      this.render();
      return;
    }
    this.classList.toggle("is-read", isRead);
    this.classList.toggle("is-updated", updated);
    const readTitle = { read: "Read — click to mark as unread", updated: "Updated since you read it — click to mark as read again" }[d.read]
      || "Mark as read";
    const readBtn = this.querySelector(".read-btn");
    if (readBtn) {
      readBtn.setAttribute("aria-pressed", isRead);
      readBtn.title = readTitle;
      readBtn.setAttribute("aria-label", readTitle);
      const nextIcon = updated ? "updated" : "check";
      if (readBtn.dataset.icon !== nextIcon) {
        readBtn.dataset.icon = nextIcon;
        readBtn.innerHTML = updated ? ICON_UPDATED : ICON_CHECK;
      }
    }
    if (!updated) this.querySelector(".badge-updated")?.remove();
    if (!showChanges) {
      this.querySelector(".changes")?.remove();
      this.querySelectorAll(".new-badge").forEach((el) => el.remove());
    }
  }

  async _toggleRead() {
    const d = this._data;
    const prevRead = d.read, prevReadAt = d.read_at, prevPrevReadAt = d.prev_read_at;
    const hadSessionRead = sessionReadIds.has(d.id);
    const markRead = d.read !== "read";
    if (markRead) {
      // Keep d.changes for the rest of the page visit: the "New since you
      // read it" block stays under the freshly-marked story until a refresh.
      this._rememberChanges();
      Object.assign(d, { read: "read", read_at: utcNowDb() });
      sessionReadIds.add(d.id);
    } else {
      d.read = null;
      sessionReadIds.delete(d.id);
    }
    this._syncReadDom();
    const res = await sendMarkNow(newMark("read", d.id, markRead));
    if (res && (Auth.unauth(res) || !res.ok)) {
      Object.assign(d, { read: prevRead, read_at: prevReadAt, prev_read_at: prevPrevReadAt });
      if (hadSessionRead) sessionReadIds.add(d.id); else sessionReadIds.delete(d.id);
      this._syncReadDom();
    }
  }

  render() {
    if (this.contains(tagMenuEl)) closeTagMenu();
    const d = this._data;
    const m = d.metrics || {};
    const breaking = m.status === "Breaking" && m.urgency_level >= 8;
    const articles = d.articles || [];
    const srcCount = d.outlet_count ?? d.source_count ?? articles.length;
    const feedCount = d.source_count ?? articles.length;
    const feeds = [...new Set(articles.map((a) => shortFeed(a.feed || hostname(a.url))).filter(Boolean))];
    const feedPreview = feeds.slice(0, 3).map(esc).join(" · ") + (feeds.length > 3 ? ` +${feeds.length - 3}` : "");
    const location = m.location && !/^global\b/i.test(m.location) ? `<span>${esc(m.location)}</span>` : "";
    const tags = (d.tags || []).map((t) => tagButton(t)).join("");
    const updated = d.read === "updated";
    const showChanges = (updated || (d.read === "read" && sessionReadIds.has(d.id))) && d.changes?.length;
    const sinceAt = d.prev_read_at || d.read_at;
    const t = (k, fb) => (typeof I18n !== "undefined" ? I18n.t(k, fb) : fb);
    const articleRows = articles.map((a) => {
      const outlet = a.feed || hostname(a.url);
      const discHref = a.discussion_url && safeUrl(a.discussion_url) !== "#" ? safeUrl(a.discussion_url) : "";
      const outletHtml = discHref
        ? `<a class="art-disc" href="${esc(discHref)}" target="_blank" rel="noopener noreferrer" title="${esc(t("story.discussion", "Open discussion"))}">${esc(outlet)} \u2197</a>`
        : esc(outlet);
      const authorPart = a.author ? ` · ${esc(a.author)}` : "";
      const relTime = a.published_date ? timeAgo(a.published_date) : "";
      const when = relTime ? ` · ${esc(relTime)}` : "";
      const isNew = (updated || showChanges) && sinceAt && (a.created_at || "") > sinceAt;
      return `<li class="article">
          <span class="art-outlet">${outletHtml}</span>
          <span class="art-link">${isNew ? `<span class="new-badge">new</span>` : ""}<a href="${esc(safeUrl(a.url))}" target="_blank" rel="noopener noreferrer">${esc(a.title)}</a></span>
          <span class="art-time">${esc(relTime)}</span>
          <div class="src">${outletHtml}${authorPart}${when}</div>
        </li>`;
    }).join("");
    const prioCode = (breaking || (m.urgency_level || 0) >= 8)
      ? "BREAKING"
      : ((m.urgency_level || 0) >= 6 ? "HIGH" : "");
    const wireQual = d.quality_score != null ? `Q ${Number(d.quality_score).toFixed(1)}` : "";
    const wireTagsInline = (d.tags || []).slice(0, 4).map((t) =>
      `<span class="wire-tag">${esc(t)}</span>`
    ).join("");
    const newCount = updated ? articles.filter((a) => (a.created_at || "") > (d.read_at || "")).length : 0;
    // Freshly-marked (this session) stories keep showing the delta until a
    // page reload / refresh replaces this state.
    const changes = showChanges
      ? `<div class="changes"><span class="changes-label">New since you read it</span><ul>${d.changes.map((c) => `<li>${esc(c)}</li>`).join("")}</ul></div>` : "";
    const relatedList = d.related || [];
    const RELATED_PREVIEW = 3;
    const related = relatedList.map((r, idx) =>
      `<li${idx >= RELATED_PREVIEW ? ' class="related-extra" hidden' : ""}><a href="/s/${Number(r.id)}" target="_blank" rel="noopener">${esc(r.headline)}</a></li>`).join("");
    const relatedExtraCount = Math.max(0, relatedList.length - RELATED_PREVIEW);
    const readTitle = { read: "Read — click to mark as unread", updated: "Updated since you read it — click to mark as read again" }[d.read]
      || "Mark as read";
    // Read stories start collapsed; only ones read during this visit stay open.
    if (d.read === "read" && !sessionReadIds.has(d.id)) openIds.delete(d.id);
    const open = openIds.has(d.id);
    const srcOpen = sourcesOpenIds.has(d.id);
    const fullSummary = d.summary || "";
    const statusLabel = m.status ? t(`story.status.${m.status}`, m.status) : "";
    const glanceStats = [
      d.quality_score != null ? `<span class="fact">${esc(t("story.quality", "Quality"))} <b class="${qualityClass(d.quality_score)}">${Number(d.quality_score).toFixed(1)}</b></span>` : "",
      srcCount > 1 ? `<span class="fact">${srcCount} ${esc(t("story.outlets", "outlets"))}</span>` : "",
    ].filter(Boolean).join("");
    const glanceTags = (d.tags || []).slice(0, 3).map((tg) => `<span>#${esc(tg)}</span>`).join("");

    this.className = [urgencyClass(m.urgency_level), breaking ? "breaking" : "", open ? "open" : "", srcOpen ? "src-open" : "",
      d.read === "read" ? "is-read" : "", updated ? "is-updated" : "", activeCardId === d.id ? "is-active" : ""].filter(Boolean).join(" ");
    this.innerHTML = `
      <button type="button" class="read-btn" data-icon="${updated ? "updated" : "check"}" aria-pressed="${d.read === "read"}" title="${readTitle}" aria-label="${readTitle}">
        ${updated ? ICON_UPDATED : ICON_CHECK}
      </button>
      <div class="card-body" role="button" tabindex="0" aria-expanded="${open}">
        <div class="kicker">
          ${prioCode ? `<span class="wire-only wire-prio">${prioCode}</span>` : ""}
          ${updated ? `<span class="badge-updated" title="Significant update since you marked it read">${esc(t("story.updatedSince", "Updated since you read"))}${newCount ? ` · +${newCount}` : ""}</span>` : ""}
          ${breaking ? `<span class="badge-breaking">${esc(t("story.breaking", "Breaking"))}</span>` : ""}
          ${d.match === "meaning" ? `<span class="badge-meaning" title="None of the search words appear — found by meaning">Related</span>` : ""}
          ${statusLabel && !breaking ? `<span class="kicker-status">${esc(statusLabel)}</span>` : ""}
          <span class="kicker-time" title="Last news ${esc(fmtUtc(d.news_at))}">${esc(timeAgo(d.news_at))}${wireQual ? `<span class="wire-only"> · ${esc(wireQual)}</span>` : ""}</span>
          ${location}
        </div>
        <div class="card-main">
          <h2 class="headline"><a class="headline-link" href="/s/${Number(d.id)}">${esc(d.headline)}</a></h2>
          ${changes}
          <p class="summary">${esc(fullSummary)}</p>
          ${wireTagsInline ? `<div class="wire-only wire-tags-inline">${wireTagsInline}</div>` : ""}
        </div>
      </div>
      ${(glanceStats || glanceTags) ? `<div class="card-glance" aria-hidden="true">${glanceStats ? `<div class="card-glance-stats">${glanceStats}</div>` : ""}${glanceTags ? `<div class="card-glance-tags">${glanceTags}</div>` : ""}</div>` : ""}
      <div class="collapse details"><div>
        <div class="tags">${tags || `<span class="muted">${esc(t("story.noTags", "no tags"))}</span>`}</div>
        <div class="facts">${factsHtml(d)}</div>
        ${inspectorHtml(d)}
        ${related ? `<div class="related"><span class="muted">${esc(t("story.related", "Related stories"))}</span><ul>${related}</ul>${relatedExtraCount ? `<button type="button" class="link related-more" data-more="${relatedExtraCount}">${esc(t("story.showMore", "+{n} more").replace("{n}", String(relatedExtraCount)))}</button>` : ""}</div>` : ""}
      </div></div>
      <div class="card-foot">
        <button type="button" class="src-toggle" aria-expanded="${srcOpen}" title="${srcCount} independent ${srcCount === 1 ? "outlet" : "outlets"} from ${feedCount} ${feedCount === 1 ? "feed" : "feeds"} — show all source articles">
          <span class="src-count"><span class="src-count-full">${srcCount} ${esc(srcCount === 1 ? t("story.source", "source") : t("story.sources", "sources"))} · ${articles.length} ${esc(articles.length === 1 ? t("story.article", "article") : t("story.articles", "articles"))}</span><span class="wire-only src-count-short">${articles.length}</span></span>
          <span class="src-names">${feedPreview}</span>
          <span class="chev" aria-hidden="true"></span>
        </button>
        <button type="button" class="icon-btn share-btn" title="Copy a public link to this story" aria-label="Share">${SVG_ICONS.link}</button>
        <div class="interaction">
          <button type="button" class="icon-btn fb${d.vote === "up" ? " active" : ""}" data-kind="up" aria-pressed="${d.vote === "up"}" title="More like this" aria-label="More like this">${SVG_ICONS.thumbsUp}</button>
          <button type="button" class="icon-btn fb${d.vote === "down" ? " active" : ""}" data-kind="down" aria-pressed="${d.vote === "down"}" title="Less like this" aria-label="Less like this">${SVG_ICONS.thumbsDown}</button>
          <button type="button" class="icon-btn watch-btn${storyWatchMap.has(d.id) ? " active" : ""}" aria-pressed="${storyWatchMap.has(d.id)}" title="${storyWatchMap.has(d.id) ? "Following this story — click to edit or unfollow" : "Follow this story or its topics for alerts"}" aria-label="Follow story">${SVG_ICONS.bell}</button>
          <button type="button" class="icon-btn chat-btn" title="Ask about this story">${SVG_ICONS.ask}</button>
        </div>
      </div>
      <div class="collapse sources"><div>
        <ol class="article-list">${articleRows}</ol>
      </div></div>`;

    const body = this.querySelector(".card-body");
    const relMoreBtn = this.querySelector(".related-more");
    if (relMoreBtn) {
      relMoreBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        const expanded = relMoreBtn.dataset.expanded === "1";
        this.querySelectorAll(".related-extra").forEach((li) => { li.hidden = expanded; });
        relMoreBtn.dataset.expanded = expanded ? "0" : "1";
        relMoreBtn.textContent = expanded
          ? t("story.showMore", "+{n} more").replace("{n}", relMoreBtn.dataset.more)
          : t("story.showLess", "Show less");
      });
    }
    const toggleDetails = () => {
      const openNow = toggleIn(openIds, d.id, this, "open");
      body.setAttribute("aria-expanded", openNow);
      if (openNow && window.trackEvent) window.trackEvent("story_expand", d.id);
      return openNow;
    };
    // Selecting text must not toggle the card. Clicking anywhere on the card
    // background (outside interactive controls) toggles it; opening an unread
    // or updated story also marks it read (signed in only).
    const onClick = () => {
      if (String(window.getSelection())) return;
      const wasOpen = this.classList.contains("open");
      const unread = Auth.state.authenticated && this._data.read !== "read"
        && (sessionReadIds.has(d.id) || kbReadIds.has(d.id));
      // An open unread card stays open: the click just marks it read.
      const openNow = unread && wasOpen ? true : toggleDetails();
      if (openNow) {
        setActiveCard(this);
        scrollStoryIntoFocus(this, wasOpen);
      } else if (activeCardId === d.id) {
        setActiveCard(null);
      }
      if (openNow && unread) this._toggleRead();
    };
    this._onCardClick = onClick;
    // The headline link opens the public story page only when the card is
    // already open; on a collapsed card it expands the story in place.
    this.querySelector(".headline-link").addEventListener("click", (e) => {
      e.stopPropagation();
      // Open card or Ctrl/Cmd/Shift-click (new tab/window): let it navigate.
      if (this.classList.contains("open") || e.ctrlKey || e.metaKey || e.shiftKey) {
        if (Auth.state.authenticated && this._data.read !== "read") this._toggleRead();
        return;
      }
      e.preventDefault();
      onClick(); // expands the collapsed card
    });
    body.addEventListener("keydown", (e) => {
      if (e.target !== body) return; // Enter on the headline link is a link click
      if (e.key === "Enter") { e.preventDefault(); onClick(); }
      // Space is the global "jump to next story" shortcut; let it bubble up.
    });
    const srcBtn = this.querySelector(".src-toggle");
    srcBtn.addEventListener("click", () => srcBtn.setAttribute("aria-expanded", toggleIn(sourcesOpenIds, d.id, this, "src-open")));
    this.querySelectorAll(".fb[data-kind]").forEach((b) => b.addEventListener("click", () => this._feedback(b.dataset.kind)));
    this.querySelector(".chat-btn").addEventListener("click", () => {
      if (window.trackEvent) window.trackEvent("chat_open", d.id);
      Chat.open(d.id, d.headline);
    });
    this.querySelector(".watch-btn").addEventListener("click", (e) => {
      e.stopPropagation();
      openWatchMenu(e.currentTarget, d);
    });
    this.querySelector(".share-btn").addEventListener("click", () => {
      if (window.trackEvent) window.trackEvent("story_share", d.id);
      copyLink(`/s/${d.id}`);
    });
    this.querySelector(".sources")?.addEventListener("click", (e) => {
      if (e.target.closest("a") && window.trackEvent) window.trackEvent("article_click", d.id);
    });
    this.querySelector(".read-btn").addEventListener("click", (e) => {
      e.stopPropagation();
      if (this._data.read !== "read" && activeCardId === d.id) setActiveCard(null);
      this._toggleRead();
    });
  }
}
customElements.define("story-card", StoryCard);

// --- tag popup menu: hover/click a tag → "add to my tag list" / filter ---
function tagClass(t) {
  if (!Auth.state.authenticated || !Auth.hasTagWeight(t)) return "tag";
  const w = Auth.tagWeight(t);
  return w <= -10 ? "tag tag-muted" : w < 0 ? "tag tag-neg" : "tag tag-weighted";
}

function tagLabel(t) {
  const has = Auth.state.authenticated && Auth.hasTagWeight(t);
  return `#${esc(t)}${has ? ` <span class="tag-w" title="Your weight">${esc(signed(Auth.tagWeight(t)))}</span>` : ""}`;
}

function tagButton(t) {
  // Signed in, the hover menu replaces the native title tooltip.
  const attr = Auth.state.authenticated ? `aria-haspopup="menu"` : `title="Filter by tag"`;
  return `<button type="button" class="${tagClass(t)}" data-tag="${esc(t)}" ${attr}>${tagLabel(t)}</button>`;
}

const tagMenuEl = document.createElement("div");
tagMenuEl.className = "tag-menu";
tagMenuEl.hidden = true;
tagMenuEl.setAttribute("role", "menu");
document.body.appendChild(tagMenuEl);
let tagMenuTag = null, tagMenuAnchor = null, tagMenuHoverTimer = 0, tagMenuCloseTimer = 0, tagMenuHoverOpenedAt = 0, tagMenuClosedAt = 0;

// One click sets the weight: -10 mutes the tag in “For you”, 10 = must see.
const TAG_PRESETS = [[-10, "Mute", "Hide stories with this tag from “For you”"], [-3, "-3", "Less of this"],
  [1, "+1", "A bit more"], [3, "+3", "More of this"], [10, "+10", "Must see"]];

function setTagWeight(tag, weight) {
  const had = Auth.hasTagWeight(tag);
  const prev = Auth.tagWeight(tag);
  return Auth.addTagWeight(tag, weight).then((ok) => {
    if (tagMenuTag === tag) tagMenuRender();
    refreshTagButtons();
    if (!ok) return Auth.toast("Saving the tag failed.");
    const what = weight === null ? `#${tag} removed from your tag list`
      : weight <= -10 ? `#${tag} muted in “For you”` : `#${tag} set to ${signed(weight)}`;
    Auth.toast(`${what} — the feed re-ranks on the next refresh.`, {
      label: "Undo",
      onClick: () => Auth.addTagWeight(tag, had ? prev : null).then(() => {
        if (tagMenuTag === tag) tagMenuRender();
        refreshTagButtons();
      }),
    });
  });
}

function tagMenuRender() {
  const tag = tagMenuTag;
  const inList = Auth.state.authenticated && Auth.hasTagWeight(tag);
  const w = Auth.tagWeight(tag);
  tagMenuEl.innerHTML = `
    <div class="tag-menu-head">#${esc(tag)} <span class="muted">${inList ? `· your weight ${esc(signed(w))}` : "· not on your tag list"}</span></div>
    <div class="tag-presets" role="group" aria-label="Weight for #${esc(tag)}">${TAG_PRESETS.map(([v, label, title]) =>
      `<button type="button" class="tag-preset${v < 0 ? " neg" : ""}${inList && w === v ? " active" : ""}" data-w="${v}" title="${esc(title)}" aria-pressed="${inList && w === v}">${label}</button>`).join("")}</div>
    <div class="tag-menu-row">
      <label>Exact <input type="number" id="tag-menu-weight" class="tag-weight-input" min="-10" max="10" step="1" value="${inList ? esc(w) : ""}" placeholder="0" aria-label="Exact weight" /></label>
      ${inList ? `<button type="button" class="link" id="tag-menu-remove">Remove</button>` : ""}
    </div>
    <button type="button" class="tag-menu-opt" id="tag-menu-filter">Filter feed by this tag</button>`;
  tagMenuEl.querySelectorAll(".tag-preset").forEach((b) => b.addEventListener("click", (e) => {
    e.stopPropagation();
    const v = Number(b.dataset.w);
    setTagWeight(tag, inList && w === v ? null : v); // clicking the active preset removes the tag
  }));
  const weight = tagMenuEl.querySelector("#tag-menu-weight");
  let pending = false;
  const commit = () => {
    const v = parseFloat(weight.value);
    if (pending || Number.isNaN(v)) return;
    const clamped = Math.max(-10, Math.min(10, v));
    if (inList && clamped === w) return;
    pending = true;
    setTagWeight(tag, clamped).finally(() => { pending = false; });
  };
  weight.addEventListener("click", (e) => e.stopPropagation());
  weight.addEventListener("change", commit);
  weight.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); commit(); }
  });
  tagMenuEl.querySelector("#tag-menu-remove")?.addEventListener("click", (e) => { e.stopPropagation(); setTagWeight(tag, null); });
  tagMenuEl.querySelector("#tag-menu-filter").addEventListener("click", (e) => { e.stopPropagation(); closeTagMenu(); setTag(tag); });
}

function openTagMenu(tag, anchor, fromHover = false) {
  clearTimeout(tagMenuHoverTimer);
  clearTimeout(tagMenuCloseTimer);
  if (fromHover) tagMenuHoverOpenedAt = Date.now();
  tagMenuAnchor = anchor;
  const host = anchor.closest("story-card") || document.body;
  if (tagMenuEl.parentNode !== host) host.appendChild(tagMenuEl);
  if (tagMenuTag !== tag) {
    tagMenuTag = tag;
    tagMenuRender();
  }
  const r = anchor.getBoundingClientRect();
  tagMenuEl.hidden = false;
  const w = tagMenuEl.offsetWidth, h = tagMenuEl.offsetHeight;
  const left = Math.max(8, Math.min(r.left, innerWidth - w - 8));
  const below = r.top - h - 6 < 4; // no room above → open below
  const top = below ? r.bottom + 6 : r.top - h - 6;
  tagMenuEl.style.left = left + "px";
  tagMenuEl.style.top = Math.max(4, Math.min(top, innerHeight - h - 4)) + "px";
}

function closeTagMenu() {
  clearTimeout(tagMenuCloseTimer);
  if (tagMenuTag !== null) tagMenuClosedAt = Date.now();
  tagMenuEl.hidden = true;
  if (tagMenuEl.parentNode !== document.body) document.body.appendChild(tagMenuEl);
  tagMenuTag = null;
  tagMenuAnchor = null;
  clearTimeout(tagMenuHoverTimer);
}

/* Delegated handlers — story-cards render tags dynamically, so there is no
 * per-button binding. Signed out: click filters directly (no personal list).
 * Signed in: mouse pointer-over opens after 400 ms, or instantly while a menu is
 * open / just closed ("warm"). Leaves of the tag/menu (CSS hit-area
 * bridges extend past the visible gap) close it after a 50 ms micro-timer
 * that lets the pointerover on the menu cancel the close. touch or click
 * toggles immediately. */
document.addEventListener("click", (e) => {
  const btn = e.target.closest?.(".tag");
  if (btn) {
    if (!Auth.state.authenticated) { setTag(btn.dataset.tag); return; }
    if (tagMenuTag === btn.dataset.tag && Date.now() - tagMenuHoverOpenedAt >= 600) closeTagMenu();
    else openTagMenu(btn.dataset.tag, btn, false);
    return;
  }
  if (!tagMenuEl.hidden && !tagMenuEl.contains(e.target)) closeTagMenu();
});
document.addEventListener("pointerdown", (e) => {
  if (e.target.closest?.(".read-btn")) return;
  const card = e.target.closest?.("story-card");
  if (card) setActiveCard(card);
  else if (!e.target.closest?.(".tag-menu, #chat-popup, #chat-bubbles")) setActiveCard(null);
});
document.addEventListener("pointerover", (e) => {
  if (e.pointerType !== "mouse") return; // touch = tap-toggle via click only
  if (tagMenuEl.contains(e.target)) { clearTimeout(tagMenuCloseTimer); return; }
  const btn = e.target.closest?.(".tag");
  if (!btn || !Auth.state.authenticated) return;
  clearTimeout(tagMenuCloseTimer);
  clearTimeout(tagMenuHoverTimer);
  if (tagMenuAnchor === btn) return;
  const warm = tagMenuTag !== null || Date.now() - tagMenuClosedAt < 300;
  if (warm) openTagMenu(btn.dataset.tag, btn, true);
  // Re-check on fire: the pointer may have left or the card re-rendered meanwhile.
  else tagMenuHoverTimer = setTimeout(() => { if (btn.matches(":hover")) openTagMenu(btn.dataset.tag, btn, true); }, 400);
});
document.addEventListener("pointerout", (e) => {
  if (e.pointerType !== "mouse") return;
  const from = e.target.closest?.(".tag, .tag-menu");
  if (!from || from.contains(e.relatedTarget)) return; // still inside the same tag/menu
  clearTimeout(tagMenuHoverTimer);
  if (tagMenuTag === null || tagMenuEl.contains(document.activeElement)) return;
  // 50 ms micro-timer: the browser needs a couple of frames for the
  // pointerover on the menu (or its CSS hit-area bridge) to cancel the
  // pending close. The delay is imperceptible to the user.
  tagMenuCloseTimer = setTimeout(closeTagMenu, 50);
});
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeTagMenu(); });
document.addEventListener("scroll", () => { if (!tagMenuEl.hidden) closeTagMenu(); }, { passive: true });

/* Re-render the weighted state of every open card's tag buttons. */
function refreshTagButtons() {
  document.querySelectorAll("story-card .tag").forEach((b) => {
    const tag = b.dataset.tag;
    b.className = tagClass(tag);
    b.innerHTML = tagLabel(tag);
  });
}
Auth.onTagWeights(refreshTagButtons);

// --- feed ------------------------------------------------------------------
function showFeedSkeleton(count = 4) {
  feedEl.setAttribute("aria-busy", "true");
  feedEl.innerHTML = Array.from({ length: count }, () =>
    `<div class="skel-card" aria-hidden="true">`
    + `<div class="skel-line skel-kicker"></div>`
    + `<div class="skel-line skel-title"></div>`
    + `<div class="skel-line skel-body"></div>`
    + `<div class="skel-line skel-body short"></div>`
    + `</div>`
  ).join("");
  moreBtn.hidden = true;
}

function renderFeed() {
  if (!tagMenuEl.hidden) closeTagMenu();
  feedEl.removeAttribute("aria-busy");
  feedEl.replaceChildren();
  const slice = state.stories.slice(0, state.shown);
  if (!slice.length) {
    const msg = state.query || state.tag ? "No stories match the filter."
      : state.scope === "archive" ? "The archive is empty." : "No stories yet — the worker is still ingesting.";
    feedEl.innerHTML = `<div class="empty">${esc(msg)}</div>`;
  }
  for (const s of slice) {
    const el = document.createElement("story-card");
    el.story = s;
    feedEl.appendChild(el);
  }
  moreBtn.hidden = state.shown >= state.total || state.exhausted;
  renderChips();
  updateStatus();
}

function renderChips() {
  chipsEl.hidden = !state.tag;
  chipsEl.innerHTML = state.tag
    ? `<span class="pill chip">#${esc(state.tag)} <button type="button" aria-label="Clear tag filter">×</button></span>` : "";
  chipsEl.querySelector("button")?.addEventListener("click", () => setTag(""));
}

function updateStatus() {
  const parts = [`${Math.min(state.shown, state.stories.length)}/${state.total} ${state.scope === "archive" ? "archived" : "stories"}`];
  if (state.hiddenRead) parts.push(`${state.hiddenRead} read hidden`);
  if (state.pending) parts.push(`${state.pending} queued`);
  statusEl.textContent = parts.join(" · ");
  statusEl.title = statusEl.textContent;
}

function storiesUrl(limit) {
  const p = new URLSearchParams({ limit: String(limit) });
  const view = Auth.state.authenticated ? state.view : "default";
  p.set("view", view);
  if (state.scope === "archive") p.set("archived", "true");
  if (state.query) p.set("q", state.query);
  if (state.tag) p.set("tag", state.tag);
  if (state.scope === "active" && view === "personal" && !state.showRead && !state.query) {
    p.set("hide_read", "true");
    if (sessionReadIds.size) p.set("keep", [...sessionReadIds].join(","));
  }
  if (typeof I18n !== "undefined") {
    const mode = I18n.getMode();
    if (mode && mode !== "mix") p.set("lang", mode);
  }
  return `/api/stories?${p}`;
}

window.addEventListener("nc:langchange", () => { reload(); loadWatches(); });

let storiesReqSeq = 0;

async function fetchStories(limit) {
  const seq = ++storiesReqSeq;
  await flushMarks(); // the list below then already reflects clicks made offline
  const res = await fetch(storiesUrl(limit));
  if (!res.ok || seq !== storiesReqSeq) return false;
  const data = await res.json();
  if (seq !== storiesReqSeq) return false;
  overlayPendingMarks(data.stories);
  for (const s of data.stories) {
    if (s.changes?.length) {
      sessionChanges.set(s.id, { changes: s.changes, read_at: s.read_at });
    } else if (sessionReadIds.has(s.id) && sessionChanges.has(s.id)) {
      const saved = sessionChanges.get(s.id);
      s.changes = saved.changes;
      s.prev_read_at = saved.read_at;
    }
  }
  Object.assign(state, {
    stories: data.stories, total: data.count, pending: data.pending, hiddenRead: data.hidden_read || 0,
    activeDays: data.active_days,
    exhausted: data.stories.length < limit, // signed out, the server caps the list
    newestAt: data.latest || data.stories.reduce((m, s) => (s.news_at > m ? s.news_at : m), ""),
  });
  newBtn.hidden = true;
  return true;
}

// Background check (cheap: no ranking): offer a reload when stories got news since the page loaded.
async function poll() {
  if (document.hidden) return;
  await flushMarks();
  if (state.loading || !state.newestAt || state.scope === "archive") return;
  lastPoll = Date.now();
  const since = state.newestAt;
  let data;
  try {
    const res = await fetch(`/api/stories/pulse?since=${encodeURIComponent(since)}`);
    if (!res.ok) return;
    data = await res.json();
  } catch {
    return;
  }
  if (state.loading || newBtn.disabled || since !== state.newestAt) return; // reloaded meanwhile
  state.pending = data.pending;
  updateStatus();
  if (data.new > 0) {
    newBtn.textContent = data.new === 1
      ? _t("feed.newUpdateOne", "↑ 1 new update")
      : _t("feed.newUpdateMany", "↑ {n} new updates").replace("{n}", String(data.new));
    newBtn.hidden = false;
  } else {
    newBtn.hidden = true;
  }
}

// A reload requested while a request runs (e.g. typing during a slow search) follows it.
let reloadQueued = false;

async function loadMore() {
  if (state.loading) return;
  state.loading = true;
  moreBtn.disabled = true;
  try {
    if (await fetchStories(state.shown + PAGE)) {
      state.shown = Math.min(state.shown + PAGE, state.total);
      renderFeed();
    }
  } finally {
    state.loading = false;
    moreBtn.disabled = false;
    if (reloadQueued) reload();
  }
}

function reload() {
  reloadQueued = state.loading;
  if (reloadQueued) return;
  state.shown = 0;
  state.loadedAt = Date.now();
  checkStale();
  showFeedSkeleton(4);
  return loadMore();
}

// Keeps the visible window instead of jumping back to page 1.
async function refreshFeed() {
  const keep = Math.max(state.shown, PAGE);
  if (await fetchStories(keep)) {
    state.shown = Math.min(keep, state.total);
    renderFeed();
  }
}

function setTag(tag) {
  state.tag = tag;
  reload();
}

function syncShowReadBtn() {
  const forceShow = state.scope === "archive" || state.view === "default";
  showReadBtn.disabled = forceShow;
  showReadBtn.setAttribute("aria-pressed", forceShow || state.showRead);
}

function setScope(scope) {
  state.scope = scope;
  for (const [k, b] of Object.entries(scopeBtns)) b.classList.toggle("active", k === scope);
  syncShowReadBtn();
  scopeBtns.archive.title = state.activeDays ? `Stories without updates for ${state.activeDays}+ days` : "";
  reload();
}

let searchTimer;
searchEl.addEventListener("input", () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    state.query = searchEl.value.trim();
    reload();
  }, 300);
});
scopeBtns.active.addEventListener("click", () => setScope("active"));
scopeBtns.archive.addEventListener("click", () => setScope("archive"));
function setView(view) {
  state.view = view;
  localStorage.setItem("view", view);
  for (const [k, b] of Object.entries(viewBtns)) {
    b.classList.toggle("active", k === view);
    b.setAttribute("aria-pressed", k === view);
  }
  syncShowReadBtn();
}
for (const [k, b] of Object.entries(viewBtns)) b.addEventListener("click", () => { setView(k); reload(); loadHeadsUp(); });
setView(state.view);
showReadBtn.addEventListener("click", () => {
  state.showRead = !state.showRead;
  localStorage.setItem("showRead", state.showRead ? "1" : "0");
  showReadBtn.setAttribute("aria-pressed", state.showRead);
  reload();
});
moreBtn.addEventListener("click", () => loadMore());

const headsBox = headsEl.closest(".heads-up");
const regenBriefBtn = document.getElementById("regen-brief");

function fmtBriefMeta(d) {
  if (d.generating) return "(updating…)";
  if (!d.generated_at) return "";
  const t = parseUtc(d.generated_at);
  if (isNaN(t)) return "";
  const clock = new Date(t).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  return `${clock} · ${timeAgo(d.generated_at)}`;
}

function syncRegenBtn() {
  if (!regenBriefBtn) return;
  const view = Auth.state.authenticated ? state.view : "default";
  const canRegen = Auth.state.authenticated && (view === "personal" || Auth.state.user?.is_admin);
  regenBriefBtn.hidden = !canRegen;
}

function applyHeadsState(d) {
  setHeads(d.text);
  headsStateEl.textContent = fmtBriefMeta(d);
  headsStateEl.title = d.generated_at ? `Generated ${fmtUtc(d.generated_at)}` : "";
  headsBox.classList.toggle("updating", !!d.generating);
  const isStale = !!d.stale && !d.generating;
  headsBox.classList.toggle("stale", isStale);
  if (!isStale) headsBox.classList.remove("expanded");
  syncRegenBtn();
  if (regenBriefBtn) {
    regenBriefBtn.disabled = !!d.generating;
    regenBriefBtn.classList.toggle("busy", !!d.generating);
  }
  if (d.generating) headsTimer = setTimeout(loadHeadsUp, 3000);
}

async function loadHeadsUp() {
  clearTimeout(headsTimer);
  syncRegenBtn();
  const view = Auth.state.authenticated ? state.view : "default";
  try {
    const d = await (await fetch(`/api/heads-up?view=${view}`)).json();
    if ((Auth.state.authenticated ? state.view : "default") !== view) return; // toggled meanwhile
    applyHeadsState(d);
  } catch {
    headsEl.textContent = _t("feed.headsUnavailable", "(heads-up unavailable)");
    headsStateEl.textContent = "";
  }
}

headsBox.addEventListener("click", (e) => {
  if (e.target.closest("button, a")) return;
  if (headsBox.classList.contains("stale")) headsBox.classList.toggle("expanded");
});

regenBriefBtn?.addEventListener("click", async () => {
  clearTimeout(headsTimer);
  const view = Auth.state.authenticated ? state.view : "default";
  regenBriefBtn.disabled = true;
  regenBriefBtn.classList.add("busy");
  try {
    const res = await fetch(`/api/heads-up/refresh?view=${view}`, { method: "POST" });
    if (Auth.unauth(res)) return;
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      const msg = typeof body.detail === "string" ? body.detail : `Brief refresh failed (${res.status})`;
      return Auth.toast(msg);
    }
    applyHeadsState(await res.json());
  } catch {
    Auth.toast("Brief refresh failed.");
  } finally {
    if (!headsBox.classList.contains("updating")) {
      regenBriefBtn.disabled = false;
      regenBriefBtn.classList.remove("busy");
    }
  }
});

// A new brief fades in instead of jumping.
function setHeads(text) {
  if (headsEl.textContent === text) return;
  if (!headsEl.dataset.loaded) {
    headsEl.dataset.loaded = "1";
    headsEl.textContent = text;
    return;
  }
  headsEl.classList.add("swap");
  setTimeout(() => {
    headsEl.textContent = text;
    headsEl.classList.remove("swap");
  }, 250);
}

// --- manual refresh once the content is stale ------------------------------
function checkStale() {
  const mins = Math.floor((Date.now() - state.loadedAt) / 60000);
  const stale = state.loadedAt && Date.now() - state.loadedAt >= STALE_MS;
  refreshBtn.hidden = !stale && !refreshBtn.disabled;
  if (stale) refreshBtn.title = `Stories loaded ${mins} min ago — reload stories and the brief`;
}

async function refreshAll() {
  refreshBtn.disabled = true;
  refreshBtn.classList.add("busy");
  sessionReadIds.clear();
  sessionChanges.clear();
  setActiveCard(null);
  try {
    await Promise.all([refreshFeed(), loadHeadsUp(), loadWatches()]);
    state.loadedAt = Date.now();
  } finally {
    refreshBtn.disabled = false;
    refreshBtn.classList.remove("busy");
    checkStale();
  }
}

refreshBtn.addEventListener("click", refreshAll);
newBtn.addEventListener("click", async () => {
  if (newBtn.disabled) return;
  newBtn.disabled = true;
  newBtn.classList.add("busy");
  newBtn.textContent = _t("feed.loadingUpdates", "Loading updates…");
  feedEl.classList.add("reloading");
  refreshBtn.disabled = true;
  refreshBtn.classList.add("busy");
  sessionReadIds.clear();
  sessionChanges.clear();
  setActiveCard(null);
  const bgTasks = Promise.allSettled([loadHeadsUp(), loadWatches()]);
  try {
    await refreshFeed();
    state.loadedAt = Date.now();
  } finally {
    feedEl.classList.remove("reloading");
    newBtn.classList.remove("busy");
    newBtn.disabled = false;
    newBtn.hidden = true;
    window.scrollTo({ top: 0, behavior: "smooth" });
    bgTasks.finally(() => {
      refreshBtn.disabled = false;
      refreshBtn.classList.remove("busy");
      checkStale();
    });
  }
});
document.getElementById("share-brief").addEventListener("click", async () => {
  const view = Auth.state.authenticated ? state.view : "default";
  const res = await fetch("/api/share", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ kind: "brief", view }),
  });
  if (Auth.unauth(res)) return;
  if (!res.ok) return Auth.toast("No brief to share yet.");
  copyLink((await res.json()).url);
});
setInterval(() => { if (!document.hidden) checkStale(); }, 30000);
window.addEventListener("online", () => flushMarks());
document.addEventListener("visibilitychange", () => {
  if (document.hidden) return;
  flushMarks();
  checkStale();
  if (Date.now() - lastPoll >= POLL_MS) poll();
});

// --- Watches & Active Alerts (banner on top of stories + Follow popover) ---
// WATCH_PRESETS is defined in common.js.
const storyWatchMap = new Map(); // story_id -> watch object
let activeAlerts = [];
const watchAlertsBannerEl = document.getElementById("watch-alerts-banner");

async function loadWatches() {
  if (!Auth.state.authenticated) {
    storyWatchMap.clear();
    activeAlerts = [];
    renderAlertsBanner();
    return;
  }
  try {
    const lang = typeof I18n !== "undefined" ? I18n.getMode() : "";
    const qs = lang && lang !== "mix" ? `&lang=${encodeURIComponent(lang)}` : "";
    const res = await fetch(`/api/watches?limit=50${qs}`);
    if (!res.ok) return;
    const d = await res.json();
    storyWatchMap.clear();
    for (const w of d.watches || []) {
      if (w.kind === "story" && w.story_id != null && w.enabled) {
        storyWatchMap.set(Number(w.story_id), w);
      }
    }
    activeAlerts = (d.alerts || []).filter((a) => !a.seen);
    renderAlertsBanner();
    syncWatchButtons();
  } catch { /* ignore transient network issues */ }
}

function syncWatchButtons() {
  document.querySelectorAll("story-card").forEach((card) => {
    const btn = card.querySelector(".watch-btn");
    const sid = card._data?.id;
    if (!btn || sid == null) return;
    const on = storyWatchMap.has(sid);
    btn.classList.toggle("active", on);
    btn.setAttribute("aria-pressed", String(on));
    btn.title = on ? "Following this story — click to edit or unfollow" : "Follow this story or its topics for alerts";
  });
}

function renderAlertsBanner() {
  if (typeof setUnreadAlertsBadge === "function") {
    setUnreadAlertsBadge(Auth.state.authenticated ? activeAlerts.length : 0);
  }
  if (!watchAlertsBannerEl) return;
  if (!Auth.state.authenticated || !activeAlerts.length) {
    watchAlertsBannerEl.hidden = true;
    watchAlertsBannerEl.innerHTML = "";
    return;
  }
  const _t = (k, fb) => (typeof I18n !== "undefined" ? I18n.t(k, fb) : fb);
  watchAlertsBannerEl.hidden = false;
  watchAlertsBannerEl.innerHTML = `
    <div class="watch-alerts-head">
      <span class="watch-alerts-title">${esc(_t("watch.activeAlerts", "Active Alerts"))} <span class="exp-badge">${activeAlerts.length}</span></span>
      <div class="watch-alerts-actions">
        <a href="/settings#alerts" class="link">${esc(_t("watch.allAlerts", "All alerts →"))}</a>
        <a href="/settings#watches" class="link">${esc(_t("watch.manageWatches", "Manage watches"))}</a>
        <button type="button" class="link" id="dismiss-all-alerts">${esc(_t("watch.dismissAll", "Dismiss all"))}</button>
      </div>
    </div>
    <div class="watch-alerts-list">
      ${activeAlerts.slice(0, 6).map((a) => {
        const badge = a.watch_entity ? esc(a.watch_entity) : (a.watch_kind === "story" ? "Story" : "Alert");
        const href = a.story_id ? `/s/${Number(a.story_id)}` : "/settings#alerts";
        return `<div class="watch-alert-row" data-alert-id="${Number(a.id)}">
          <span class="cat-badge">${badge}</span>
          <div class="watch-alert-main">
            <a href="${href}" class="watch-alert-headline">${esc(a.headline)}</a>
            <span class="watch-alert-reason muted">${esc(a.reason || "")} · ${esc(timeAgo(a.created_at))}</span>
          </div>
          <button type="button" class="icon-btn watch-alert-dismiss" title="Dismiss alert" aria-label="Dismiss alert">\u00d7</button>
        </div>`;
      }).join("")}
    </div>`;

  watchAlertsBannerEl.querySelector("#dismiss-all-alerts").onclick = async () => {
    const res = await fetch("/api/watches/alerts/seen", { method: "POST" });
    if (res.ok) {
      activeAlerts = [];
      renderAlertsBanner();
    }
  };
  watchAlertsBannerEl.querySelectorAll(".watch-alert-dismiss").forEach((btn) => {
    btn.onclick = async () => {
      const row = btn.closest("[data-alert-id]");
      const id = Number(row.dataset.alertId);
      const res = await fetch(`/api/watches/alerts/${id}/seen`, { method: "POST" });
      if (res.ok) {
        activeAlerts = activeAlerts.filter((a) => a.id !== id);
        renderAlertsBanner();
      }
    };
  });
}

const watchMenuEl = document.createElement("div");
watchMenuEl.className = "tag-menu watch-menu";
watchMenuEl.hidden = true;
document.body.appendChild(watchMenuEl);

function closeWatchMenu() { watchMenuEl.hidden = true; }

function openWatchMenu(anchor, story) {
  if (!Auth.state.authenticated) return;
  const existing = storyWatchMap.get(story.id) || null;
  const entities = (story.entities || []).slice(0, 6);
  let scopeKind = "story";
  let scopeEntity = "";

  const isAdmin = !!Auth.state.user?.is_admin;
  const matchedPreset = existing
    ? (WATCH_PRESETS.find(([, , cond]) => cond && cond === (existing.condition || ""))?.[0]
       || (existing.condition ? "custom" : "major"))
    : "major";

  const _t = (k, fb) => (typeof I18n !== "undefined" ? I18n.t(k, fb) : fb);
  watchMenuEl.innerHTML = `
    <div class="tag-menu-head">${esc(existing ? _t("watch.following", "Following this story") : _t("watch.followForAlerts", "Follow for alerts"))}</div>
    ${!existing && entities.length ? `
      <div class="watch-scope-chips" role="group" aria-label="Follow scope">
        <button type="button" class="pill active" data-scope="story">${esc(_t("watch.thisStory", "This story"))}</button>
        ${entities.map((ent) => `<button type="button" class="pill" data-scope="entity" data-entity="${esc(ent)}">${esc(ent)}</button>`).join("")}
      </div>` : ""}
    <label class="watch-field"><span>${esc(_t("watch.alertTrigger", "Alert trigger"))}</span>
      <select id="wm-preset">
        ${WATCH_PRESETS.map(([id, lbl]) => `<option value="${esc(id)}"${id === matchedPreset ? " selected" : ""}>${esc(lbl)}</option>`).join("")}
      </select>
    </label>
    <label class="watch-field"><span>${esc(_t("watch.specificContext", "Specific context"))} <span class="muted">${esc(_t("watch.optional", "(optional)"))}</span></span>
      <input type="text" id="wm-cond" maxlength="300" value="${esc(existing?.condition || "")}" placeholder="e.g. Notify on v2.0 release or breaking change" />
    </label>
    <div class="watch-row-inline">
      <label class="watch-field"><span>${esc(_t("watch.sensitivity", "Sensitivity"))}</span>
        <select id="wm-sig">
          <option value="3"${(existing?.min_sig ?? 3) === 3 ? " selected" : ""}>${esc(_t("watch.major", "Major (3)"))}</option>
          <option value="2"${(existing?.min_sig ?? 3) === 2 ? " selected" : ""}>${esc(_t("watch.material", "Material (2)"))}</option>
          <option value="1"${(existing?.min_sig ?? 3) === 1 ? " selected" : ""}>${esc(_t("watch.any", "Any (1)"))}</option>
        </select>
      </label>
      ${isAdmin ? `<label class="check watch-ntfy"><input type="checkbox" id="wm-notify"${existing?.notify ? " checked" : ""} /> Push via ntfy</label>` : ""}
    </div>
    <div class="watch-menu-actions">
      ${existing ? `<button type="button" class="btn danger" id="wm-unfollow">${esc(_t("watch.unfollow", "Unfollow"))}</button>` : `<a href="/settings#watches" class="link">${esc(_t("watch.manageAll", "Manage all"))}</a>`}
      <button type="button" class="btn primary" id="wm-save">${esc(existing ? _t("watch.save", "Save") : _t("watch.follow", "Follow"))}</button>
    </div>`;

  const presetEl = watchMenuEl.querySelector("#wm-preset");
  const condEl = watchMenuEl.querySelector("#wm-cond");
  const sigEl = watchMenuEl.querySelector("#wm-sig");
  const notifyEl = watchMenuEl.querySelector("#wm-notify");

  watchMenuEl.querySelectorAll("[data-scope]").forEach((btn) => {
    btn.onclick = () => {
      watchMenuEl.querySelectorAll("[data-scope]").forEach((b) => b.classList.toggle("active", b === btn));
      scopeKind = btn.dataset.scope;
      scopeEntity = btn.dataset.entity || "";
    };
  });

  presetEl.onchange = () => {
    const p = WATCH_PRESETS.find(([id]) => id === presetEl.value);
    if (!p) return;
    if (p[0] === "custom") {
      condEl.focus();
    } else {
      condEl.value = p[2];
      sigEl.value = String(p[3]);
      if (notifyEl) notifyEl.checked = !!p[4];
    }
  };

  const unfollowBtn = watchMenuEl.querySelector("#wm-unfollow");
  if (unfollowBtn && existing) {
    unfollowBtn.onclick = async () => {
      try {
        const res = await fetch(`/api/watches/${existing.id}`, { method: "DELETE" });
        if (!res.ok) return Auth.toast(`Could not unfollow (${res.status}).`);
        storyWatchMap.delete(story.id);
        syncWatchButtons();
        closeWatchMenu();
        Auth.toast("Unfollowed story.");
      } catch {
        Auth.toast("Network error while unfollowing.");
      }
    };
  }

  watchMenuEl.querySelector("#wm-save").onclick = async () => {
    const cond = condEl.value.trim();
    const minSig = Number(sigEl.value) || 2;
    const hasNotify = !!notifyEl;
    const notify = hasNotify ? notifyEl.checked : false;
    if (existing) {
      const patchBody = { condition: cond, min_sig: minSig };
      if (hasNotify) patchBody.notify = notify;
      const res = await fetch(`/api/watches/${existing.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patchBody),
      });
      if (!res.ok) return Auth.toast("Could not update watch.");
      const updated = await res.json();
      storyWatchMap.set(story.id, updated);
      closeWatchMenu();
      Auth.toast("Watch updated.");
      return;
    }
    const payload = scopeKind === "entity"
      ? { kind: "entity", entity: scopeEntity, condition: cond, min_sig: minSig, notify }
      : { kind: "story", story_id: story.id, condition: cond, min_sig: minSig, notify };
    const res = await fetch("/api/watches", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      return Auth.toast(err.detail || "Could not create watch.");
    }
    const created = await res.json();
    if (created.kind === "story") {
      storyWatchMap.set(story.id, created);
      syncWatchButtons();
    }
    closeWatchMenu();
    showUndoToast(
      created.kind === "entity" ? `Watching "${created.entity}".` : "Following story.",
      async () => {
        await fetch(`/api/watches/${created.id}`, { method: "DELETE" });
        if (created.kind === "story") {
          storyWatchMap.delete(story.id);
          syncWatchButtons();
        }
      },
    );
  };

  watchMenuEl.hidden = false;
  const r = anchor.getBoundingClientRect();
  const mw = watchMenuEl.offsetWidth || 300;
  const mh = watchMenuEl.offsetHeight || 220;
  const left = Math.max(8, Math.min(window.innerWidth - mw - 8, r.right - mw));
  const top = (r.bottom + mh + 12 > window.innerHeight) ? Math.max(8, r.top - mh - 6) : r.bottom + 6;
  watchMenuEl.style.left = `${left}px`;
  watchMenuEl.style.top = `${top}px`;
}

document.addEventListener("click", (e) => {
  if (!watchMenuEl.hidden && !watchMenuEl.contains(e.target) && !e.target.closest(".watch-btn")) closeWatchMenu();
});
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !watchMenuEl.hidden) closeWatchMenu(); });

// --- Keyboard shortcuts on Stories feed (j/k, Space = next story, Enter = expand, m, s, c, w, /, ?) ---
let kbIdx = -1;
// Stories the user reached by keyboard (Space / j): expanding them marks them
// read, exactly like clicking the next story with the mouse.
const kbReadIds = new Set();

function _kbCards() {
  return [...document.querySelectorAll("#feed story-card")];
}

function _kbSelect(idx) {
  const cards = _kbCards();
  document.querySelectorAll("#feed story-card.kb-selected").forEach((c) => c.classList.remove("kb-selected"));
  if (!cards.length || idx < 0) {
    kbIdx = -1;
    return null;
  }
  kbIdx = Math.max(0, Math.min(cards.length - 1, idx));
  const card = cards[kbIdx];
  card.classList.add("kb-selected");
  kbReadIds.add(card._data?.id);
  card.scrollIntoView({ block: "nearest", behavior: "smooth" });
  return card;
}

function _openKbHelpModal() {
  const existing = document.getElementById("kb-help-modal");
  if (existing) { existing.remove(); return; }
  const overlay = document.createElement("div");
  overlay.id = "kb-help-modal";
  overlay.className = "modal-overlay";
  overlay.innerHTML = `
    <div class="login-panel kb-help-panel" role="dialog" aria-modal="true" aria-labelledby="kb-help-title">
      <div class="kb-help-head">
        <h2 id="kb-help-title">Keyboard Shortcuts</h2>
        <button type="button" class="btn" id="kb-help-close">Close</button>
      </div>
      <div class="kb-grid">
        <div class="kb-row"><span class="kb-keys"><kbd>j</kbd> / <kbd>k</kbd></span><span>Move to next / previous story</span></div>
        <div class="kb-row"><span class="kb-keys"><kbd>Space</kbd></span><span>Jump to next story &amp; expand it</span></div>
        <div class="kb-row"><span class="kb-keys"><kbd>Enter</kbd></span><span>Expand story &amp; mark as read</span></div>
        <div class="kb-row"><span class="kb-keys"><kbd>m</kbd></span><span>Toggle read / unread</span></div>
        <div class="kb-row"><span class="kb-keys"><kbd>s</kbd></span><span>Toggle source articles list</span></div>
        <div class="kb-row"><span class="kb-keys"><kbd>c</kbd></span><span>Open story chat</span></div>
        <div class="kb-row"><span class="kb-keys"><kbd>w</kbd></span><span>Open Follow / Watch alert popover</span></div>
        <div class="kb-row"><span class="kb-keys"><kbd>/</kbd></span><span>Focus search box</span></div>
        <div class="kb-row"><span class="kb-keys"><kbd>?</kbd></span><span>Show or hide this shortcuts help</span></div>
      </div>
      <p class="hint">Shortcuts are also documented in <a href="/settings#profile">Settings → Profile</a>.</p>
    </div>`;
  document.body.appendChild(overlay);
  const close = () => overlay.remove();
  overlay.querySelector("#kb-help-close").onclick = close;
  overlay.addEventListener("click", (ev) => { if (ev.target === overlay) close(); });
}

document.addEventListener("keydown", (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const tag = (e.target?.tagName || "").toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || e.target?.isContentEditable) return;
  if (e.key === "Escape") {
    const help = document.getElementById("kb-help-modal");
    if (help) { help.remove(); return; }
    if (kbIdx >= 0) _kbSelect(-1);
    return;
  }
  if (document.querySelector(".modal-overlay, #login-modal, #chat-popup") || !watchMenuEl.hidden || !tagMenuEl.hidden || document.querySelector(".chat-overlay:not([hidden])")) {
    if (e.key === "?" && document.getElementById("kb-help-modal")) {
      e.preventDefault();
      document.getElementById("kb-help-modal").remove();
    }
    return;
  }
  const sc = typeof getShortcuts === "function" ? getShortcuts() : { next: "j", prev: "k", open: "Enter", open_alt: "Space", read: "m", sources: "s", chat: "c", watch: "w", search: "/" };
  const keyName = e.key === " " ? "Space" : e.key;
  // Space (open_alt) now jumps to the next story and expands it, like clicking
  // the next story with the mouse.
  if (keyName === sc.open_alt) {
    e.preventDefault();
    _kbSelect(kbIdx < 0 ? 0 : kbIdx + 1);
    _kbCards()[kbIdx]?._onCardClick?.();
    return;
  }
  if (keyName === "?") {
    e.preventDefault();
    _openKbHelpModal();
    return;
  }
  if (keyName === sc.search) {
    const s = document.getElementById("search");
    if (s) { e.preventDefault(); s.focus(); s.select(); }
    return;
  }
  if (keyName === sc.next) {
    e.preventDefault();
    _kbSelect(kbIdx < 0 ? 0 : kbIdx + 1);
    return;
  }
  if (keyName === sc.prev) {
    e.preventDefault();
    _kbSelect(kbIdx <= 0 ? 0 : kbIdx - 1);
    return;
  }
  const card = kbIdx >= 0 ? _kbCards()[kbIdx] : null;
  if (!card) return;
  if (keyName === sc.open || keyName === sc.open_alt) {
    e.preventDefault();
    card._onCardClick?.();
  } else if (keyName === sc.read && Auth.state.authenticated) {
    e.preventDefault();
    card.querySelector(".read-btn")?.click();
  } else if (keyName === sc.sources) {
    e.preventDefault();
    card.querySelector(".src-toggle")?.click();
  } else if (keyName === sc.chat && Auth.state.authenticated) {
    e.preventDefault();
    card.querySelector(".chat-btn")?.click();
  } else if (keyName === sc.watch && Auth.state.authenticated) {
    e.preventDefault();
    card.querySelector(".watch-btn")?.click();
  }
});

(async function boot() {
  await Auth.init();
  Auth.onChange(() => { reload(); loadHeadsUp(); loadWatches(); }); // sign-in/out or saved preferences
  loadHeadsUp();
  loadWatches();
  await reload();
  lastPoll = Date.now();
  setInterval(poll, POLL_MS);
})();
