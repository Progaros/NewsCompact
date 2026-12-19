/* Podcasts page (/podcasts):
 * - Signed-in users: generate episodes, manage personal & public episodes, private + public RSS.
 * - Signed-out visitors: public podcast page showing ONLY ready "For everyone" episodes + public RSS.
 * - Custom interactive podcast player with chapter timeline markers, skip -15/+30s, speed cycle, and
 *   structured dialogue transcript viewer. */

const statusEl = document.getElementById("podcast-status");
const publicBanner = document.getElementById("public-banner");
const publicRssCopyTop = document.getElementById("public-rss-copy");
const builderEl = document.getElementById("podcast-builder");
const ttsStatusEl = document.getElementById("tts-status");
const ttsHintEl = document.getElementById("tts-hint");
const formEl = document.getElementById("podcast-form");
const durGroup = document.getElementById("dur-presets");
const minutesEl = document.getElementById("pod-minutes");
const langEl = document.getElementById("pod-lang");
const styleEl = document.getElementById("pod-style");
const daypartEl = document.getElementById("pod-daypart");
const formatEl = document.getElementById("pod-format");
const viewEl = document.getElementById("pod-view");
const storiesEl = document.getElementById("pod-stories");
const notifyWrap = document.getElementById("notify-wrap");
const notifyEl = document.getElementById("pod-notify");
const factCheckEl = document.getElementById("pod-fact-check");
const scriptOnlyEl = document.getElementById("pod-script-only");
const genBtn = document.getElementById("pod-generate");
const rssBar = document.getElementById("rss-bar");
const rssCopyBtn = document.getElementById("rss-copy");
const rssRotateBtn = document.getElementById("rss-rotate");
const rssPublicCopyBtn = document.getElementById("rss-public-copy");
const listEl = document.getElementById("podcast-list");

const ACTIVE = new Set(["queued", "scripting", "synthesizing"]);
const SPEEDS = [0.75, 1, 1.25, 1.5, 1.75, 2];
const SPEED_KEY = "news_pod_speed";

const ICON_PLAY = `<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M8 5.14v13.72a1 1 0 0 0 1.53.85l11.02-6.86a1 1 0 0 0 0-1.7L9.53 4.29A1 1 0 0 0 8 5.14z"/></svg>`;
const ICON_PAUSE = `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="4.5" width="4.5" height="15" rx="1.2" fill="currentColor"/><rect x="13.5" y="4.5" width="4.5" height="15" rx="1.2" fill="currentColor"/></svg>`;
const ICON_VOL = `<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" d="M11 5L6 9H3v6h3l5 4V5zM15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13"/></svg>`;
const ICON_MUTE = `<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" d="M11 5L6 9H3v6h3l5 4V5zM22 9l-6 6M16 9l6 6"/></svg>`;
const ICON_TRASH = `<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" d="M3 6h18M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2m2 0v14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V6m4 5v6m4-6v6"/></svg>`;

let isPublicMode = false;
let selectedDuration = 15;
let storiesTouched = false;
let ttsConfigured = false;
let feedPath = "";
let publicFeedPath = "/api/podcasts/public/feed.xml";
let pollTimer = null;
const scriptCache = new Map();

function syncLangOptions() {
  if (!langEl || typeof PodcastOptions === "undefined" || typeof PodcastOptions.getLangs !== "function") return;
  const prev = langEl.value || "auto";
  const langs = PodcastOptions.getLangs();
  langEl.innerHTML = langs
    .map(([v, lbl]) => `<option value="${esc(v)}"${v === prev ? " selected" : ""}>${esc(lbl)}</option>`)
    .join("");
}
syncLangOptions();

function savedSpeed() {
  const v = Number(localStorage.getItem(SPEED_KEY));
  return SPEEDS.includes(v) ? v : 1;
}

function posKey(id) {
  return `news_pod_pos_${id}`;
}

function recommendedStories(min) {
  if (min <= 3) return 4;
  if (min <= 8) return 8;
  if (min <= 20) return 16;
  if (min <= 40) return 28;
  if (min <= 75) return 40;
  return 50;
}

function setDuration(min, { syncInput = true } = {}) {
  selectedDuration = Math.max(1, Math.min(180, Math.round(Number(min) || 15)));
  if (syncInput) minutesEl.value = selectedDuration;
  durGroup.querySelectorAll("button[data-min]").forEach((b) => {
    b.classList.toggle("active", Number(b.dataset.min) === selectedDuration);
  });
  if (!storiesTouched) storiesEl.value = recommendedStories(selectedDuration);
}

function fmtClock(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  const mm = String(m).padStart(2, "0");
  const ss = String(rem).padStart(2, "0");
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

function fmtBytes(n) {
  if (!n) return "";
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!isPublicMode && Auth.unauth(res)) return null;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const d = data.detail;
    Auth.toast(typeof d === "string" ? d : `Failed (${res.status})`);
    return null;
  }
  return data;
}

function renderTts(tts, ntfyEnabled) {
  const t = (k, fb) => (typeof I18n !== "undefined" ? I18n.t(k, fb) : fb);
  ttsConfigured = !!tts?.configured;
  notifyWrap.hidden = !ntfyEnabled;
  if (ttsConfigured) {
    const enc = tts.ffmpeg ? "MP3" : "WAV";
    ttsStatusEl.textContent = `${tts.detail} · ${enc}`;
    ttsStatusEl.className = "podcast-tts-ok";
    ttsHintEl.hidden = true;
  } else {
    ttsStatusEl.textContent = t("pod.ttsNotConfigured", "TTS not configured");
    ttsStatusEl.className = "podcast-tts-warn";
    ttsHintEl.textContent = t(
      "pod.ttsHint",
      "Audio synthesis needs a remote TTS server (set NEWS_TTS_URL, e.g. scripts/phonon_server.py). "
      + "You can still generate scripts now with 'Script only'.",
    );
    ttsHintEl.hidden = false;
    scriptOnlyEl.checked = true;
  }
}

function _wrapWordsHtml(text) {
  const tokens = String(text || "").split(/(\s+)/);
  let wi = 0;
  return tokens.map((tok) => {
    if (!tok || /^\s+$/.test(tok)) return esc(tok);
    return `<span class="pod-w" data-wi="${wi++}">${esc(tok)}</span>`;
  }).join("");
}

function renderTranscriptHtml(rawText, chapters = [], lang = "") {
  const chList = Array.isArray(chapters) ? chapters : [];
  const hasTimedSegments = chList.some((c) => Array.isArray(c.segments) && c.segments.length > 0);
  const isDe = String(lang || "").toLowerCase().startsWith("de");

  if (hasTimedSegments) {
    const parts = [];
    for (const ch of chList) {
      if (ch.title) {
        parts.push(`<h4 class="pod-tr-ch" data-start="${Number(ch.start_sec) || 0}">${esc(ch.title)}</h4>`);
      }
      for (const seg of ch.segments || []) {
        const txt = String(seg.text || "").trim();
        if (!txt) continue;
        const st = Number(seg.start_sec) || 0;
        const en = Math.max(st, Number(seg.end_sec) || st);
        const sp = String(seg.speaker || "");
        if (sp === "host1" || sp === "host2") {
          const isH2 = sp === "host2";
          const who = isDe ? (isH2 ? "Co-Moderation" : "Moderation") : (isH2 ? "Host 2" : "Host 1");
          parts.push(
            `<p class="pod-tr-turn pod-tr-seg ${isH2 ? "h2" : "h1"}" data-start="${st}" data-end="${en}">`
            + `<span class="pod-tr-who">${esc(who)}</span> ${_wrapWordsHtml(txt)}</p>`
          );
        } else {
          parts.push(`<p class="pod-tr-p pod-tr-seg" data-start="${st}" data-end="${en}">${_wrapWordsHtml(txt)}</p>`);
        }
      }
    }
    if (parts.length) return parts.join("");
  }

  // Fallback for older episodes without per-chunk segments: distribute each chapter's duration across its paragraphs.
  const text = (rawText || "").trim();
  const _pt = (k, fb) => (typeof I18n !== "undefined" ? I18n.t(k, fb) : fb);
  if (!text) return `<div class="muted">${esc(_pt("pod.noTranscript", "(no transcript)"))}</div>`;
  const blocks = text.split(/\n\s*\n/).map((b) => b.trim()).filter(Boolean);
  const groups = [];
  let curGroup = { title: "", items: [] };
  for (const line of blocks) {
    const hdr = line.match(/^===\s*(.+?)\s*===$/);
    if (hdr) {
      if (curGroup.title || curGroup.items.length) groups.push(curGroup);
      curGroup = { title: hdr[1], items: [] };
    } else {
      curGroup.items.push(line);
    }
  }
  if (curGroup.title || curGroup.items.length) groups.push(curGroup);

  return groups.map((g, gi) => {
    const ch = chList[gi];
    const chStart = ch ? (Number(ch.start_sec) || 0) : 0;
    const chEnd = ch ? (Number(ch.end_sec) || chStart) : 0;
    const chDur = Math.max(0, chEnd - chStart);
    const totalChars = g.items.reduce((acc, s) => acc + Math.max(1, s.length), 0) || 1;
    let cursor = chStart;
    const out = [];
    if (g.title) out.push(`<h4 class="pod-tr-ch">${esc(g.title)}</h4>`);
    for (const line of g.items) {
      const share = (Math.max(1, line.length) / totalChars) * chDur;
      const st = cursor;
      const en = cursor + share;
      cursor = en;
      const timedAttr = chDur > 0 ? ` data-start="${st.toFixed(2)}" data-end="${en.toFixed(2)}"` : "";
      const segCls = chDur > 0 ? " pod-tr-seg" : "";
      const turn = line.match(/^(Moderation|Co-Moderation|Host\s*1|Host\s*2)\s*:\s*([\s\S]+)$/i);
      if (turn) {
        const who = turn[1];
        const isHost2 = /co-moderation|2$/i.test(who);
        out.push(`<p class="pod-tr-turn${segCls} ${isHost2 ? "h2" : "h1"}"${timedAttr}><span class="pod-tr-who">${esc(who)}</span> ${_wrapWordsHtml(turn[2].trim())}</p>`);
      } else {
        out.push(`<p class="pod-tr-p${segCls}"${timedAttr}>${_wrapWordsHtml(line)}</p>`);
      }
    }
    return out.join("");
  }).join("");
}

function audioUrlFor(id) {
  return isPublicMode ? `/api/podcasts/public/${Number(id)}/audio` : `/api/podcasts/${Number(id)}/audio`;
}

function coverUrlFor(id) {
  return isPublicMode ? `/api/podcasts/public/${Number(id)}/cover.png` : `/api/podcasts/${Number(id)}/cover.png`;
}

function episodeDetailUrl(id) {
  return isPublicMode ? `/api/podcasts/public/${Number(id)}` : `/api/podcasts/${Number(id)}`;
}

function episodeHtml(ep) {
  const active = ACTIVE.has(ep.status);
  const dur = ep.duration_sec ? fmtClock(ep.duration_sec) : `~${ep.duration_target}m`;
  const totalSec = Number(ep.duration_sec) || 0;
  const chList = Array.isArray(ep.chapters) ? ep.chapters : [];

  const t = (k, fb) => (typeof I18n !== "undefined" ? I18n.t(k, fb) : fb);
  const voiceClean = (ep.voice || "").trim();
  const showVoice = voiceClean && !/^default(\+default)?$/i.test(voiceClean);
  const styleKey = ep.style ? `pod.style${ep.style.charAt(0).toUpperCase()}${ep.style.slice(1)}` : "";
  const styleLbl = ep.style ? t(styleKey, ep.style) : "";
  const pills = [
    !isPublicMode && ep.view === "default" ? t("pod.publicBadge", "Public") : (!isPublicMode ? t("pod.feedPersonal", "For you") : ""),
    ep.language ? ep.language.toUpperCase() : "",
    styleLbl,
    ep.format === "dialogue" ? t("pod.twoHosts", "2 hosts") : "",
    showVoice ? voiceClean : "",
  ].filter(Boolean).map((lbl) => `<span class="pod-tag">${esc(lbl)}</span>`).join('<span class="pod-tag-sep" aria-hidden="true">·</span>');

  const meta = [
    fmtUtc(ep.created_at),
    dur,
    ep.story_count ? t("pod.storiesCount", "{n} stories").replace("{n}", String(ep.story_count)) : "",
    ep.status === "ready" && !ep.has_audio ? t("pod.scriptOnlyBadge", "script only") : "",
    fmtBytes(ep.file_size),
  ].filter(Boolean).join(" · ");

  // Chapter tick markers along the player timeline (positioned via CSSOM in wireEpisodeCard for CSP).
  const ticks = totalSec > 0 && chList.length > 1
    ? chList.slice(1).map((c) => {
        const pct = Math.max(0, Math.min(100, (Number(c.start_sec) / totalSec) * 100));
        return `<span class="pod-tick" data-pct="${pct.toFixed(2)}" title="${esc(c.title)} (${fmtClock(c.start_sec)})"></span>`;
      }).join("")
    : "";

  const chapters = chList.length
    ? `<div class="pod-chapters">${chList.map((c, idx) => `
        <button type="button" class="pod-chapter" data-ch-idx="${idx}" data-seek="${Number(c.start_sec) || 0}" ${ep.has_audio ? "" : "disabled"}>
          <span class="pod-ch-time">${fmtClock(c.start_sec)}</span>
          <span class="pod-ch-title">${esc(c.title)}</span>
        </button>`).join("")}</div>`
    : "";

  const seenStories = new Map();
  for (const c of chList) {
    if (Array.isArray(c.stories) && c.stories.length) {
      for (const s of c.stories) {
        if (s && s.id && !seenStories.has(s.id)) seenStories.set(s.id, s.headline || `Story #${s.id}`);
      }
    } else if (Array.isArray(c.story_ids)) {
      for (const sid of c.story_ids) {
        if (sid && !seenStories.has(sid)) seenStories.set(sid, `Story #${sid}`);
      }
    }
  }
  const storiesBlock = seenStories.size
    ? `<details class="pod-transcript">
        <summary>${esc(t("pod.sourceStories", "Source stories"))} (${seenStories.size})</summary>
        <ul class="pod-stories">${[...seenStories.entries()].map(([sid, title]) =>
          `<li><a href="/s/${Number(sid)}" target="_blank" rel="noopener">${esc(title)}</a></li>`).join("")}</ul>
      </details>`
    : "";

  const spd = savedSpeed();
  const aUrl = audioUrlFor(ep.id);
  const playerHtml = ep.has_audio
    ? `<div class="pod-player" data-ep="${Number(ep.id)}">
        <audio class="pod-audio-el" preload="none" data-ep="${Number(ep.id)}" src="${esc(aUrl)}"></audio>
        <div class="pod-player-top">
          <button type="button" class="pod-play-btn" aria-label="Play" title="Play / Pause">${ICON_PLAY}</button>
          <div class="pod-player-center">
            <div class="pod-now-row">
              <span class="pod-now-ch">${esc(chList[0]?.title || ep.title)}</span>
              <span class="pod-clock"><span class="pod-cur">00:00</span> / <span class="pod-dur">${fmtClock(totalSec)}</span></span>
            </div>
            <div class="pod-timeline" role="slider" tabindex="0" aria-label="Seek audio" aria-valuemin="0" aria-valuemax="${Math.round(totalSec)}" aria-valuenow="0">
              <div class="pod-track">
                <div class="pod-fill"></div>
                ${ticks}
                <div class="pod-thumb"></div>
              </div>
            </div>
          </div>
        </div>
        <div class="pod-player-controls">
          <button type="button" class="pod-ctl" data-skip="-15" title="Back 15 seconds" aria-label="Back 15 seconds">-15s</button>
          <button type="button" class="pod-ctl" data-skip="30" title="Forward 30 seconds" aria-label="Forward 30 seconds">+30s</button>
          <button type="button" class="pod-ctl pod-speed-btn" title="Playback speed" aria-label="Playback speed">${spd}\u00d7</button>
          <button type="button" class="pod-ctl pod-mute-btn" title="Mute / Unmute" aria-label="Mute">${ICON_VOL}</button>
          <span class="spacer"></span>
          <a class="pod-ctl pod-dl" href="${esc(aUrl)}" download title="Download audio">${esc(t("pod.download", "Download"))}</a>
        </div>
      </div>`
    : "";

  const coverHtml = ep.status === "ready"
    ? `<img class="pod-cover" src="${esc(coverUrlFor(ep.id))}" alt="" loading="lazy" />`
    : "";

  return `<article class="stat-block pod-card st-${esc(ep.status)}" data-id="${Number(ep.id)}">
    ${coverHtml}
    <div class="pod-head">
      <div class="pod-head-info">
        <div class="pod-pills">${pills}</div>
        <h3 class="pod-title">${esc(ep.title)}</h3>
        <div class="pod-meta muted">${esc(meta)}</div>
      </div>
      <div class="pod-head-actions">
        <button type="button" class="btn pod-compact-btn" title="Exit focus view">${esc(t("pod.compact", "Compact"))}</button>
        ${ep.status !== "ready" ? `<span class="pod-badge st-${esc(ep.status)}">${esc(ep.status)}</span>` : ""}
        ${!isPublicMode && active ? `<button type="button" class="btn" data-stop="${Number(ep.id)}">${esc(t("pod.stop", "Stop"))}</button>` : ""}
      </div>
    </div>
    ${active ? `<div class="pod-progress"><span class="pod-spinner" aria-hidden="true"></span><span>${esc(ep.progress || t("pod.working", "Working…"))}</span></div>` : ""}
    ${ep.status === "failed" && ep.error ? `<div class="pod-error">${esc(ep.error)}</div>` : ""}
    ${playerHtml}
    ${chapters}
    ${(ep.status === "ready" || storiesBlock || !isPublicMode) ? `
      <div class="pod-bottom">
        <div class="pod-details">
          ${ep.status === "ready" ? `
            <details class="pod-transcript" data-ep="${Number(ep.id)}">
              <summary>${esc(t("pod.transcript", "Transcript"))}</summary>
              <div class="pod-script-rich">${esc(t("pod.loading", "Loading…"))}</div>
            </details>` : ""}
          ${storiesBlock}
        </div>
        ${!isPublicMode ? `<button type="button" class="pod-del" data-del="${Number(ep.id)}" aria-label="${esc(t("pod.delete", "Delete"))}" title="${esc(t("pod.delete", "Delete"))}">${ICON_TRASH}</button>` : ""}
      </div>` : ""}
  </article>`;
}

function episodeSig(ep) {
  const uiLang = typeof I18n !== "undefined" ? I18n.uiLang() : "en";
  return [
    ep.status, ep.title, ep.has_audio ? 1 : 0, ep.duration_sec || 0,
    ep.story_count || 0, (ep.chapters || []).length, ep.error || "", ep.voice || "",
    isPublicMode ? "pub" : "priv", uiLang,
  ].join("|");
}

function syncAllSpeeds(rate) {
  localStorage.setItem(SPEED_KEY, String(rate));
  listEl.querySelectorAll("audio.pod-audio-el").forEach((a) => { a.playbackRate = rate; });
  listEl.querySelectorAll(".pod-speed-btn").forEach((b) => { b.textContent = `${rate}\u00d7`; });
}

const _scrollAnims = new WeakMap();

function smoothScrollTo(el, targetTop, durationMs = 540) {
  if (!el) return;
  const prev = _scrollAnims.get(el);
  if (prev) cancelAnimationFrame(prev);
  const startTop = el.scrollTop;
  const delta = Math.max(0, targetTop) - startTop;
  if (Math.abs(delta) < 1 || durationMs <= 0) {
    el.scrollTop = Math.max(0, targetTop);
    return;
  }
  const t0 = performance.now();
  const step = (now) => {
    const p = Math.min(1, (now - t0) / durationMs);
    const ease = 1 - Math.pow(1 - p, 3); // cubic ease-out
    el.scrollTop = startTop + delta * ease;
    if (p < 1) {
      _scrollAnims.set(el, requestAnimationFrame(step));
    } else {
      _scrollAnims.delete(el);
    }
  };
  _scrollAnims.set(el, requestAnimationFrame(step));
}

function animateDetails(det, open) {
  if (!det) return;
  const box = det.querySelector(".pod-script-rich");
  if (!box || typeof box.animate !== "function") {
    det.open = open;
    return;
  }
  box.getAnimations?.().forEach((a) => a.cancel());
  if (open) {
    if (det.open) return;
    det.open = true;
    const targetH = box.getBoundingClientRect().height || Math.min(box.scrollHeight, 360);
    box.style.overflow = "hidden";
    const anim = box.animate(
      [
        { height: "0px", opacity: 0, paddingTop: "0px", paddingBottom: "0px", marginTop: "0px" },
        { height: `${targetH}px`, opacity: 1, paddingTop: "14px", paddingBottom: "14px", marginTop: "8px" },
      ],
      { duration: 400, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
    );
    anim.onfinish = anim.oncancel = () => { box.style.overflow = ""; };
  } else {
    if (!det.open) return;
    const startH = box.getBoundingClientRect().height;
    box.style.overflow = "hidden";
    const anim = box.animate(
      [
        { height: `${startH}px`, opacity: 1, paddingTop: "14px", paddingBottom: "14px", marginTop: "8px" },
        { height: "0px", opacity: 0, paddingTop: "0px", paddingBottom: "0px", marginTop: "0px" },
      ],
      { duration: 280, easing: "cubic-bezier(0.4, 0, 0.2, 1)" },
    );
    anim.onfinish = () => { det.open = false; box.style.overflow = ""; };
    anim.oncancel = () => { box.style.overflow = ""; };
  }
}

function flipFocus(targetCard, nextFocused) {
  const cover = targetCard.querySelector(".pod-cover");
  const head = targetCard.querySelector(".pod-head");
  const player = targetCard.querySelector(".pod-player");
  const firstCover = cover ? cover.getBoundingClientRect() : null;
  const firstHead = head ? head.getBoundingClientRect() : null;
  const firstPlayer = player ? player.getBoundingClientRect() : null;
  const fromRadius = nextFocused ? "10px" : "14px";
  const toRadius = nextFocused ? "14px" : "10px";

  targetCard.classList.toggle("is-focused", nextFocused);

  if (firstCover && cover && typeof cover.animate === "function") {
    const lastCover = cover.getBoundingClientRect();
    if (lastCover.width > 0 && lastCover.height > 0) {
      const dx = firstCover.left - lastCover.left;
      const dy = firstCover.top - lastCover.top;
      const sx = firstCover.width / lastCover.width;
      const sy = firstCover.height / lastCover.height;
      if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5 || Math.abs(sx - 1) > 0.01) {
        cover.getAnimations?.().forEach((a) => a.cancel());
        cover.style.transformOrigin = "top left";
        cover.style.position = "relative";
        cover.style.zIndex = "3";
        const anim = cover.animate(
          [
            { transform: `translate(${dx}px, ${dy}px) scale(${sx}, ${sy})`, borderRadius: fromRadius },
            { transform: "translate(0, 0) scale(1, 1)", borderRadius: toRadius },
          ],
          { duration: 500, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
        );
        anim.onfinish = anim.oncancel = () => {
          cover.style.transformOrigin = "";
          cover.style.position = "";
          cover.style.zIndex = "";
        };
      }
    }
  }
  for (const [el, first] of [[head, firstHead], [player, firstPlayer]]) {
    if (first && el && typeof el.animate === "function") {
      const last = el.getBoundingClientRect();
      const dx = first.left - last.left;
      const dy = first.top - last.top;
      if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) {
        el.getAnimations?.().forEach((a) => a.cancel());
        el.animate(
          [{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "translate(0, 0)" }],
          { duration: 420, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
        );
      }
    }
  }
  if (nextFocused) {
    for (const sel of [".pod-chapters", ".pod-player-controls"]) {
      const el = targetCard.querySelector(sel);
      if (el && typeof el.animate === "function") {
        el.getAnimations?.().forEach((a) => a.cancel());
        el.animate(
          [{ opacity: 0, transform: "translateY(-6px)" }, { opacity: 1, transform: "translateY(0)" }],
          { duration: 340, delay: 90, fill: "backwards", easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
        );
      }
    }
  }
}

function wireEpisodeCard(card, ep) {
  const player = card.querySelector(".pod-player");
  const audio = card.querySelector("audio.pod-audio-el");
  const chapters = Array.isArray(ep.chapters) ? ep.chapters : [];
  const det = card.querySelector("details.pod-transcript[data-ep]");
  const scriptBox = det ? det.querySelector(".pod-script-rich") : null;

  let trAutoScroll = true;
  let trProgScrollUntil = 0;
  let trActiveSeg = null;
  let trActiveWordIdx = -1;
  let trWordWeights = new WeakMap();

  const getWordWeights = (segEl) => {
    let cached = trWordWeights.get(segEl);
    if (cached) return cached;
    const words = [...segEl.querySelectorAll(".pod-w")];
    const cum = [];
    let total = 0;
    for (const w of words) {
      const t = w.textContent || "";
      const punct = /[.!?]$/.test(t) ? 5 : /[,;:]$/.test(t) ? 2.5 : 0;
      total += Math.max(2, t.length) + 1 + punct;
      cum.push(total);
    }
    cached = { words, cum, total: total || 1 };
    trWordWeights.set(segEl, cached);
    return cached;
  };

  const clearWordGlow = (segEl) => {
    if (!segEl) return;
    segEl.querySelectorAll(".pod-w-core, .pod-w-near").forEach((n) => {
      n.classList.remove("pod-w-core", "pod-w-near");
    });
  };

  const syncTranscript = (curSec, { forceScroll = false } = {}) => {
    if (!det || !det.open || !scriptBox) return;
    const segs = scriptBox.querySelectorAll(".pod-tr-seg[data-start]");
    if (!segs.length) return;
    let found = null;
    for (const s of segs) {
      const st = Number(s.dataset.start) || 0;
      const en = Number(s.dataset.end) || st;
      if (curSec >= st - 0.15 && curSec <= en + 0.15) {
        found = s;
        break;
      }
      if (curSec >= st) found = s;
    }
    if (found !== trActiveSeg) {
      if (trActiveSeg) {
        trActiveSeg.classList.remove("pod-seg-active");
        clearWordGlow(trActiveSeg);
      }
      trActiveSeg = found;
      trActiveWordIdx = -1;
      if (trActiveSeg) {
        trActiveSeg.classList.add("pod-seg-active");
        if (trAutoScroll || forceScroll) {
          trProgScrollUntil = Date.now() + 700;
          const segRect = trActiveSeg.getBoundingClientRect();
          const boxRect = scriptBox.getBoundingClientRect();
          const relTop = segRect.top - boxRect.top + scriptBox.scrollTop;
          const targetTop = Math.max(0, relTop - scriptBox.clientHeight * 0.35);
          smoothScrollTo(scriptBox, targetTop, forceScroll ? 260 : 540);
        }
      }
    }
    if (!trActiveSeg) return;
    const st = Number(trActiveSeg.dataset.start) || 0;
    const en = Number(trActiveSeg.dataset.end) || st;
    const dur = Math.max(0.1, en - st);
    const frac = Math.max(0, Math.min(1, (curSec - st) / dur));
    const { words, cum, total } = getWordWeights(trActiveSeg);
    if (!words.length) return;
    const targetWeight = frac * total;
    let wi = words.length - 1;
    for (let i = 0; i < cum.length; i++) {
      if (cum[i] >= targetWeight) { wi = i; break; }
    }
    if (wi !== trActiveWordIdx) {
      clearWordGlow(trActiveSeg);
      trActiveWordIdx = wi;
      words[wi]?.classList.add("pod-w-core");
      if (wi > 0) words[wi - 1]?.classList.add("pod-w-near");
      if (wi + 1 < words.length) words[wi + 1]?.classList.add("pod-w-near");
    }
  };

  if (scriptBox) {
    const pauseAutoScroll = () => {
      trAutoScroll = false;
      const raf = _scrollAnims.get(scriptBox);
      if (raf) { cancelAnimationFrame(raf); _scrollAnims.delete(scriptBox); }
    };
    scriptBox.addEventListener("wheel", pauseAutoScroll, { passive: true });
    scriptBox.addEventListener("touchstart", pauseAutoScroll, { passive: true });
    scriptBox.addEventListener("scroll", () => {
      if (Date.now() > trProgScrollUntil) trAutoScroll = false;
    }, { passive: true });
    scriptBox.addEventListener("click", (e) => {
      if (!audio) return;
      const seg = e.target.closest(".pod-tr-seg[data-start]");
      if (!seg) return;
      audio.currentTime = Number(seg.dataset.start) || 0;
      listEl.querySelectorAll("audio.pod-audio-el").forEach((other) => {
        if (other !== audio && !other.paused) other.pause();
      });
      audio.play().catch(() => {});
    });
  }

  if (player && audio) {
    const id = Number(audio.dataset.ep);
    const playBtn = player.querySelector(".pod-play-btn");
    const curEl = player.querySelector(".pod-cur");
    const durEl = player.querySelector(".pod-dur");
    const nowChEl = player.querySelector(".pod-now-ch");
    const timeline = player.querySelector(".pod-timeline");
    const fillEl = player.querySelector(".pod-fill");
    const thumbEl = player.querySelector(".pod-thumb");
    const speedBtn = player.querySelector(".pod-speed-btn");
    const muteBtn = player.querySelector(".pod-mute-btn");
    const chBtns = [...card.querySelectorAll(".pod-chapter[data-ch-idx]")];

    audio.playbackRate = savedSpeed();
    player.querySelectorAll(".pod-tick[data-pct]").forEach((t) => {
      t.style.left = `${t.dataset.pct}%`;
    });

    const updateUI = () => {
      const dur = audio.duration || Number(ep.duration_sec) || 0;
      const cur = audio.currentTime || 0;
      const pct = dur > 0 ? Math.max(0, Math.min(100, (cur / dur) * 100)) : 0;
      curEl.textContent = fmtClock(cur);
      if (dur > 0) durEl.textContent = fmtClock(dur);
      fillEl.style.width = `${pct}%`;
      thumbEl.style.left = `${pct}%`;
      timeline.setAttribute("aria-valuemax", String(Math.round(dur)));
      timeline.setAttribute("aria-valuenow", String(Math.round(cur)));

      // Highlight active chapter.
      if (chapters.length) {
        let activeIdx = 0;
        for (let i = 0; i < chapters.length; i++) {
          if (cur >= (Number(chapters[i].start_sec) || 0) - 0.3) activeIdx = i;
        }
        nowChEl.textContent = chapters[activeIdx]?.title || ep.title;
        chBtns.forEach((b, i) => b.classList.toggle("active", i === activeIdx));
      }
      syncTranscript(cur);
    };

    const setPlayIcon = () => {
      const playing = !audio.paused && !audio.ended;
      playBtn.innerHTML = playing ? ICON_PAUSE : ICON_PLAY;
      playBtn.setAttribute("aria-label", playing ? "Pause" : "Play");
      player.classList.toggle("playing", playing);
    };

    playBtn.addEventListener("click", () => {
      if (audio.paused) {
        // Pause any other playing episode on the page.
        listEl.querySelectorAll("audio.pod-audio-el").forEach((other) => {
          if (other !== audio && !other.paused) other.pause();
        });
        audio.play().catch(() => {});
      } else {
        audio.pause();
      }
    });

    audio.addEventListener("play", () => {
      setPlayIcon();
      const wasFocused = card.classList.contains("is-focused");
      listEl.querySelectorAll(".pod-card.is-focused").forEach((other) => {
        if (other !== card) flipFocus(other, false);
      });
      if (!wasFocused) flipFocus(card, true);
      if (det && !det.open) animateDetails(det, true);
      if (!wasFocused) {
        setTimeout(() => card.scrollIntoView({ behavior: "smooth", block: "nearest" }), 180);
      }
    });
    audio.addEventListener("pause", setPlayIcon);
    audio.addEventListener("ended", () => {
      setPlayIcon();
      localStorage.removeItem(posKey(id));
    });

    audio.addEventListener("loadedmetadata", () => {
      const saved = Number(localStorage.getItem(posKey(id)) || 0);
      if (saved > 2 && (!audio.duration || saved < audio.duration - 5)) {
        audio.currentTime = saved;
      }
      audio.playbackRate = savedSpeed();
      updateUI();
    });

    let lastSave = 0;
    audio.addEventListener("timeupdate", () => {
      updateUI();
      const now = Date.now();
      if (now - lastSave < 2000) return;
      lastSave = now;
      if (audio.currentTime > 2) localStorage.setItem(posKey(id), String(Math.floor(audio.currentTime)));
    });

    const seekByClientX = (clientX) => {
      const rect = timeline.getBoundingClientRect();
      const dur = audio.duration || Number(ep.duration_sec) || 0;
      if (!dur || rect.width <= 0) return;
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      audio.currentTime = ratio * dur;
      updateUI();
    };

    let dragging = false;
    timeline.addEventListener("pointerdown", (e) => {
      dragging = true;
      timeline.setPointerCapture(e.pointerId);
      seekByClientX(e.clientX);
    });
    timeline.addEventListener("pointermove", (e) => {
      if (dragging) seekByClientX(e.clientX);
    });
    timeline.addEventListener("pointerup", () => { dragging = false; });
    timeline.addEventListener("keydown", (e) => {
      if (e.key === "ArrowRight") { e.preventDefault(); audio.currentTime = Math.min(audio.duration || 0, audio.currentTime + 10); updateUI(); }
      else if (e.key === "ArrowLeft") { e.preventDefault(); audio.currentTime = Math.max(0, audio.currentTime - 10); updateUI(); }
    });

    player.querySelectorAll("[data-skip]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const delta = Number(btn.dataset.skip) || 0;
        const dur = audio.duration || Number(ep.duration_sec) || 0;
        audio.currentTime = Math.max(0, Math.min(dur || Infinity, audio.currentTime + delta));
        updateUI();
      });
    });

    speedBtn.addEventListener("click", () => {
      const cur = savedSpeed();
      const next = SPEEDS[(SPEEDS.indexOf(cur) + 1) % SPEEDS.length];
      syncAllSpeeds(next);
    });

    muteBtn.addEventListener("click", () => {
      audio.muted = !audio.muted;
      muteBtn.innerHTML = audio.muted ? ICON_MUTE : ICON_VOL;
      muteBtn.setAttribute("aria-label", audio.muted ? "Unmute" : "Mute");
    });

    chBtns.forEach((btn) => {
      btn.addEventListener("click", () => {
        audio.currentTime = Number(btn.dataset.seek) || 0;
        listEl.querySelectorAll("audio.pod-audio-el").forEach((other) => {
          if (other !== audio && !other.paused) other.pause();
        });
        audio.play().catch(() => {});
        updateUI();
      });
    });
  }

  const detSummary = det?.querySelector("summary");
  if (det && detSummary) {
    detSummary.addEventListener("click", (e) => {
      e.preventDefault();
      animateDetails(det, !det.open);
    });
  }

  const compactBtn = card.querySelector(".pod-compact-btn");
  if (compactBtn) {
    compactBtn.addEventListener("click", () => {
      flipFocus(card, false);
    });
  }

  const stopBtn = card.querySelector("button[data-stop]");
  if (stopBtn) {
    stopBtn.addEventListener("click", async () => {
      const t = (k, fb) => (typeof I18n !== "undefined" ? I18n.t(k, fb) : fb);
      const id = Number(stopBtn.dataset.stop);
      stopBtn.disabled = true;
      stopBtn.textContent = t("pod.stopping", "Stopping…");
      const res = await api("POST", `/api/podcasts/${id}/stop`);
      if (res) {
        Auth.toast(t("pod.stopToast", "Stopping podcast generation…"));
        load();
      } else {
        stopBtn.disabled = false;
        stopBtn.textContent = t("pod.stop", "Stop");
      }
    });
  }

  if (det && scriptBox) {
    det.addEventListener("toggle", async () => {
      if (!det.open) return;
      // Re-opening the transcript re-enables auto-scroll and jumps to current playback position.
      trAutoScroll = true;
      trActiveSeg = null;
      trActiveWordIdx = -1;
      const id = Number(det.dataset.ep);
      if (scriptCache.has(id)) {
        const cached = scriptCache.get(id);
        scriptBox.innerHTML = renderTranscriptHtml(cached.script, cached.chapters, ep.language);
        if (audio) syncTranscript(audio.currentTime || 0, { forceScroll: true });
        return;
      }
      const data = await api("GET", episodeDetailUrl(id));
      const fullEp = data?.episode || {};
      const entry = { script: fullEp.script || "", chapters: fullEp.chapters || chapters };
      scriptCache.set(id, entry);
      scriptBox.innerHTML = renderTranscriptHtml(entry.script, entry.chapters, ep.language);
      scriptBox.animate?.([{ opacity: 0.25 }, { opacity: 1 }], { duration: 260, easing: "ease-out" });
      if (audio) syncTranscript(audio.currentTime || 0, { forceScroll: true });
    });
  }

  const delBtn = card.querySelector("button[data-del]");
  if (delBtn) {
    delBtn.addEventListener("click", async () => {
      const t = (k, fb) => (typeof I18n !== "undefined" ? I18n.t(k, fb) : fb);
      const id = Number(delBtn.dataset.del);
      if (!(await confirmModal(t("pod.delTitle", "Delete episode"), t("pod.delBody", "Delete this podcast episode?"), t("pod.delete", "Delete")))) return;
      const res = await api("DELETE", `/api/podcasts/${id}`);
      if (res) {
        scriptCache.delete(id);
        localStorage.removeItem(posKey(id));
        Auth.toast(t("pod.delToast", "Episode deleted."));
        load();
      }
    });
  }
}

function makeEpisodeCard(ep) {
  const wrap = document.createElement("div");
  wrap.innerHTML = episodeHtml(ep);
  const card = wrap.firstElementChild;
  card.dataset.sig = episodeSig(ep);
  wireEpisodeCard(card, ep);
  return card;
}

function renderEpisodes(episodes) {
  listEl.removeAttribute("aria-busy");
  const ready = episodes.filter((e) => e.status === "ready").length;
  const working = episodes.filter((e) => ACTIVE.has(e.status)).length;
  const t = (k, fb) => (typeof I18n !== "undefined" ? I18n.t(k, fb) : fb);
  if (!isPublicMode) {
    genBtn.disabled = working > 0;
    genBtn.textContent = working > 0 ? t("pod.generating", "Generating…") : t("pod.generate", "Generate podcast");
    statusEl.textContent = working
      ? t("pod.generatingStatus", "{w} generating · {r} ready").replace("{w}", String(working)).replace("{r}", String(ready))
      : (episodes.length === 1
        ? t("pod.episode", "1 episode")
        : t("pod.episodes", "{n} episodes").replace("{n}", String(episodes.length)));
  } else {
    statusEl.textContent = episodes.length === 1
      ? t("pod.publicEpisode", "1 public episode")
      : t("pod.publicEpisodes", "{n} public episodes").replace("{n}", String(episodes.length));
  }

  if (!episodes.length) {
    listEl.innerHTML = isPublicMode
      ? `<div class="empty">${esc(t("pod.emptyPublic", "No public podcast episodes published yet."))}</div>`
      : `<div class="empty">${esc(t("pod.emptyPrivate", "No podcast episodes yet — pick a length above and click Generate."))}</div>`;
    return;
  }

  listEl.querySelectorAll(".empty, .skel-card").forEach((n) => n.remove());
  const existing = new Map([...listEl.querySelectorAll(".pod-card[data-id]")].map((el) => [Number(el.dataset.id), el]));
  const wantedIds = new Set(episodes.map((e) => Number(e.id)));
  for (const [id, el] of existing) {
    if (!wantedIds.has(id)) el.remove();
  }

  episodes.forEach((ep, idx) => {
    const id = Number(ep.id);
    const sig = episodeSig(ep);
    let card = existing.get(id);
    if (!card) {
      card = makeEpisodeCard(ep);
    } else if (card.dataset.sig !== sig) {
      const fresh = makeEpisodeCard(ep);
      card.replaceWith(fresh);
      card = fresh;
    } else {
      const prog = card.querySelector(".pod-progress span:last-child");
      if (prog && ACTIVE.has(ep.status)) prog.textContent = ep.progress || t("pod.working", "Working…");
    }
    const atIdx = listEl.children[idx];
    if (atIdx !== card) listEl.insertBefore(card, atIdx || null);
  });
}

function schedulePoll(episodes) {
  clearTimeout(pollTimer);
  if (!isPublicMode && episodes.some((e) => ACTIVE.has(e.status)) && !document.hidden) {
    pollTimer = setTimeout(load, 3000);
  }
}

document.addEventListener("visibilitychange", () => {
  if (!document.hidden && !isPublicMode) load();
});

async function load() {
  if (isPublicMode) {
    const data = await api("GET", "/api/podcasts/public");
    if (!data) return;
    if (data.feed_path) publicFeedPath = data.feed_path;
    renderEpisodes(data.episodes || []);
    return;
  }
  const data = await api("GET", "/api/podcasts");
  if (!data) return;
  renderTts(data.tts, data.ntfy_enabled);
  const pubOpt = viewEl.querySelector('option[value="default"]');
  if (pubOpt) {
    pubOpt.disabled = data.can_publish_public === false;
    if (pubOpt.disabled && viewEl.value === "default") viewEl.value = "personal";
  }
  if (data.feed_path) {
    feedPath = data.feed_path;
    rssBar.hidden = false;
  }
  if (data.public_feed_path) publicFeedPath = data.public_feed_path;
  const episodes = data.episodes || [];
  renderEpisodes(episodes);
  schedulePoll(episodes);
}

rssCopyBtn.addEventListener("click", () => { if (feedPath) copyLink(feedPath); });
rssPublicCopyBtn.addEventListener("click", () => { if (publicFeedPath) copyLink(publicFeedPath); });
publicRssCopyTop.addEventListener("click", () => { if (publicFeedPath) copyLink(publicFeedPath); });

rssRotateBtn.addEventListener("click", async () => {
  const t = (k, fb) => (typeof I18n !== "undefined" ? I18n.t(k, fb) : fb);
  if (!(await confirmModal(
    t("pod.rotateTitle", "Rotate private RSS link"),
    t("pod.rotateBody", "Generate a new private RSS link? Existing podcast app subscriptions using the old link will stop updating."),
    t("pod.rotateBtn", "Rotate"),
  ))) return;
  const data = await api("POST", "/api/podcasts/feed/rotate");
  if (data?.feed_path) {
    feedPath = data.feed_path;
    copyLink(feedPath);
    Auth.toast(t("pod.rotateToast", "RSS link rotated and copied."));
  }
});

durGroup.querySelectorAll("button[data-min]").forEach((btn) => {
  btn.addEventListener("click", () => setDuration(btn.dataset.min));
});

minutesEl.addEventListener("input", () => {
  const v = Number(minutesEl.value);
  if (v >= 1 && v <= 180) setDuration(v, { syncInput: false });
});

minutesEl.addEventListener("change", () => setDuration(minutesEl.value));
storiesEl.addEventListener("input", () => { storiesTouched = true; });

formEl.addEventListener("submit", async (e) => {
  e.preventDefault();
  setDuration(minutesEl.value);
  genBtn.disabled = true;
  const maxStories = Math.max(3, Math.min(50, Number(storiesEl.value) || recommendedStories(selectedDuration)));
  const data = await api("POST", "/api/podcasts/generate", {
    duration_minutes: selectedDuration,
    view: viewEl.value,
    language: langEl.value,
    style: styleEl.value,
    daypart: daypartEl ? daypartEl.value : "none",
    format: formatEl.value,
    max_stories: maxStories,
    notify: notifyEl.checked,
    script_only: scriptOnlyEl.checked,
    fact_check: factCheckEl.checked,
  });
  if (data?.episode) {
    const t = (k, fb) => (typeof I18n !== "undefined" ? I18n.t(k, fb) : fb);
    Auth.toast(t("pod.startedToast", "Started generating {m}-min podcast…").replace("{m}", String(selectedDuration)));
    load();
  } else {
    genBtn.disabled = false;
  }
});

function syncAuthView() {
  isPublicMode = !Auth.state.authenticated;
  publicBanner.hidden = !isPublicMode;
  builderEl.hidden = isPublicMode;
  if (!isPublicMode) setDuration(selectedDuration);
  scriptCache.clear();
  load();
}

Auth.onChange(syncAuthView);
window.addEventListener("nc:langchange", () => {
  syncLangOptions();
  const isPlaying = [...document.querySelectorAll("audio")].some((a) => !a.paused && !a.ended);
  if (!isPlaying) load();
});
Auth.init();
