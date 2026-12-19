/* Unified Settings page (/settings):
 * User tabs: Profile (incl. Appearance, Language, Account), Tags, Sources
 * Admin tabs: Schedules, Users, Tag Synonyms, System (3-tier config, TTS voices, CIDR rules, Jobs)
 * Field-level auto-save with single-slot 6s hover-pausable Undo toast and modal delete confirmations. */

const statusEl = document.getElementById("settings-status");
const tabsEl = document.getElementById("settings-tabs");
const panes = [...document.querySelectorAll(".page-pane")];
const profileSectionsEl = document.getElementById("profile-sections");
const tagsCountEl = document.getElementById("tags-count");
const watchesCountEl = document.getElementById("watches-count");
const alertsCountEl = document.getElementById("alerts-count");
const synCountEl = document.getElementById("syn-count");

const USER_TABS = new Set(["profile", "tags", "sources", "watches", "shortcuts"]);
const ADMIN_TABS = new Set(["system", "tts", "schedules", "users", "synonyms", "jobs"]);
const TAB_ALIASES = { alerts: "watches", logs: "jobs" };

const _st = (k, fb) => (typeof I18n !== "undefined" ? I18n.t(k, fb) : fb);
function getDayNames() {
  return (typeof I18n !== "undefined" && I18n.uiLang() === "de")
    ? ["Mo", "Di", "Mi", "Do", "Fr", "Sa", "So"]
    : ["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"];
}
function getReportLabels() {
  return {
    brief: _st("set.repBrief", "News brief"),
    pipeline: _st("set.repPipeline", "Pipeline report"),
    podcast: _st("set.repPodcast", "Daily podcast"),
  };
}
function getFeedViews() { return PodcastOptions.getViews(); }
function getHeadsUpViews() {
  return [
    ["both", _st("set.viewBoth", "For you & Everyone")],
    ["personal", _st("pod.feedPersonal", "For you")],
    ["default", _st("share.everyone", "Everyone")],
  ];
}
function getIntervalUnits() {
  return [
    [1, _st("set.unitMin", "minutes")],
    [60, _st("set.unitHr", "hours")],
    [1440, _st("set.unitDay", "days")],
  ];
}

let activeTab = "profile";
let profilePrefs = {};
let homeDefaults = {};
let translationInfo = { enabled: true, targets: ["de", "en"] };
let weights = {};
let learnedWeights = {};
let reports = [];
let headsUpSchedule = null;
let headsUpStatus = null;
let catOverrides = {};
let feedOverrides = {};
let excluded = new Set();
let feedTrustList = [];
let sourceTrustDefaults = {};
let ntfy = null;
let loadedUsers = false;
let loadedSynonyms = false;
let loadedSystem = false;
let loadedWatches = false;
let loadedTagInsights = false;
let userWatches = [];
let userAlerts = [];
let alertsFilter = "all";
let pendingAliases = [];
let sysSettings = [];
let sysMmdb = null;
let ttsVoices = [];
let ttsSelected = { solo: "", host1: "", host2: "" };
let ttsStopRequested = false;
let jobsPollTimer = 0;

async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  if (Auth.unauth(res)) return null;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const d = data.detail;
    Auth.toast(typeof d === "string" ? d : `Failed (${res.status})`);
    return null;
  }
  return data;
}

function isAllowedTab(id) {
  const canon = TAB_ALIASES[id] || id;
  if (USER_TABS.has(canon)) return true;
  return ADMIN_TABS.has(canon) && !!Auth.state.user?.is_admin;
}

function switchTab(id, { pushHash = true } = {}) {
  const rawId = id;
  id = TAB_ALIASES[id] || id;
  if (!isAllowedTab(id)) id = "profile";
  activeTab = id;
  tabsEl.querySelectorAll('[role="tab"]').forEach((t) => {
    const on = t.dataset.tab === id;
    t.setAttribute("aria-selected", on);
    t.tabIndex = on ? 0 : -1;
  });
  panes.forEach((p) => { p.hidden = p.dataset.pane !== id; });
  if (pushHash && location.hash !== `#${id}`) {
    history.replaceState(null, "", `${location.pathname}#${id}`);
  }
  if (id === "tags" && !loadedTagInsights) loadTagInsights();
  if (id === "shortcuts") renderShortcutsEditor();
  if (id === "users" && !loadedUsers) loadUsers();
  if (id === "synonyms" && !loadedSynonyms) loadAliases();
  if ((id === "system" || id === "tts") && !loadedSystem) loadSystemTab();
  if (id === "jobs") {
    loadJobs();
    startLogsTab();
    if (rawId === "logs") document.getElementById("logs-section")?.scrollIntoView({ behavior: "smooth", block: "start" });
  } else {
    stopLogsTab();
  }
  if (id === "watches" && !loadedWatches) loadWatchesTab();
}

tabsEl.querySelectorAll('[role="tab"]').forEach((btn) => {
  btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  btn.addEventListener("keydown", (e) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    const visible = [...tabsEl.querySelectorAll('[role="tab"]')].filter((t) => !t.hidden);
    const next = visible[(visible.indexOf(btn) + (e.key === "ArrowRight" ? 1 : -1) + visible.length) % visible.length];
    switchTab(next.dataset.tab);
    next.focus();
  });
});

window.addEventListener("hashchange", () => {
  const h = location.hash.replace(/^#/, "");
  if (isAllowedTab(h) && h !== activeTab) switchTab(h, { pushHash: false });
});

// ==================== Auto-save helper with Undo ====================
function buildProfilePayload(patchPrefs = {}, extra = {}) {
  const prefs = { ...profilePrefs, ...patchPrefs };
  return {
    preferences: {
      interest_regions: prefs.interest_regions || [],
      locations: prefs.locations || [],
      min_quality: Number(prefs.min_quality) || 0,
      ntfy_reports: ntfy ? reports.filter((r) => r.time) : undefined,
      heads_up_schedule: headsUpSchedule || undefined,
      excluded_feeds: [...excluded].map(Number),
      about: prefs.about || "",
      home_city: prefs.home_city || "",
      home_country: prefs.home_country || "",
      language: prefs.language || "",
      show_votes: prefs.show_votes !== false,
      semantic_ranking: prefs.semantic_ranking !== false,
      theme: prefs.theme || getTheme(),
      theme_tint: prefs.theme_tint || getTint(),
      show_lang_toggle: !!prefs.show_lang_toggle,
      translation_lang: prefs.translation_lang || "",
      shortcuts: prefs.shortcuts ?? undefined,
    },
    tag_weights: extra.tag_weights ?? weights,
    source_weights: catOverrides,
    feed_weights: feedOverrides,
  };
}

async function saveProfileChange(label, { patchPrefs = {}, extra = {}, rollback, undo } = {}) {
  const prevPrefs = { ...profilePrefs };
  Object.assign(profilePrefs, patchPrefs);
  const saved = await api("PUT", "/api/profile", buildProfilePayload(patchPrefs, extra));
  if (!saved) {
    profilePrefs = prevPrefs;
    if (rollback) rollback();
    return false;
  }
  profilePrefs = { ...(saved.preferences || {}) };
  Auth.setTagWeights(saved.tag_weights);
  Auth.applyPrefs(saved.preferences, { broadcast: true });
  if (label) showUndoToast(label, undo || null);
  return true;
}

function bindDebouncedInput(el, onSave, delayMs = 1200) {
  let timer = 0;
  let lastCommitted = el.value;
  const commit = () => {
    clearTimeout(timer);
    timer = 0;
    if (el.value === lastCommitted) return;
    const prev = lastCommitted;
    const next = el.value;
    lastCommitted = next;
    onSave(next, prev, (val) => {
      el.value = val;
      lastCommitted = val;
    });
  };
  el.addEventListener("input", () => {
    clearTimeout(timer);
    timer = setTimeout(commit, delayMs);
  });
  el.addEventListener("blur", commit);
}

// ==================== Profile (Appearance, Language, Reader, Feed Display) ====================
function renderProfileFields(prefs, home = {}) {
  const join = (v) => (Array.isArray(v) ? v.join(", ") : "");
  const curTheme = prefs.theme || getTheme();
  const curTint = prefs.theme_tint || getTint();
  const targets = translationInfo.targets || ["de", "en"];
  const trChoices = ["mix", ...targets];
  const curTrLang = (prefs.translation_lang || prefs.language || "mix").trim().toLowerCase();

  profileSectionsEl.innerHTML = `
    <section class="stat-block">
      <div class="user-section-label">${esc(I18n.t("prof.appearance", "Appearance"))}</div>
      <div class="appearance-stack">
        <div class="field">${esc(I18n.t("prof.theme", "Theme"))}
          <div class="tint-swatches" id="theme-swatches" role="radiogroup" aria-label="${esc(I18n.t("prof.theme", "Theme"))}">
            ${_THEMES.map(([id, lbl]) => `
              <button type="button" class="tint-swatch${id === curTheme ? " active" : ""}" data-theme="${esc(id)}"
                role="radio" aria-checked="${id === curTheme}" title="${esc(lbl)}">
                <span class="tint-dot theme-dot-${esc(id)}"></span>
                <span>${esc(lbl)}</span>
              </button>`).join("")}
          </div>
        </div>
        <div class="field">${esc(I18n.t("prof.colorTone", "Color tone"))} <span class="hint">${esc(I18n.t("prof.colorToneHint", "subtle sub-variant (removes blue cast)"))}</span>
          <div class="tint-swatches" id="tint-swatches" role="radiogroup" aria-label="${esc(I18n.t("prof.colorTone", "Color tone"))}">
            ${_TINTS.map(([id, lbl]) => `
              <button type="button" class="tint-swatch${id === curTint ? " active" : ""}" data-tint="${esc(id)}"
                role="radio" aria-checked="${id === curTint}" title="${esc(lbl)}">
                <span class="tint-dot tint-dot-${esc(id)}"></span>
                <span>${esc(lbl)}</span>
              </button>`).join("")}
          </div>
        </div>
      </div>
    </section>

    <section class="stat-block">
      <div class="user-section-label">${esc(I18n.t("prof.langSection", "Language & Translation"))}</div>
      <div class="field">${esc(I18n.t("prof.targetLang", "Language"))}
        <div class="tint-swatches" id="tr-lang-swatches" role="radiogroup" aria-label="${esc(I18n.t("prof.targetLang", "Language"))}">
          ${trChoices.map((l) => `
            <button type="button" class="tint-swatch${l === curTrLang ? " active" : ""}" data-tr-lang="${esc(l)}"
              role="radio" aria-checked="${l === curTrLang}">
              <span>${esc(l === "mix" ? (targets.length === 2 ? `Original (${targets.map((x) => x.toUpperCase()).join("/")})` : "Original") : (l === "de" ? "Deutsch" : l === "en" ? "English" : l.toUpperCase()))}</span>
            </button>`).join("")}
        </div>
      </div>
      <label class="check pref-check mt-8">
        <input type="checkbox" id="pref-show-lang-toggle" ${prefs.show_lang_toggle ? "checked" : ""} />
        ${esc(I18n.t("prof.showLangToggle", "Show language toggle in top bar"))} <span class="hint">${esc(I18n.t("prof.showLangToggleHint", "switches between original languages and your target language + UI language"))}</span>
      </label>
    </section>

    <section class="stat-block">
      <div class="user-section-label">${esc(I18n.t("prof.reader", "Reader profile"))}</div>
      <label class="field">${esc(I18n.t("prof.about", "About you"))} <span class="hint">${esc(I18n.t("prof.aboutHint", "a few words about yourself (job, interests, location) — tailors heads-up, chat, podcasts, and semantic matching; never shared"))}</span>
        <textarea id="pref-about" rows="3" maxlength="1000" placeholder="${esc(I18n.t("prof.aboutPh", "e.g. Engineer in Munich, follows AI, energy and European tech"))}">${esc(prefs.about || "")}</textarea>
      </label>
      <div class="field-row field-row-2">
        <label class="field">${esc(I18n.t("prof.homeCity", "Home city"))} <span class="hint">${esc(I18n.t("prof.homeCityHint", "stories there rank higher"))}</span>
          <input id="pref-home-city" maxlength="80" value="${esc(prefs.home_city || "")}" placeholder="${esc(home.home_city || "")}" />
        </label>
        <label class="field">${esc(I18n.t("prof.country", "Country"))}
          <input id="pref-home-country" maxlength="80" value="${esc(prefs.home_country || "")}" placeholder="${esc(home.home_country || "")}" />
        </label>
      </div>
      <div class="field-row field-row-2">
        <label class="field">${esc(I18n.t("prof.regions", "Interest regions"))} <span class="hint">${esc(I18n.t("prof.regionsHint", "comma-separated"))}</span>
          <input id="pref-interest-regions" value="${esc(join(prefs.interest_regions))}" placeholder="europe, scandinavia" />
        </label>
        <label class="field">${esc(I18n.t("prof.locations", "Locations"))} <span class="hint">${esc(I18n.t("prof.regionsHint", "comma-separated"))}</span>
          <input id="pref-locations" value="${esc(join(prefs.locations))}" placeholder="munich, berlin" />
        </label>
      </div>
    </section>

    <section class="stat-block">
      <div class="user-section-label">${esc(I18n.t("prof.feedDisplay", "Feed display"))}</div>
      <label class="field">${esc(I18n.t("prof.minQuality", "Minimum story quality"))} <span class="hint">${esc(I18n.t("prof.minQualityHint", "0 = show everything"))}</span>
        <input id="pref-min-quality" type="number" min="0" max="10" step="0.5" value="${esc(prefs.min_quality ?? 0)}" />
      </label>
      <label class="check pref-check">
        <input type="checkbox" id="pref-show-votes" ${prefs.show_votes === false ? "" : "checked"} />
        ${esc(I18n.t("prof.showVotes", "Show voting buttons on stories"))} <span class="hint">${esc(I18n.t("prof.showVotesHint", 'votes teach "For you" gently without editing your tag list'))}</span>
      </label>
      <label class="check pref-check">
        <input type="checkbox" id="pref-semantic-ranking" ${prefs.semantic_ranking === false ? "" : "checked"} />
        ${esc(I18n.t("prof.semantic", "Semantic topic matching"))} <span class="hint">${esc(I18n.t("prof.semanticHint", 'boosts stories close in meaning to your tags, votes, and "About you"'))}</span>
      </label>
    </section>`;

  const themeSwatches = document.getElementById("theme-swatches");
  themeSwatches.querySelectorAll(".tint-swatch").forEach((btn) => {
    btn.onclick = () => {
      const prev = profilePrefs.theme || getTheme();
      const next = btn.dataset.theme;
      if (prev === next) return;
      const setUi = (val) => {
        applyTheme(val);
        themeSwatches.querySelectorAll(".tint-swatch").forEach((b) => {
          const on = b.dataset.theme === val;
          b.classList.toggle("active", on);
          b.setAttribute("aria-checked", String(on));
        });
      };
      setUi(next);
      const label = btn.getAttribute("title") || next;
      saveProfileChange(`Theme set to ${label}.`, {
        patchPrefs: { theme: next },
        rollback: () => setUi(prev),
        undo: () => { setUi(prev); return saveProfileChange("", { patchPrefs: { theme: prev } }); },
      });
    };
  });

  const swatches = document.getElementById("tint-swatches");
  swatches.querySelectorAll(".tint-swatch").forEach((btn) => {
    btn.onclick = () => {
      const prev = profilePrefs.theme_tint || getTint();
      const next = btn.dataset.tint;
      if (prev === next) return;
      const setUi = (val) => {
        applyTint(val);
        swatches.querySelectorAll(".tint-swatch").forEach((b) => {
          const on = b.dataset.tint === val;
          b.classList.toggle("active", on);
          b.setAttribute("aria-checked", String(on));
        });
      };
      setUi(next);
      saveProfileChange("Color tone updated.", {
        patchPrefs: { theme_tint: next },
        rollback: () => setUi(prev),
        undo: () => { setUi(prev); return saveProfileChange("", { patchPrefs: { theme_tint: prev } }); },
      });
    };
  });

  const langToggleEl = document.getElementById("pref-show-lang-toggle");
  langToggleEl.onchange = () => {
    const prev = !!profilePrefs.show_lang_toggle;
    const next = langToggleEl.checked;
    const applyToggle = (val) => {
      langToggleEl.checked = val;
      profilePrefs.show_lang_toggle = val;
      Auth.applyPrefs(profilePrefs, { broadcast: true });
    };
    applyToggle(next);
    saveProfileChange(next ? "Language toggle enabled." : "Language toggle hidden.", {
      patchPrefs: { show_lang_toggle: next },
      rollback: () => applyToggle(prev),
      undo: () => { applyToggle(prev); return saveProfileChange("", { patchPrefs: { show_lang_toggle: prev } }); },
    });
  };
  const trSwatches = document.getElementById("tr-lang-swatches");
  trSwatches.querySelectorAll(".tint-swatch").forEach((btn) => {
    btn.onclick = () => {
      const prevTr = (profilePrefs.translation_lang || profilePrefs.language || "mix").trim().toLowerCase();
      const prevUi = (profilePrefs.language || "").trim().toLowerCase();
      const next = btn.dataset.trLang;
      if (prevTr === next) return;
      const nextUi = next === "mix" ? "" : next;
      const applyUnifiedLang = (trVal, uiVal) => {
        profilePrefs.translation_lang = trVal;
        profilePrefs.language = uiVal;
        Auth.applyPrefs(profilePrefs, { broadcast: true, forceMode: true });
        renderProfileFields(profilePrefs, home);
      };
      applyUnifiedLang(next, nextUi);
      const lbl = next === "mix" ? "Original (Browser UI)" : next.toUpperCase();
      saveProfileChange(`Language set to ${lbl}.`, {
        patchPrefs: { translation_lang: next, language: nextUi },
        rollback: () => applyUnifiedLang(prevTr, prevUi),
        undo: () => {
          applyUnifiedLang(prevTr, prevUi);
          return saveProfileChange("", { patchPrefs: { translation_lang: prevTr, language: prevUi } });
        },
      });
    };
  });

  const bindText = (id, key, label, transform = (v) => v.trim()) => {
    const el = document.getElementById(id);
    bindDebouncedInput(el, (nextRaw, prevRaw, setEl) => {
      const next = transform(nextRaw);
      const prev = transform(prevRaw);
      saveProfileChange(`${label} saved.`, {
        patchPrefs: { [key]: next },
        rollback: () => setEl(prevRaw),
        undo: () => { setEl(prevRaw); return saveProfileChange("", { patchPrefs: { [key]: prev } }); },
      });
    });
  };
  const toList = (v) => v.split(",").map((s) => s.trim()).filter(Boolean);
  bindText("pref-about", "about", "About you");
  bindText("pref-home-city", "home_city", "Home city");
  bindText("pref-home-country", "home_country", "Home country");
  bindText("pref-interest-regions", "interest_regions", "Interest regions", toList);
  bindText("pref-locations", "locations", "Locations", toList);
  bindText("pref-min-quality", "min_quality", "Minimum quality", (v) => {
    const n = parseFloat(v);
    return isNaN(n) ? 0 : Math.min(10, Math.max(0, n));
  });

  const showVotesEl = document.getElementById("pref-show-votes");
  showVotesEl.onchange = () => {
    const prev = profilePrefs.show_votes !== false;
    const next = showVotesEl.checked;
    const applyVotes = (val) => {
      showVotesEl.checked = val;
      profilePrefs.show_votes = val;
      Auth.applyPrefs(profilePrefs, { broadcast: true });
    };
    applyVotes(next);
    saveProfileChange(next ? "Vote buttons shown." : "Vote buttons hidden.", {
      patchPrefs: { show_votes: next },
      rollback: () => applyVotes(prev),
      undo: () => { applyVotes(prev); return saveProfileChange("", { patchPrefs: { show_votes: prev } }); },
    });
  };
  const semEl = document.getElementById("pref-semantic-ranking");
  semEl.onchange = () => {
    const prev = profilePrefs.semantic_ranking !== false;
    const next = semEl.checked;
    saveProfileChange(next ? "Semantic matching enabled." : "Semantic matching disabled.", {
      patchPrefs: { semantic_ranking: next },
      rollback: () => { semEl.checked = prev; },
      undo: () => { semEl.checked = prev; return saveProfileChange("", { patchPrefs: { semantic_ranking: prev } }); },
    });
  };
}

// ==================== Tags ====================
const DIACRITICS = { "ä": "a", "ö": "o", "ü": "u", "ß": "ss", "é": "e", "è": "e", "ê": "e", "ë": "e",
  "à": "a", "ù": "u", "ç": "c", "ñ": "n", "å": "a", "ø": "o", "æ": "ae" };
function normalizeTag(tag) {
  return String(tag).trim().toLowerCase().replace(/[äöüßéèêëàùçñåøæ]/g, (c) => DIACRITICS[c])
    .replace(/[^a-z0-9]+/g, " ").trim();
}

function syncTagCount() {
  const n = Object.keys(weights).length;
  tagsCountEl.textContent = n ? String(n) : "";
}

function commitWeights(label, prevSnapshot) {
  renderWeights();
  renderLearned(learnedWeights);
  saveProfileChange(label, {
    extra: { tag_weights: { ...weights } },
    rollback: () => {
      weights = { ...prevSnapshot };
      renderWeights();
      renderLearned(learnedWeights);
    },
    undo: () => {
      weights = { ...prevSnapshot };
      renderWeights();
      renderLearned(learnedWeights);
      return saveProfileChange("", { extra: { tag_weights: { ...weights } } });
    },
  });
}

function renderWeights() {
  const el = document.getElementById("weights");
  const entries = Object.entries(weights).sort((a, b) => b[1] - a[1]);
  el.innerHTML = `<div class="pref-row add-weight">
        <input type="text" class="tag-input" placeholder="add tag, e.g. climate" maxlength="80" aria-label="New tag" />
        <span><input type="number" class="weight-input" min="-10" max="10" step="1" value="2" aria-label="New tag weight" />
        <button type="button" class="link" data-add>add</button></span></div>`
    + (entries.length
      ? `<div class="weight-chips">` + entries.map(([t, w]) => `<div class="weight-chip" title="weight ${w >= 0 ? "+" : ""}${w} for #${esc(t)}">
        <span class="w-tag">#${esc(t)}</span>
        <button type="button" class="w-val ${w >= 0 ? "pos" : "neg"}" data-tag="${esc(t)}" title="Adjust weight" aria-label="Weight of #${esc(t)}: ${w}">${w}</button>
        <button type="button" class="w-x" data-del="${esc(t)}" title="Forget this tag" aria-label="Remove #${esc(t)}">\u00d7</button></div>`).join("") + `</div>`
      : `<div class="muted">No tags yet \u2014 click a tag on a story or add one above.</div>`);
  el.querySelectorAll(".w-val").forEach((b) => b.addEventListener("click", () => {
    const tag = b.dataset.tag;
    const input = document.createElement("input");
    input.type = "number"; input.min = "-10"; input.max = "10"; input.step = "1";
    input.value = weights[tag];
    b.replaceWith(input);
    input.focus(); input.select();
    let done = false;
    const commit = () => {
      if (done) return; done = true;
      const v = Math.max(-10, Math.min(10, parseFloat(input.value)));
      if (!isNaN(v) && v !== weights[tag]) {
        const prev = { ...weights };
        weights[tag] = v;
        commitWeights(`#${tag} set to ${v}.`, prev);
      } else {
        renderWeights();
      }
    };
    input.addEventListener("blur", commit);
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); commit(); }
      else if (e.key === "Escape") { e.stopPropagation(); done = true; renderWeights(); }
    });
  }));
  el.querySelectorAll("button[data-del]").forEach((b) => b.addEventListener("click", () => {
    const tag = b.dataset.del;
    const prev = { ...weights };
    delete weights[tag];
    commitWeights(`Removed #${tag}.`, prev);
  }));
  const add = el.querySelector(".add-weight");
  const addTag = () => {
    const tag = normalizeTag(add.querySelector(".tag-input").value);
    const v = Math.max(-10, Math.min(10, parseFloat(add.querySelector(".weight-input").value)));
    if (!tag || isNaN(v)) return;
    const prev = { ...weights };
    weights[tag] = v;
    commitWeights(`Added #${tag} (${v >= 0 ? "+" : ""}${v}).`, prev);
    document.querySelector(".add-weight .tag-input")?.focus();
  };
  add.querySelector("[data-add]").onclick = addTag;
  add.querySelectorAll("input").forEach((i) => i.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); addTag(); }
  }));
  document.getElementById("reset-weights").onclick = async () => {
    if (!Object.keys(weights).length) return;
    if (!(await confirmModal("Reset all tags?", "Remove all explicit tag weights from your tag list?", "Reset"))) return;
    const prev = { ...weights };
    weights = {};
    commitWeights("Cleared all tag weights.", prev);
  };
  syncTagCount();
}

function renderLearned(learned) {
  const el = document.getElementById("learned");
  const entries = Object.entries(learned).filter(([t]) => !(t in weights))
    .sort((a, b) => Math.abs(b[1]) - Math.abs(a[1])).slice(0, 24);
  el.innerHTML = entries.length
    ? `<div class="weight-chips">` + entries.map(([t, w]) => `<button type="button" class="weight-chip learned" data-tag="${esc(t)}" title="Add #${esc(t)} to your tag list">
        <span class="w-tag">#${esc(t)}</span><span class="w-val ${w >= 0 ? "pos" : "neg"}">${w >= 0 ? "+" : ""}${w.toFixed(1)}</span></button>`).join("") + `</div>`
    : `<div class="muted">Nothing learned yet.</div>`;
  el.querySelectorAll("button[data-tag]").forEach((b) => b.addEventListener("click", () => {
    const tag = b.dataset.tag;
    const w = learned[tag];
    const prev = { ...weights };
    weights[tag] = Math.max(-10, Math.min(10, Math.round(w) || Math.sign(w)));
    commitWeights(`Added #${tag} to your tag list.`, prev);
  }));
}

// ==================== Sources (Hidden Sources — Trust column removed, no overflow) ====================
function renderTrust(defaults, feeds) {
  const el = document.getElementById("trust");
  const searchEl = document.getElementById("sources-search");
  const sorted = [...feeds].sort((a, b) => a.title.localeCompare(b.title));

  const draw = () => {
    const q = (searchEl?.value || "").trim().toLowerCase();
    const list = q
      ? sorted.filter((f) => `${f.title} ${f.category || ""}`.toLowerCase().includes(q))
      : sorted;
    if (!list.length) {
      el.innerHTML = `<div class="muted">${feeds.length ? "No sources match." : "No feeds yet."}</div>`;
      return;
    }
    const groups = new Map();
    for (const f of list) {
      const cat = (f.category || "").trim() || "Uncategorized";
      if (!groups.has(cat)) groups.set(cat, []);
      groups.get(cat).push(f);
    }
    const prevScroll = el.querySelector(".source-groups")?.scrollTop || 0;
    const catNames = [...groups.keys()].sort((a, b) =>
      (a === "Uncategorized" ? 1 : 0) - (b === "Uncategorized" ? 1 : 0) || a.localeCompare(b)
    );
    el.innerHTML = `<div class="source-groups">${catNames.map((cat) => {
      const items = groups.get(cat);
      const hiddenCount = items.filter((f) => excluded.has(String(f.id))).length;
      const pillsHtml = items.map((f) => {
        const off = excluded.has(String(f.id));
        return `<button type="button" class="source-pill${off ? " excluded" : ""}" data-feed="${Number(f.id)}" data-exclude aria-pressed="${off}"
          title="${esc(f.title)} — ${off ? "hidden (click to show)" : "visible (click to hide)"}">${esc(f.title)}</button>`;
      }).join("");
      return `<div class="source-group">
        <div class="source-group-head"><span>${esc(cat)}</span> <span class="muted">${items.length}${hiddenCount ? ` · ${hiddenCount} hidden` : ""}</span></div>
        <div class="source-pills">${pillsHtml}</div>
      </div>`;
    }).join("")}</div>`;
    const nextWrap = el.querySelector(".source-groups");
    if (nextWrap && prevScroll) nextWrap.scrollTop = prevScroll;

    el.querySelectorAll("[data-exclude]").forEach((btn) => {
      btn.onclick = () => {
        const id = btn.dataset.feed;
        const name = btn.textContent || "Source";
        const prev = new Set(excluded);
        const nowHidden = !excluded.delete(id);
        if (nowHidden) excluded.add(id);
        draw();
        saveProfileChange(nowHidden ? `Hid "${name}".` : `Shown "${name}".`, {
          rollback: () => { excluded = prev; draw(); },
          undo: () => { excluded = prev; draw(); return saveProfileChange(""); },
        });
      };
    });
  };

  if (searchEl) searchEl.oninput = draw;
  document.getElementById("reset-trust").onclick = () => {
    if (!excluded.size) return;
    const prev = new Set(excluded);
    excluded.clear();
    draw();
    saveProfileChange("All hidden sources shown again.", {
      rollback: () => { excluded = prev; draw(); },
      undo: () => { excluded = prev; draw(); return saveProfileChange(""); },
    });
  };
  draw();
}

function splitInterval(minutes) {
  const m = Math.max(1, Math.min(10080, Math.round(Number(minutes) || 60)));
  if (m % 1440 === 0) return { val: m / 1440, unit: 1440 };
  if (m % 60 === 0) return { val: m / 60, unit: 60 };
  return { val: m, unit: 1 };
}

function renderHeadsUpSchedule() {
  if (!headsUpSchedule) return;
  const el = document.getElementById("headsup-schedule");
  const hintEl = document.getElementById("headsup-hint");
  if (!el) return;
  const parts = [];
  if (headsUpStatus?.personal) parts.push(`${_st("pod.feedPersonal", "For you")}: ${timeAgo(headsUpStatus.personal)}`);
  if (headsUpStatus?.default) parts.push(`${_st("share.everyone", "Everyone")}: ${timeAgo(headsUpStatus.default)}`);
  hintEl.textContent = _st("set.headsupHint", "Automatically regenerate the Quick Heads Up brief on a fixed interval (independent of ntfy).")
    + (parts.length ? ` ${_st("set.headsupLast", "Last generated — {parts}.").replace("{parts}", parts.join(" · "))}` : "");

  const s = headsUpSchedule;
  const { val, unit } = splitInterval(s.interval_minutes);
  el.innerHTML = `
    <div class="report-card${s.enabled ? "" : " off"}">
      <div class="report-row">
        <input type="checkbox" data-f="enabled" title="Enabled" ${s.enabled ? "checked" : ""} />
        <span class="muted">${esc(_st("set.every", "Every"))}</span>
        <input type="number" data-f="val" min="1" max="10080" step="1" value="${val}" aria-label="Interval value" />
        <select data-f="unit" aria-label="Interval unit">${getIntervalUnits().map(([u, lbl]) => `<option value="${u}" ${u === unit ? "selected" : ""}>${esc(lbl)}</option>`).join("")}</select>
        <span class="spacer"></span>
        <button type="button" class="btn" data-act="run" title="Generate Heads-up brief now">${esc(_st("set.runNow", "run now"))}</button>
      </div>
      <div class="report-opts">
        <label class="report-opt"><span>${esc(_st("pod.optFeed", "Feed"))}</span><select data-f="view" aria-label="Heads-up feed">${getHeadsUpViews().map(([v, lbl]) => `<option value="${v}" ${(s.view || "both") === v ? "selected" : ""}>${esc(lbl)}</option>`).join("")}</select></label>
        <label class="report-opt"><span>${esc(_st("pod.optTopStories", "Top stories"))}</span><input type="number" data-f="max_stories" min="3" max="30" step="1" value="${Number(s.max_stories) || 5}" aria-label="Top stories count" /></label>
      </div>
    </div>`;

  const saveSched = (label, prev) => {
    saveProfileChange(label, {
      rollback: () => { headsUpSchedule = prev; renderHeadsUpSchedule(); },
      undo: () => { headsUpSchedule = prev; renderHeadsUpSchedule(); return saveProfileChange(""); },
    });
  };

  const card = el.querySelector(".report-card");
  const valEl = card.querySelector('[data-f="val"]');
  const unitEl = card.querySelector('[data-f="unit"]');
  const syncInterval = () => {
    const prev = { ...s };
    const u = Number(unitEl.value) || 60;
    const maxVal = Math.max(1, Math.floor(10080 / u));
    valEl.max = String(maxVal);
    const v = Math.max(1, Math.min(maxVal, Math.round(Number(valEl.value) || 1)));
    valEl.value = String(v);
    s.interval_minutes = Math.max(1, Math.min(10080, v * u));
    if (s.interval_minutes !== prev.interval_minutes) saveSched("Heads-up interval saved.", prev);
  };
  card.querySelector('[data-f="enabled"]').onchange = (e) => {
    const prev = { ...s };
    s.enabled = e.target.checked;
    card.classList.toggle("off", !s.enabled);
    saveSched(s.enabled ? "Heads-up schedule enabled." : "Heads-up schedule paused.", prev);
  };
  valEl.onchange = syncInterval;
  unitEl.onchange = syncInterval;
  card.querySelector('[data-f="view"]').onchange = (e) => {
    const prev = { ...s };
    s.view = e.target.value;
    saveSched("Heads-up feed updated.", prev);
  };
  card.querySelector('[data-f="max_stories"]').onchange = (e) => {
    const prev = { ...s };
    const v = Number(e.target.value);
    s.max_stories = Math.max(3, Math.min(30, Math.round(isNaN(v) ? 5 : v)));
    e.target.value = String(s.max_stories);
    saveSched("Heads-up story count updated.", prev);
  };
  card.querySelector('[data-act="run"]').onclick = async (e) => {
    e.target.disabled = true;
    e.target.textContent = _st("set.starting", "starting…");
    try {
      const qs = new URLSearchParams({ view: s.view || "both", max_stories: String(s.max_stories || 5) });
      const res = await fetch(`/api/heads-up/refresh?${qs}`, { method: "POST" });
      if (Auth.unauth(res)) return;
      Auth.toast(res.ok ? "Heads-up regeneration started." : `Failed (${res.status})`);
    } catch {
      Auth.toast("Request failed — check server connection.");
    } finally {
      e.target.disabled = false;
      e.target.textContent = _st("set.runNow", "run now");
    }
  };
}

function cloneReports() {
  return reports.map((r) => ({ ...r, days: [...(r.days || [])] }));
}

function saveReports(label, prev) {
  saveProfileChange(label, {
    rollback: prev ? () => { reports = prev; renderReports(); } : null,
    undo: prev ? () => { reports = prev; renderReports(); return saveProfileChange(""); } : null,
  });
}

function renderReports() {
  if (!ntfy) return;
  document.getElementById("ntfy-hint").textContent = ntfy.enabled
    ? `Server time now ${ntfy.server_time}. Changes save automatically.`
    : "ntfy is not configured on the server (NEWS_HEADS_UP_NTFY_URL).";
  const el = document.getElementById("reports");
  const reportLabels = getReportLabels();
  const dayNames = getDayNames();
  const feedViews = getFeedViews();
  const kinds = Object.keys(ntfy.kinds || {}).map((k) => [k, reportLabels[k] || ntfy.kinds[k]]);
  el.innerHTML = reports.length ? reports.map((r, i) => `
    <div class="report-card${r.enabled === false ? " off" : ""}" data-i="${i}">
      <div class="report-row">
        <input type="checkbox" data-f="enabled" title="Enabled" ${r.enabled === false ? "" : "checked"} />
        <select data-f="kind">${kinds.map(([k, label]) => `<option value="${esc(k)}" ${k === r.kind ? "selected" : ""}>${esc(label)}</option>`).join("")}</select>
        <input type="time" data-f="time" value="${esc(r.time)}" required />
        <span class="days">${dayNames.map((d, di) => `<button type="button" class="day${r.days.includes(di) ? " on" : ""}" data-day="${di}" aria-pressed="${r.days.includes(di)}">${d}</button>`).join("")}</span>
        <span class="spacer"></span>
        <button type="button" class="btn" data-act="send" title="${r.kind === "podcast" ? "Generate podcast now with these settings" : "Send this report now"}" ${r.kind === "podcast" || ntfy.enabled ? "" : "disabled"}>${esc(r.kind === "podcast" ? _st("set.runNow", "run now") : _st("set.sendNow", "send now"))}</button>
        <button type="button" class="btn" data-act="del" title="Remove">\u00d7</button>
      </div>
      ${r.kind === "podcast" ? PodcastOptions.renderScheduleOptsHTML(r) : r.kind === "brief" ? `
        <div class="report-opts">
          <label class="report-opt"><span>${esc(_st("pod.optFeed", "Feed"))}</span><select data-f="view" aria-label="Brief feed">${feedViews.map(([v, lbl]) => `<option value="${v}" ${(r.view || "personal") === v ? "selected" : ""}>${esc(lbl)}</option>`).join("")}</select></label>
          <label class="report-opt"><span>${esc(_st("pod.optTopStories", "Top stories"))}</span><input type="number" data-f="max_stories" min="3" max="30" step="1" value="${Number(r.max_stories) || 5}" aria-label="Top stories count" /></label>
        </div>` : ""}
    </div>`).join("")
    : `<div class="muted">${esc(_st("set.noSchedules", "No scheduled reports."))}</div>`;
  el.querySelectorAll(".report-card").forEach((card) => {
    const idx = Number(card.dataset.i);
    const r = reports[idx];
    card.querySelector('[data-f="enabled"]').onchange = (e) => {
      const prev = cloneReports();
      r.enabled = e.target.checked;
      card.classList.toggle("off", !r.enabled);
      saveReports("Schedule updated.", prev);
    };
    card.querySelector('[data-f="kind"]').onchange = (e) => {
      const prev = cloneReports();
      r.kind = e.target.value;
      if (r.kind === "podcast") {
        Object.assign(r, PodcastOptions.defaults(r));
        if (!r.max_stories) delete r.max_stories;
      } else if (r.kind === "brief") {
        delete r.duration_minutes; delete r.language; delete r.style; delete r.daypart; delete r.format;
        delete r.fact_check; delete r.notify; delete r.script_only;
        r.view = r.view || "personal";
        r.max_stories = r.max_stories || 5;
      } else {
        delete r.duration_minutes; delete r.language; delete r.style; delete r.daypart; delete r.format;
        delete r.view; delete r.max_stories; delete r.fact_check; delete r.notify; delete r.script_only;
      }
      renderReports();
      saveReports("Schedule type updated.", prev);
    };
    if (r.kind === "podcast") {
      PodcastOptions.bindScheduleOpts(card, r);
      card.querySelectorAll(".report-opts input, .report-opts select").forEach((ctrl) => {
        ctrl.addEventListener("change", () => saveReports("Podcast schedule saved."));
      });
    } else {
      const bind = (sel, fn) => { const n = card.querySelector(sel); if (n) n.onchange = fn; };
      bind('[data-f="view"]', (e) => { const prev = cloneReports(); r.view = e.target.value; saveReports("Schedule updated.", prev); });
      bind('[data-f="max_stories"]', (e) => {
        const prev = cloneReports();
        const v = Number(e.target.value);
        if (v >= 3 && v <= 50) r.max_stories = Math.round(v);
        else delete r.max_stories;
        saveReports("Schedule updated.", prev);
      });
    }
    card.querySelector('[data-f="time"]').onchange = (e) => {
      const prev = cloneReports();
      r.time = e.target.value;
      saveReports("Schedule time updated.", prev);
    };
    card.querySelectorAll(".day").forEach((b) => b.addEventListener("click", () => {
      const prev = cloneReports();
      const d = Number(b.dataset.day);
      r.days = r.days.includes(d) ? r.days.filter((x) => x !== d) : [...r.days, d].sort();
      b.classList.toggle("on", r.days.includes(d));
      b.setAttribute("aria-pressed", r.days.includes(d));
      saveReports("Schedule days updated.", prev);
    }));
    card.querySelector('[data-act="del"]').onclick = async () => {
      const lbl = reportLabels[r.kind] || r.kind;
      if (!(await confirmModal("Delete schedule?", `Remove the scheduled ${lbl} at ${r.time}?`, "Delete"))) return;
      const prev = cloneReports();
      reports.splice(idx, 1);
      renderReports();
      saveReports("", prev);
      Auth.toast("Schedule deleted.");
    };
    card.querySelector('[data-act="send"]').onclick = async (e) => {
      const idleLabel = r.kind === "podcast" ? _st("set.runNow", "run now") : _st("set.sendNow", "send now");
      e.target.disabled = true;
      e.target.textContent = r.kind === "podcast" ? _st("set.starting", "starting…") : _st("set.sending", "sending…");
      const payload = r.kind === "podcast"
        ? PodcastOptions.toPayload(r)
        : r.kind === "brief"
          ? { view: r.view || "personal", max_stories: r.max_stories || 5 }
          : {};
      try {
        const res = await fetch(`/api/reports/${encodeURIComponent(r.kind)}/send`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        if (Auth.unauth(res)) return;
        Auth.toast(res.ok ? (r.kind === "podcast" ? "Podcast generation started." : "Report sent.") : `Failed: ${(await res.json().catch(() => ({}))).detail || res.status}`);
      } catch {
        Auth.toast("Request failed — check server connection.");
      } finally {
        e.target.disabled = false;
        e.target.textContent = idleLabel;
      }
    };
  });
  document.getElementById("add-report").onclick = () => {
    const prev = cloneReports();
    reports.push({ kind: "pipeline", time: "07:00", days: [0, 1, 2, 3, 4, 5, 6], enabled: true });
    renderReports();
    saveReports("Schedule added.", prev);
  };
}

// ==================== Account (Password, Shares, Sign out) ====================
document.getElementById("pw-change").onclick = async () => {
  const cur = document.getElementById("pw-current");
  const nw = document.getElementById("pw-new");
  if (nw.value.length < 8) return Auth.toast("New password too short (min. 8).");
  const res = await fetch("/api/auth/password", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ current: cur.value, new: nw.value }),
  });
  if (Auth.unauth(res)) return;
  Auth.toast(res.ok ? "Password changed." : res.status === 429 ? "Too many attempts — wait a minute." : "Current password is wrong.");
  if (res.ok) { cur.value = ""; nw.value = ""; }
};

document.getElementById("signout-btn").onclick = async () => {
  await Auth.signOut();
  location.href = "/";
};

async function loadShares() {
  const list = document.getElementById("share-list");
  const data = await api("GET", "/api/share");
  if (!data) { list.textContent = _st("set.unavailable", "(unavailable)"); return; }
  const links = data.links || [];
  if (!links.length) { list.textContent = _st("set.noShares", "You haven't shared anything yet."); return; }
  list.classList.remove("muted");
  list.innerHTML = links.map((l) => `
    <div class="share-row">
      <a href="${esc(safePathOrUrl(l.url))}" target="_blank" rel="noopener">${esc(l.title)}</a>
      <span class="muted" title="${esc(fmtUtc(l.created_at))}">${esc(timeAgo(l.created_at))}</span>
      <button type="button" class="link" data-token="${esc(l.token)}">${esc(_st("set.revoke", "revoke"))}</button>
    </div>`).join("");
  list.querySelectorAll("button[data-token]").forEach((b) => {
    b.onclick = async () => {
      if (!(await confirmModal("Revoke shared link?", "Anyone with this link will no longer be able to open it.", "Revoke"))) return;
      if (!(await api("DELETE", `/api/share/${encodeURIComponent(b.dataset.token)}`))) return;
      b.closest(".share-row").remove();
      if (!list.children.length) list.textContent = _st("set.noShares", "You haven't shared anything yet.");
      Auth.toast("Link revoked.");
    };
  });
}

// ==================== Admin: Users ====================
const userListEl = document.getElementById("user-list");
const addUserForm = document.getElementById("add-user");

function renderUsers(users) {
  const me = Auth.state.user?.id;
  userListEl.innerHTML = `<table class="feeds users">
    <thead><tr><th>User</th><th>Role</th><th>Votes</th><th>Read</th><th>Chats</th><th>Created</th><th></th></tr></thead>
    <tbody>${users.map((u) => `
      <tr data-id="${Number(u.id)}">
        <td><b>${esc(u.name)}</b>${u.id === me ? ` <span class="muted">(you)</span>` : ""}${u.id === 1 ? ` <span class="muted">owner</span>` : ""}</td>
        <td><button type="button" class="toggle role" aria-pressed="${!!u.is_admin}"
              ${u.id === 1 || u.id === me ? "disabled" : ""} title="${u.is_admin ? "Demote to user" : "Promote to admin"}">
              <span class="toggle-track" aria-hidden="true"></span>${u.is_admin ? "admin" : "user"}</button></td>
        <td>${u.votes}</td><td>${u.reads}</td><td>${u.chats}</td>
        <td class="muted nowrap">${esc(fmtShort(u.created_at))}</td>
        <td class="nowrap user-actions">
          <form class="reset-form" hidden>
            <input type="password" name="password" placeholder="New password (min. 8)" minlength="8" autocomplete="new-password" aria-label="New password for ${esc(u.name)}" />
            <button type="submit" class="btn">Save</button>
            <button type="button" class="btn reset-cancel">Cancel</button>
          </form>
          <button type="button" class="btn reset">Set password</button>
          <button type="button" class="btn del" ${u.id === 1 || u.id === me ? "disabled" : ""}>Delete</button>
        </td>
      </tr>`).join("")}</tbody></table>`;

  userListEl.querySelectorAll("tr[data-id]").forEach((row) => {
    const id = Number(row.dataset.id);
    const u = users.find((x) => x.id === id);
    row.querySelector(".role").onclick = async () => {
      const d = await api("PATCH", `/api/admin/users/${id}`, { is_admin: !u.is_admin });
      if (d) renderUsers(d.users);
    };
    const resetBtn = row.querySelector(".reset");
    const resetForm = row.querySelector(".reset-form");
    const pwInput = resetForm.elements.password;
    const closeReset = () => { resetForm.hidden = true; resetForm.reset(); resetBtn.hidden = false; };
    resetBtn.onclick = () => { resetBtn.hidden = true; resetForm.hidden = false; pwInput.focus(); };
    row.querySelector(".reset-cancel").onclick = closeReset;
    pwInput.addEventListener("keydown", (e) => {
      if (e.key === "Escape") { e.preventDefault(); closeReset(); resetBtn.focus(); }
    });
    resetForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      const pw = pwInput.value;
      if (pw.length < 8) return Auth.toast("Password too short (min. 8).");
      const d = await api("PATCH", `/api/admin/users/${id}`, { password: pw });
      if (d) { renderUsers(d.users); Auth.toast(`Password of ${u.name} changed.`); }
    });
    row.querySelector(".del").onclick = async () => {
      if (!(await confirmModal("Delete user?", `Delete ${u.name}? Their preferences, votes, read state, podcasts and chats will be removed.`, "Delete"))) return;
      const d = await api("DELETE", `/api/admin/users/${id}`);
      if (d) renderUsers(d.users);
    };
  });
}

async function loadUsers() {
  const d = await api("GET", "/api/admin/users");
  if (!d) return;
  loadedUsers = true;
  renderUsers(d.users);
}

addUserForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = addUserForm.elements;
  const d = await api("POST", "/api/admin/users", {
    name: f.name.value.trim(), password: f.password.value, is_admin: f.is_admin.checked,
  });
  if (!d) return;
  addUserForm.reset();
  renderUsers(d.users);
  Auth.toast("User created.");
});

// ==================== Admin: Tag Synonyms ====================
const aliasCountEl = document.getElementById("tag-alias-count");
const aliasListEl = document.getElementById("tag-alias-list");
const approveHighBtn = document.getElementById("approve-high-btn");
const approveAllBtn = document.getElementById("approve-all-btn");

async function loadAliases() {
  const d = await api("GET", "/api/admin/tag-aliases?status=pending&limit=100");
  if (!d) return;
  loadedSynonyms = true;
  pendingAliases = d.aliases || [];
  const pending = d.counts?.pending || 0;
  synCountEl.textContent = pending ? String(pending) : "";
  aliasCountEl.textContent = _st("set.aliasCounts", "({p} pending · {a} approved)")
    .replace("{p}", String(pending)).replace("{a}", String(d.counts?.approved || 0));
  const highCount = pendingAliases.filter((a) => (a.similarity || 0) >= 0.88 && (a.confidence || 0) >= 0.90).length;
  approveHighBtn.hidden = highCount === 0;
  approveHighBtn.textContent = _st("set.approveHighN", "Approve ≥ 0.88 ({n})").replace("{n}", String(highCount));
  approveAllBtn.hidden = pendingAliases.length === 0;
  if (!pendingAliases.length) {
    aliasListEl.innerHTML = '<div class="empty">No pending tag synonyms to review.</div>';
    return;
  }
  aliasListEl.innerHTML = `<table class="feeds">
    <thead><tr><th>Alias</th><th>Canonical</th><th>Relation</th><th>Sim / Conf</th><th></th></tr></thead>
    <tbody>${pendingAliases.map((a) => `
      <tr data-alias="${esc(a.alias)}" data-canonical="${esc(a.canonical)}">
        <td>${esc(a.alias)}</td>
        <td><b>${esc(a.canonical)}</b></td>
        <td class="muted">${esc(a.relation || a.method || "")}</td>
        <td class="muted nowrap">${a.similarity != null ? Number(a.similarity).toFixed(2) : "—"} / ${a.confidence != null ? Number(a.confidence).toFixed(2) : "—"}</td>
        <td class="nowrap">
          <button type="button" class="btn approve">Approve</button>
          <button type="button" class="btn reject">Reject</button>
        </td>
      </tr>`).join("")}</tbody></table>`;
  aliasListEl.querySelectorAll("tr[data-alias]").forEach((row) => {
    const payload = (status) => ({ alias: row.dataset.alias, canonical: row.dataset.canonical, status });
    row.querySelector(".approve").onclick = async () => {
      if (await api("POST", "/api/admin/tag-aliases/review", payload("approved"))) loadAliases();
    };
    row.querySelector(".reject").onclick = async () => {
      if (await api("POST", "/api/admin/tag-aliases/review", payload("rejected"))) loadAliases();
    };
  });
}

async function bulkApprove(items) {
  if (!items.length) return;
  const res = await api("POST", "/api/admin/tag-aliases/review-batch", {
    items: items.map((a) => ({ alias: a.alias, canonical: a.canonical, status: "approved" })),
  });
  if (res) {
    Auth.toast(`Approved ${res.changed} tag synonym(s).`);
    loadAliases();
  }
}

approveHighBtn.onclick = () => bulkApprove(
  pendingAliases.filter((a) => (a.similarity || 0) >= 0.88 && (a.confidence || 0) >= 0.90)
);
approveAllBtn.onclick = async () => {
  if (await confirmModal("Approve all shown?", `Approve all ${pendingAliases.length} shown tag synonyms?`, "Approve all")) {
    bulkApprove(pendingAliases);
  }
};

// ==================== Admin: System Tab ====================
const SYS_GROUPS = [
  [
    "ui",
    "Layout & Appearance",
    "Default look and container width for new visitors before they customize their own profile.",
    true,
  ],
  [
    "language",
    "Language & Translation",
    "Server default language, eager translation targets, and when a multi-language story switches its primary language.",
    true,
  ],
  [
    "chat",
    "Story Chat",
    "Controls how much article context and creativity the story chat assistant uses.",
    true,
  ],
  [
    "pipeline",
    "Pipeline & Scheduling",
    "Background ingest cadence, optional AI passes (merge/split/tags/bias), and queue tuning. Defaults work well for most setups.",
    false,
  ],
  [
    "retention",
    "Retention & Long-Term Memory",
    "How long stories, raw articles, and compact StorySkeleton long-term memory are kept before automatic cleanup.",
    false,
  ],
  [
    "ranking",
    "Ranking Algorithm Dials",
    "Fine-tune story scoring. The 6 public weights should sum to 1.00 — leave defaults unless you want to shift feed priorities.",
    false,
  ],
];

const _SYS_RANKING_SUBGROUPS = [
  {
    id: "pub",
    title: "Public score weights (Everyone)",
    keys: ["W_PUB_QUALITY", "W_PUB_COVERAGE", "W_PUB_URGENCY", "W_PUB_IMPACT", "W_PUB_VELOCITY", "W_PUB_STATUS"],
    showSum: true,
  },
  {
    id: "personal",
    title: "Personal “For you” weights",
    keys: ["W_AFFINITY", "W_SEMANTIC", "W_GEO"],
  },
  {
    id: "diversity",
    title: "Diversity & archive window",
    keys: ["DIVERSITY_LAMBDA", "DIVERSITY_OUTLET_DECAY", "STORY_ACTIVE_DAYS"],
  },
];

let sysFilterQuery = "";
let sysOnlyModified = false;
const sysOpenGroups = new Set(SYS_GROUPS.filter((g) => g[3]).map((g) => g[0]));

function _sysOptionLabel(key, opt) {
  const v = String(opt);
  if (key === "DEFAULT_THEME") {
    const found = _THEMES.find(([id]) => id === v);
    return found ? found[1] : v;
  }
  if (key === "DEFAULT_TINT") {
    const found = _TINTS.find(([id]) => id === v);
    return found ? found[1] : v;
  }
  if (key === "USER_LANGUAGE") {
    if (!v) return I18n.uiLang() === "de" ? "Browser-Standard (Auto)" : "Browser default (Auto)";
    if (v === "de") return "Deutsch (DE)";
    if (v === "en") return "English (EN)";
  }
  return v;
}

function syncSystemToDom({ broadcast = false } = {}) {
  const byKey = new Map(sysSettings.map((s) => [s.key, s.value]));
  const sysMsg = {};
  let trChanged = false;
  if (byKey.has("UI_MAX_WIDTH")) {
    const w = byKey.get("UI_MAX_WIDTH");
    applyMaxWidth(w);
    sysMsg.uiMaxWidth = w;
  }
  if (byKey.has("TRANSLATION_ENABLED")) {
    const en = !!byKey.get("TRANSLATION_ENABLED");
    document.documentElement.dataset.translationEnabled = en ? "1" : "0";
    if (translationInfo.enabled !== en) { translationInfo.enabled = en; trChanged = true; }
    sysMsg.translationEnabled = en;
  }
  if (byKey.has("TRANSLATION_TARGETS")) {
    const raw = byKey.get("TRANSLATION_TARGETS");
    const list = Array.isArray(raw) ? raw.map((x) => String(x).trim().toLowerCase()).filter(Boolean)
      : String(raw || "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
    document.documentElement.dataset.translationTargets = list.join(",");
    if ((translationInfo.targets || []).join(",") !== list.join(",")) {
      translationInfo.targets = list;
      trChanged = true;
    }
    sysMsg.translationTargets = list;
  }
  if (byKey.has("USER_LANGUAGE")) {
    const dl = String(byKey.get("USER_LANGUAGE") || "").trim().toLowerCase();
    document.documentElement.dataset.defaultLang = dl;
    sysMsg.defaultLang = dl;
  }
  if (byKey.has("DEFAULT_THEME")) {
    const dt = String(byKey.get("DEFAULT_THEME") || "");
    document.documentElement.dataset.defaultTheme = dt;
    sysMsg.defaultTheme = dt;
  }
  if (byKey.has("DEFAULT_TINT")) {
    const dt = String(byKey.get("DEFAULT_TINT") || "");
    document.documentElement.dataset.defaultTint = dt;
    sysMsg.defaultTint = dt;
  }
  if (byKey.has("TTS_VOICE_SOLO")) ttsSelected.solo = String(byKey.get("TTS_VOICE_SOLO") || "");
  if (byKey.has("TTS_VOICE_HOST1")) ttsSelected.host1 = String(byKey.get("TTS_VOICE_HOST1") || "");
  if (byKey.has("TTS_VOICE_HOST2")) ttsSelected.host2 = String(byKey.get("TTS_VOICE_HOST2") || "");
  const sSolo = document.getElementById("tts-sel-solo");
  const sH1 = document.getElementById("tts-sel-host1");
  const sH2 = document.getElementById("tts-sel-host2");
  const curSolo = getVoiceForLang(ttsSelected.solo, ttsActiveLang);
  const curH1 = getVoiceForLang(ttsSelected.host1, ttsActiveLang);
  const curH2 = getVoiceForLang(ttsSelected.host2, ttsActiveLang);
  if (sSolo) sSolo.value = curSolo;
  if (sH1) sH1.value = curH1;
  if (sH2) sH2.value = curH2;
  const sameBadge = document.getElementById("tts-same-badge");
  if (sameBadge) sameBadge.hidden = !(curH1 && curH1 === curH2);
  document.querySelectorAll(".tts-assign-btn").forEach((b) => {
    const val = b.dataset.role === "solo" ? curSolo : b.dataset.role === "host1" ? curH1 : curH2;
    b.classList.toggle("active", val === b.dataset.voice);
  });
  if (trChanged && profileSectionsEl && Object.keys(profilePrefs).length) {
    renderProfileFields(profilePrefs, homeDefaults);
  }
  if (typeof I18n !== "undefined") I18n.applyDom();
  if (broadcast && typeof broadcastSync === "function") broadcastSync("system", sysMsg);
}

async function updateSystemKey(key, value, label) {
  const prevItem = sysSettings.find((s) => s.key === key);
  const prevVal = prevItem ? prevItem.value : undefined;
  const prevSource = prevItem ? prevItem.source : "default";
  const res = await api("PUT", "/api/admin/system", { updates: { [key]: value } });
  if (!res) return false;
  sysSettings = res.settings || sysSettings;
  sysMmdb = res.mmdb || sysMmdb;
  syncSystemToDom({ broadcast: true });
  renderSystemSettings();
  renderCidrRules();
  if (label) {
    showUndoToast(label, async () => {
      if (prevSource === "db") {
        await updateSystemKey(key, prevVal, "");
      } else {
        const r = await api("DELETE", `/api/admin/system/${encodeURIComponent(key)}`);
        if (r) {
          sysSettings = r.settings || sysSettings;
          syncSystemToDom({ broadcast: true });
          renderSystemSettings();
          renderCidrRules();
        }
      }
    });
  }
  return true;
}

async function resetSystemKey(key) {
  const res = await api("DELETE", `/api/admin/system/${encodeURIComponent(key)}`);
  if (!res) return;
  sysSettings = res.settings || sysSettings;
  syncSystemToDom({ broadcast: true });
  renderSystemSettings();
  renderCidrRules();
  Auth.toast(`Reset ${key} to ${sysSettings.find((s) => s.key === key)?.source || "default"}.`);
}

function _renderSysCard(s) {
  const badge = s.source !== "default"
    ? `<span class="tier-badge tier-${esc(s.source)}" title="Active tier: ${esc(s.source)}${s.env_var ? ` (${s.env_var})` : ""}">${esc(s.source)}</span>`
    : "";
  const resetBtn = s.source === "db"
    ? `<button type="button" class="link sys-reset-one" data-reset="${esc(s.key)}" title="Remove DB override and fall back to ${s.env_value != null ? "env" : "code default"}">reset</button>`
    : "";
  let ctrl = "";
  if (s.key === "UI_MAX_WIDTH") {
    const presets = s.options || ["1200px", "1440px", "1680px", "100%"];
    const isCustom = !presets.includes(String(s.value));
    ctrl = `<div class="width-presets">
      ${presets.map((p) => `<button type="button" class="pill${String(s.value) === p ? " active" : ""}" data-width-preset="${esc(p)}">${esc(p)}</button>`).join("")}
      <input type="text" class="width-custom" data-sys-key="UI_MAX_WIDTH" value="${esc(isCustom ? s.value : "")}" placeholder="Custom (e.g. 1800px)" maxlength="12" />
    </div>`;
  } else if (s.kind === "bool") {
    ctrl = `<label class="check"><input type="checkbox" data-sys-key="${esc(s.key)}" ${s.value ? "checked" : ""} /> <span>${s.value ? "Enabled" : "Disabled"}</span></label>`;
  } else if (s.options && s.options.length) {
    ctrl = `<select data-sys-key="${esc(s.key)}">${s.options.map((o) => `<option value="${esc(o)}"${String(s.value) === String(o) ? " selected" : ""}>${esc(_sysOptionLabel(s.key, o))}</option>`).join("")}</select>`;
  } else if (s.kind === "list") {
    const txt = Array.isArray(s.value) ? s.value.join(", ") : String(s.value || "");
    ctrl = `<input type="text" data-sys-key="${esc(s.key)}" data-kind="list" value="${esc(txt)}" />`;
  } else {
    const typeAttr = (s.kind === "int" || s.kind === "float") ? "number" : "text";
    const minA = s.min != null ? ` min="${s.min}"` : "";
    const maxA = s.max != null ? ` max="${s.max}"` : "";
    const stepA = s.step != null ? ` step="${s.step}"` : "";
    ctrl = `<input type="${typeAttr}" data-sys-key="${esc(s.key)}" data-kind="${esc(s.kind)}" value="${esc(s.value)}"${minA}${maxA}${stepA} />`;
  }
  const defHint = (s.kind === "int" || s.kind === "float") && s.code_default != null
    ? `<span class="sys-default-hint">default: ${esc(s.code_default)}</span>`
    : "";
  return `<div class="sys-item${s.source !== "default" ? " sys-item-modified" : ""}">
    <div class="sys-item-head">
      <span class="sys-item-label">${esc(s.label)} ${badge}</span>
      <span class="sys-item-actions">${defHint}${resetBtn}</span>
    </div>
    <div class="hint">${esc(s.description)}</div>
    <div class="sys-item-ctrl">${ctrl}</div>
  </div>`;
}

function _renderSysToggleRow(s) {
  const badge = s.source !== "default"
    ? `<span class="tier-badge tier-${esc(s.source)}" title="Active tier: ${esc(s.source)}${s.env_var ? ` (${s.env_var})` : ""}">${esc(s.source)}</span>`
    : "";
  const resetBtn = s.source === "db"
    ? `<button type="button" class="link sys-reset-one" data-reset="${esc(s.key)}">reset</button>`
    : "";
  return `<div class="sys-toggle-row${s.source !== "default" ? " sys-item-modified" : ""}">
    <label class="check sys-toggle-check">
      <input type="checkbox" data-sys-key="${esc(s.key)}" ${s.value ? "checked" : ""} />
      <span class="sys-toggle-text">
        <span class="sys-item-label">${esc(s.label)} ${badge}</span>
        <span class="hint">${esc(s.description)}</span>
      </span>
    </label>
    ${resetBtn}
  </div>`;
}

function renderSystemSettings() {
  const root = document.getElementById("sys-settings-root");
  if (!root) return;

  // Build toolbar once so typing in the search box keeps focus across re-renders.
  let bodyEl = document.getElementById("sys-groups-body");
  if (!bodyEl) {
    root.innerHTML = `
      <div class="sys-toolbar">
        <input type="search" id="sys-filter-input" class="sys-filter-input" placeholder="Filter settings…" aria-label="Filter system settings" value="${esc(sysFilterQuery)}" />
        <button type="button" class="pill${sysOnlyModified ? " active" : ""}" id="sys-filter-modified" aria-pressed="${sysOnlyModified}"></button>
      </div>
      <div id="sys-groups-body"></div>`;
    bodyEl = document.getElementById("sys-groups-body");
    document.getElementById("sys-filter-input").oninput = (e) => {
      sysFilterQuery = e.target.value;
      renderSystemSettings();
    };
    document.getElementById("sys-filter-modified").onclick = () => {
      sysOnlyModified = !sysOnlyModified;
      renderSystemSettings();
    };
  }

  const visibleSettings = sysSettings.filter((s) => s.group !== "tts" && s.group !== "network");
  const modifiedTotal = visibleSettings.filter((s) => s.source !== "default").length;
  const modBtn = document.getElementById("sys-filter-modified");
  if (modBtn) {
    modBtn.textContent = _st("set.modOnlyN", "Modified only ({n})").replace("{n}", String(modifiedTotal));
    modBtn.classList.toggle("active", sysOnlyModified);
    modBtn.setAttribute("aria-pressed", String(sysOnlyModified));
  }

  const q = sysFilterQuery.trim().toLowerCase();
  const matches = (s) => {
    if (sysOnlyModified && s.source === "default") return false;
    if (!q) return true;
    return `${s.label} ${s.key} ${s.description}`.toLowerCase().includes(q);
  };

  const byGroup = new Map();
  for (const s of visibleSettings) {
    if (!matches(s)) continue;
    if (!byGroup.has(s.group)) byGroup.set(s.group, []);
    byGroup.get(s.group).push(s);
  }

  const filtering = !!q || sysOnlyModified;
  const groupsHtml = SYS_GROUPS.filter(([gid]) => byGroup.has(gid)).map(([gid, gtitle, gdesc]) => {
    const items = byGroup.get(gid);
    const modCount = items.filter((s) => s.source !== "default").length;
    const isOpen = filtering || sysOpenGroups.has(gid);
    const meta = `${items.length} ${items.length === 1 ? "setting" : "settings"}`
      + (modCount ? ` · <span class="sys-mod-count">${modCount} modified</span>` : "");

    let inner = "";
    if (gid === "pipeline") {
      const bools = items.filter((s) => s.kind === "bool");
      const others = items.filter((s) => s.kind !== "bool");
      if (bools.length) {
        inner += `<div class="sys-toggle-list">${bools.map(_renderSysToggleRow).join("")}</div>`;
      }
      if (others.length) {
        inner += `<div class="sys-grid">${others.map(_renderSysCard).join("")}</div>`;
      }
    } else if (gid === "ranking") {
      const byKey = new Map(items.map((s) => [s.key, s]));
      const used = new Set();
      for (const sub of _SYS_RANKING_SUBGROUPS) {
        const subItems = sub.keys.map((k) => byKey.get(k)).filter(Boolean);
        if (!subItems.length) continue;
        subItems.forEach((s) => used.add(s.key));
        let sumBadge = "";
        if (sub.showSum) {
          const pubSum = sub.keys.reduce((acc, k) => {
            const full = visibleSettings.find((x) => x.key === k);
            return acc + (Number(full?.value) || 0);
          }, 0);
          const off = Math.abs(pubSum - 1.0) > 0.015;
          sumBadge = `<span class="sys-sum-pill${off ? " warn" : ""}" title="Recommended total is 1.00">Sum: ${pubSum.toFixed(2)}</span>`;
        }
        inner += `<div class="sys-subgroup">
          <div class="sys-subgroup-head"><span>${esc(sub.title)}</span>${sumBadge}</div>
          <div class="sys-grid">${subItems.map(_renderSysCard).join("")}</div>
        </div>`;
      }
      const rest = items.filter((s) => !used.has(s.key));
      if (rest.length) inner += `<div class="sys-grid">${rest.map(_renderSysCard).join("")}</div>`;
    } else {
      inner = `<div class="sys-grid">${items.map(_renderSysCard).join("")}</div>`;
    }

    return `<details class="sys-group sys-details" data-sys-group="${esc(gid)}"${isOpen ? " open" : ""}>
      <summary class="sys-group-summary">
        <span class="sys-group-title">${esc(gtitle)}</span>
        <span class="sys-group-meta">${meta}</span>
      </summary>
      <p class="hint sys-group-desc">${esc(gdesc)}</p>
      ${inner}
    </details>`;
  }).join("");

  bodyEl.innerHTML = groupsHtml || '<div class="muted sys-empty">No settings match the current filter.</div>';

  bodyEl.querySelectorAll("details[data-sys-group]").forEach((det) => {
    det.addEventListener("toggle", () => {
      if (filtering) return;
      if (det.open) sysOpenGroups.add(det.dataset.sysGroup);
      else sysOpenGroups.delete(det.dataset.sysGroup);
    });
  });

  bodyEl.querySelectorAll("[data-reset]").forEach((b) => {
    b.onclick = () => resetSystemKey(b.dataset.reset);
  });
  bodyEl.querySelectorAll("[data-width-preset]").forEach((b) => {
    b.onclick = () => updateSystemKey("UI_MAX_WIDTH", b.dataset.widthPreset, `Container width set to ${b.dataset.widthPreset}.`);
  });
  bodyEl.querySelectorAll("[data-sys-key]").forEach((el) => {
    const key = el.dataset.sysKey;
    const spec = sysSettings.find((s) => s.key === key);
    if (!spec) return;
    if (el.type === "checkbox") {
      el.onchange = () => updateSystemKey(key, el.checked, `${spec.label} ${el.checked ? "enabled" : "disabled"}.`);
    } else if (el.tagName === "SELECT") {
      el.onchange = () => updateSystemKey(key, el.value, `${spec.label} updated.`);
    } else {
      bindDebouncedInput(el, (nextRaw) => {
        const trimmed = nextRaw.trim();
        if (key === "UI_MAX_WIDTH" && !trimmed) return;
        let val;
        if (spec.kind === "list") {
          val = trimmed.split(",").map((x) => x.trim()).filter(Boolean);
        } else if (spec.kind === "int" || spec.kind === "float") {
          if (!/^-?\d+(?:\.\d+)?$/.test(trimmed)) return;
          const num = Number(trimmed);
          if (!Number.isFinite(num)) return;
          if (spec.kind === "int" && !Number.isInteger(num)) return;
          val = num;
        } else {
          val = trimmed;
        }
        updateSystemKey(key, val, `${spec.label} saved.`);
      });
    }
  });
}

document.getElementById("sys-reset-all").onclick = async () => {
  if (!(await confirmModal("Reset all DB overrides?", "Delete all admin DB overrides and fall back to Env / Code defaults?", "Reset all"))) return;
  const res = await api("DELETE", "/api/admin/system");
  if (!res) return;
  sysSettings = res.settings || [];
  syncSystemToDom({ broadcast: true });
  renderSystemSettings();
  renderCidrRules();
  Auth.toast("All DB overrides reset.");
};

async function loadTtsVoices() {
  const root = document.getElementById("sys-tts-root");
  if (!root) return;
  root.innerHTML = '<div class="muted">Fetching voices from TTS server…</div>';
  const d = await api("GET", "/api/admin/tts/voices");
  if (!d) { root.innerHTML = '<div class="muted">Could not load TTS voices.</div>'; return; }
  ttsVoices = d.voices || [];
  ttsSelected = { ...(d.selected || { solo: "", host1: "", host2: "" }) };
  renderTtsPanel(d.error || "", d.tts_url_configured);
}

let ttsActiveLang = "de";
let ttsShowAllLangs = false;
let ttsSearchQuery = "";

const _TTS_SAMPLES = {
  de: "Guten Morgen! Hier ist dein kurzes Nachrichten-Update mit den wichtigsten Meldungen des Tages.",
  en: "Good morning! Here is your brief news update with the most important stories of the day.",
};

function parseVoiceMap(spec) {
  const raw = String(spec || "").trim();
  if (!raw) return {};
  const parts = raw.split(",").map((s) => s.trim()).filter(Boolean);
  const re = /^([a-z]{2,3})\s*:\s*(.*)$/i;
  if (!parts.some((p) => re.test(p))) return { "": raw };
  const out = {};
  for (const p of parts) {
    const m = p.match(re);
    if (m) {
      const val = m[2].trim();
      if (val) out[m[1].toLowerCase()] = val;
    } else if (p) {
      out[""] = p;
    }
  }
  return out;
}

function getVoiceForLang(spec, lang) {
  const map = parseVoiceMap(spec);
  const code = String(lang || "").trim().toLowerCase().slice(0, 2);
  if (code && map[code]) return map[code];
  return map[""] || "";
}

function setVoiceForLang(spec, lang, voiceId) {
  const map = parseVoiceMap(spec);
  const code = String(lang || "").trim().toLowerCase().slice(0, 2);
  if (voiceId) map[code] = voiceId;
  else delete map[code];
  const entries = Object.entries(map).filter(([, v]) => !!v);
  if (!entries.length) return "";
  if (entries.length === 1 && entries[0][0] === "") return entries[0][1];
  return entries.map(([k, v]) => (k ? `${k}:${v}` : v)).join(",");
}

function renderTtsPanel(errMsg = "", configured = false) {
  const root = document.getElementById("sys-tts-root");
  if (!root) return;
  const _t = (k, fb) => (typeof I18n !== "undefined" ? I18n.t(k, fb) : fb);
  const hasLangMeta = ttsVoices.some((v) => !!(v.language || "").trim());
  const opts = (selected) => {
    const list = ttsVoices.length
      ? ttsVoices
      : (selected ? [{ id: selected, name: selected, language: "" }] : []);
    return `<option value="">${esc(_t("tts.serverDefault", "(server default)"))}</option>`
      + list.map((v) => `<option value="${esc(v.id)}"${v.id === selected ? " selected" : ""}>${esc(v.name)}${v.language ? ` (${esc(v.language)})` : ""}</option>`).join("");
  };
  const langUp = ttsActiveLang.toUpperCase();
  const curSolo = getVoiceForLang(ttsSelected.solo, ttsActiveLang);
  const curH1 = getVoiceForLang(ttsSelected.host1, ttsActiveLang);
  const curH2 = getVoiceForLang(ttsSelected.host2, ttsActiveLang);
  const sameHost = curH1 && curH1 === curH2;
  const sampleText = _TTS_SAMPLES[ttsActiveLang] || _TTS_SAMPLES.de;
  const hintHtml = esc(_t("tts.multilingualHint", "Assigns Solo / H1 / H2 and previews for {lang} (server voices are multilingual)."))
    .replace("{lang}", `<strong id="tts-lang-badge">${esc(langUp)}</strong>`);
  root.innerHTML = `
    ${errMsg ? `<p class="hint text-warn">${esc(errMsg)}</p>` : ""}
    <div class="toolbar toolbar-compact tts-filter-bar">
      <div class="segmented" id="tts-active-lang-pills" role="group" aria-label="Voice language to configure and preview">
        <button type="button" class="${ttsActiveLang === "de" ? "active" : ""}" data-al="de">Deutsch (DE)</button>
        <button type="button" class="${ttsActiveLang === "en" ? "active" : ""}" data-al="en">English (EN)</button>
      </div>
      ${hasLangMeta ? `
      <label class="check pref-check">
        <input type="checkbox" id="tts-show-all-langs"${ttsShowAllLangs ? " checked" : ""} /> ${esc(_t("tts.showAllLangs", "Show all languages"))}
      </label>` : `<span class="hint">${hintHtml}</span>`}
    </div>
    <div class="field-row">
      <label class="field"><span>${esc(_t("tts.soloVoice", "Solo speaker voice"))} (<span class="tts-lang-tag">${esc(langUp)}</span>)</span>
        <select id="tts-sel-solo">${opts(curSolo)}</select>
      </label>
      <label class="field"><span>${esc(_t("tts.host1Voice", "Podcast speaker 1"))} (<span class="tts-lang-tag">${esc(langUp)}</span>)</span>
        <select id="tts-sel-host1">${opts(curH1)}</select>
      </label>
      <label class="field"><span>${esc(_t("tts.host2Voice", "Podcast speaker 2"))} (<span class="tts-lang-tag">${esc(langUp)}</span>) <span class="exp-badge" id="tts-same-badge"${sameHost ? "" : " hidden"}>${esc(_t("tts.sameVoice", "same voice"))}</span></span>
        <select id="tts-sel-host2">${opts(curH2)}</select>
      </label>
    </div>
    <div class="tts-tester">
      <label class="field"><span>${esc(_t("tts.previewText", "Preview sample text"))} (<span class="tts-lang-tag">${esc(langUp)}</span>)</span>
        <textarea id="tts-sample-text" rows="2" maxlength="500">${esc(sampleText)}</textarea>
      </label>
      <div class="toolbar toolbar-compact tts-filter-bar">
        <input type="search" id="tts-search" value="${esc(ttsSearchQuery)}" placeholder="${esc(_t("tts.filterVoices", "Filter voices…"))}" maxlength="60" />
        <button type="button" class="btn primary" id="tts-gen-all" ${ttsVoices.length ? "" : "disabled"}>${esc(_t("tts.generateShown", "Generate shown"))}</button>
        <button type="button" class="btn" id="tts-stop-gen" hidden>${esc(_t("tts.stop", "Stop"))}</button>
        <span class="muted" id="tts-gen-status">${configured ? `${ttsVoices.length} voice(s)` : "Set NEWS_TTS_URL in .env to discover voices."}</span>
      </div>
      <div class="tts-voice-list" id="tts-voice-list"></div>
    </div>`;

  const syncRoleHighlights = () => {
    const up = ttsActiveLang.toUpperCase();
    root.querySelectorAll(".tts-lang-tag").forEach((el) => { el.textContent = up; });
    const badge = document.getElementById("tts-lang-badge");
    if (badge) badge.textContent = up;
    const solo = getVoiceForLang(ttsSelected.solo, ttsActiveLang);
    const h1 = getVoiceForLang(ttsSelected.host1, ttsActiveLang);
    const h2 = getVoiceForLang(ttsSelected.host2, ttsActiveLang);
    const sSolo = document.getElementById("tts-sel-solo");
    const sH1 = document.getElementById("tts-sel-host1");
    const sH2 = document.getElementById("tts-sel-host2");
    if (sSolo) sSolo.value = solo;
    if (sH1) sH1.value = h1;
    if (sH2) sH2.value = h2;
    const sameEl = document.getElementById("tts-same-badge");
    if (sameEl) sameEl.hidden = !(h1 && h1 === h2);
    root.querySelectorAll(".tts-assign-btn").forEach((b) => {
      const val = b.dataset.role === "solo" ? solo : b.dataset.role === "host1" ? h1 : h2;
      b.classList.toggle("active", val === b.dataset.voice);
    });
  };
  const assignVoice = async (role, voiceId) => {
    const meta = {
      solo: ["TTS_VOICE_SOLO", "Solo voice"],
      host1: ["TTS_VOICE_HOST1", "Podcast speaker 1"],
      host2: ["TTS_VOICE_HOST2", "Podcast speaker 2"],
    }[role];
    if (!meta) return;
    const prev = ttsSelected[role];
    const nextSpec = setVoiceForLang(prev, ttsActiveLang, voiceId);
    ttsSelected[role] = nextSpec;
    syncRoleHighlights();
    const lbl = `${meta[1]} (${ttsActiveLang.toUpperCase()}) set to ${voiceId || "default"}.`;
    const ok = await updateSystemKey(meta[0], nextSpec, lbl);
    if (!ok) {
      ttsSelected[role] = prev;
      syncRoleHighlights();
    }
  };

  const bindSel = (id, role) => {
    const el = document.getElementById(id);
    if (el) el.onchange = () => assignVoice(role, el.value);
  };
  bindSel("tts-sel-solo", "solo");
  bindSel("tts-sel-host1", "host1");
  bindSel("tts-sel-host2", "host2");

  const getFilteredVoices = () => {
    const q = ttsSearchQuery.trim().toLowerCase();
    return ttsVoices.filter((v) => {
      const lang = (v.language || "").toLowerCase();
      if (hasLangMeta && !ttsShowAllLangs) {
        const parts = lang.split(",").map((s) => s.trim()).filter(Boolean);
        if (!parts.some((p) => p.startsWith(ttsActiveLang))) return false;
      }
      if (q && !`${v.name} ${v.id} ${lang}`.toLowerCase().includes(q)) return false;
      return true;
    });
  };

  const ttsPreviewUrls = new Map();
  window.addEventListener("pagehide", () => {
    for (const u of ttsPreviewUrls.values()) URL.revokeObjectURL(u);
    ttsPreviewUrls.clear();
  }, { once: true });

  const mountPreviewPlayer = (playerSlot, url, { autoplay = false } = {}) => {
    if (!playerSlot) return;
    playerSlot.innerHTML = "";
    const audio = document.createElement("audio");
    audio.controls = true;
    audio.preload = "metadata";
    audio.src = url;
    audio.addEventListener("play", () => {
      root.querySelectorAll(".tts-voice-player audio").forEach((other) => {
        if (other !== audio && !other.paused) other.pause();
      });
    });
    playerSlot.appendChild(audio);
    if (autoplay) audio.play().catch(() => {});
  };

  const synthOne = async (voiceId, { autoplay = false } = {}) => {
    const row = root.querySelector(`.tts-voice-row[data-voice="${CSS.escape(voiceId)}"]`);
    const playerSlot = row?.querySelector(".tts-voice-player");
    const text = document.getElementById("tts-sample-text")?.value?.trim() || "";
    if (!text) return Auth.toast("Sample text must not be empty.");
    if (playerSlot) playerSlot.innerHTML = '<span class="muted">generating…</span>';
    const lang = ttsActiveLang;
    const res = await fetch("/api/admin/tts/preview", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ voice: voiceId, text, lang }),
    });
    if (!res.ok) {
      if (playerSlot) playerSlot.innerHTML = `<span class="ent-neg">failed (${res.status})</span>`;
      return false;
    }
    const blob = await res.blob();
    const cacheKey = `${lang}:${voiceId}`;
    const prevUrl = ttsPreviewUrls.get(cacheKey);
    if (prevUrl) URL.revokeObjectURL(prevUrl);
    const url = URL.createObjectURL(blob);
    ttsPreviewUrls.set(cacheKey, url);
    mountPreviewPlayer(playerSlot, url, { autoplay });
    return true;
  };

  const drawVoiceRows = () => {
    const listEl = document.getElementById("tts-voice-list");
    const shown = getFilteredVoices();
    const genAllBtn = document.getElementById("tts-gen-all");
    if (genAllBtn) {
      genAllBtn.textContent = _st("set.ttsGenShownN", "Generate shown ({n})").replace("{n}", String(shown.length));
      genAllBtn.disabled = !shown.length;
    }
    if (!shown.length) {
      listEl.innerHTML = `<div class="muted">${esc(_st("set.ttsNoMatch", "No voices match the current filter."))}</div>`;
      return;
    }
    const vGroups = new Map();
    for (const v of shown) {
      const lg = (v.language || (hasLangMeta ? "other" : "voices")).trim().toUpperCase();
      if (!vGroups.has(lg)) vGroups.set(lg, []);
      vGroups.get(lg).push(v);
    }
    const prevVoiceScroll = listEl.querySelector(".source-groups")?.scrollTop || 0;
    const langKeys = [...vGroups.keys()].sort((a, b) =>
      (a === "OTHER" ? 1 : 0) - (b === "OTHER" ? 1 : 0) || a.localeCompare(b)
    );
    const curSoloRow = getVoiceForLang(ttsSelected.solo, ttsActiveLang);
    const curH1Row = getVoiceForLang(ttsSelected.host1, ttsActiveLang);
    const curH2Row = getVoiceForLang(ttsSelected.host2, ttsActiveLang);
    listEl.innerHTML = `<div class="source-groups">${langKeys.map((lg) => `
      <div class="source-group">
        <div class="source-group-head"><span>${esc(lg)}</span> <span class="muted">${vGroups.get(lg).length}</span></div>
        <div class="voice-pills">${vGroups.get(lg).map((v) => `
          <div class="voice-pill tts-voice-row" data-voice="${esc(v.id)}">
            <span class="voice-pill-name" title="${esc(v.name)}">${esc(v.name)}</span>
            <span class="tts-quick-assign">
              <button type="button" class="pill tts-assign-btn${curSoloRow === v.id ? " active" : ""}" data-role="solo" data-voice="${esc(v.id)}" title="Use as Solo speaker (${esc(ttsActiveLang.toUpperCase())})">Solo</button>
              <button type="button" class="pill tts-assign-btn${curH1Row === v.id ? " active" : ""}" data-role="host1" data-voice="${esc(v.id)}" title="Use as Podcast speaker 1 (${esc(ttsActiveLang.toUpperCase())})">H1</button>
              <button type="button" class="pill tts-assign-btn${curH2Row === v.id ? " active" : ""}" data-role="host2" data-voice="${esc(v.id)}" title="Use as Podcast speaker 2 (${esc(ttsActiveLang.toUpperCase())})">H2</button>
              <button type="button" class="pill tts-play-one" data-voice="${esc(v.id)}" title="Preview voice (${esc(ttsActiveLang.toUpperCase())})">▶</button>
            </span>
            <span class="tts-voice-player"></span>
          </div>`).join("")}</div>
      </div>`).join("")}</div>`;
    const nextVoiceWrap = listEl.querySelector(".source-groups");
    if (nextVoiceWrap && prevVoiceScroll) nextVoiceWrap.scrollTop = prevVoiceScroll;
    listEl.querySelectorAll(".tts-voice-row").forEach((row) => {
      const existingUrl = ttsPreviewUrls.get(`${ttsActiveLang}:${row.dataset.voice}`);
      if (existingUrl) mountPreviewPlayer(row.querySelector(".tts-voice-player"), existingUrl);
    });
    listEl.querySelectorAll(".tts-play-one").forEach((b) => {
      b.onclick = () => synthOne(b.dataset.voice, { autoplay: true });
    });
    listEl.querySelectorAll(".tts-assign-btn").forEach((b) => {
      b.onclick = () => assignVoice(b.dataset.role, b.dataset.voice);
    });
  };

  root.querySelectorAll("#tts-active-lang-pills button[data-al]").forEach((b) => {
    b.onclick = () => {
      const prevLang = ttsActiveLang;
      ttsActiveLang = b.dataset.al;
      root.querySelectorAll("#tts-active-lang-pills button").forEach((x) => x.classList.toggle("active", x === b));
      const ta = document.getElementById("tts-sample-text");
      if (ta && (ta.value.trim() === _TTS_SAMPLES[prevLang] || !ta.value.trim())) {
        ta.value = _TTS_SAMPLES[ttsActiveLang] || _TTS_SAMPLES.de;
      }
      syncRoleHighlights();
      drawVoiceRows();
    };
  });
  const showAllEl = document.getElementById("tts-show-all-langs");
  if (showAllEl) {
    showAllEl.onchange = () => {
      ttsShowAllLangs = showAllEl.checked;
      drawVoiceRows();
    };
  }
  const searchEl = document.getElementById("tts-search");
  if (searchEl) {
    searchEl.oninput = () => {
      ttsSearchQuery = searchEl.value;
      drawVoiceRows();
    };
  }
  drawVoiceRows();

  const genAllBtn = document.getElementById("tts-gen-all");
  const stopBtn = document.getElementById("tts-stop-gen");
  const genStatus = document.getElementById("tts-gen-status");
  if (genAllBtn) {
    genAllBtn.onclick = async () => {
      const shown = getFilteredVoices();
      ttsStopRequested = false;
      genAllBtn.disabled = true;
      stopBtn.hidden = false;
      let done = 0;
      for (const v of shown) {
        if (ttsStopRequested) break;
        genStatus.textContent = _st("set.ttsGenProgress", "Generating {d}/{t}: {name}…")
          .replace("{d}", String(done + 1)).replace("{t}", String(shown.length)).replace("{name}", v.name);
        await synthOne(v.id);
        done += 1;
      }
      genStatus.textContent = (ttsStopRequested
        ? _st("set.ttsGenStopped", "Stopped after {d}/{t}.")
        : _st("set.ttsGenDone", "Generated {d}/{t} voices."))
        .replace("{d}", String(done)).replace("{t}", String(shown.length));
      genAllBtn.disabled = false;
      stopBtn.hidden = true;
    };
  }
  if (stopBtn) stopBtn.onclick = () => { ttsStopRequested = true; };
}

document.getElementById("tts-reload-voices").onclick = loadTtsVoices;

function getCidrList() {
  const item = sysSettings.find((s) => s.key === "CIDR_LABELS");
  return Array.isArray(item?.value) ? item.value.map((r) => ({ ...r })) : [];
}

function renderCidrRules() {
  const root = document.getElementById("sys-cidr-root");
  if (!root) return;
  const rules = getCidrList();
  if (!rules.length) {
    root.innerHTML = '<div class="muted">No custom CIDR labels yet (built-in private networks like 10.0.0.0/8 are recognized automatically).</div>';
    return;
  }
  root.innerHTML = `<div class="cidr-list">${rules.map((r, i) => `
    <div class="cidr-row" data-i="${i}">
      <input type="text" class="cidr-net" value="${esc(r.cidr)}" placeholder="10.0.0.0/8" />
      <input type="text" class="cidr-lbl" value="${esc(r.label)}" placeholder="Home LAN" maxlength="60" />
      <button type="button" class="btn cidr-del" title="Remove">\u00d7</button>
    </div>`).join("")}</div>`;

  const saveList = (next, msg) => updateSystemKey("CIDR_LABELS", next, msg);
  root.querySelectorAll(".cidr-row").forEach((row) => {
    const i = Number(row.dataset.i);
    const orig = { cidr: rules[i].cidr, label: rules[i].label };
    const netEl = row.querySelector(".cidr-net");
    const lblEl = row.querySelector(".cidr-lbl");
    const commit = (e) => {
      // Do not tear down the row while focus moves between its own CIDR and label inputs.
      if (e?.relatedTarget && row.contains(e.relatedTarget)) return;
      const cidr = netEl.value.trim();
      const label = lblEl.value.trim();
      if (!cidr || !label || (cidr === orig.cidr && label === orig.label)) return;
      const next = getCidrList();
      next[i] = { cidr, label };
      saveList(next, "CIDR label saved.");
    };
    netEl.addEventListener("blur", commit);
    lblEl.addEventListener("blur", commit);
    row.querySelector(".cidr-del").onclick = async () => {
      if (!(await confirmModal("Remove CIDR rule?", `Remove rule ${rules[i].cidr} (${rules[i].label})?`, "Remove"))) return;
      const next = getCidrList();
      next.splice(i, 1);
      saveList(next, "CIDR rule removed.");
    };
  });
}

document.getElementById("cidr-add-btn").onclick = () => {
  const next = getCidrList();
  next.push({ cidr: "10.0.0.0/8", label: "Home LAN" });
  updateSystemKey("CIDR_LABELS", next, "CIDR rule added.");
};

async function loadJobs() {
  const root = document.getElementById("sys-jobs-root");
  const mmdbHint = document.getElementById("sys-mmdb-hint");
  if (!root) return;
  const d = await api("GET", "/api/admin/jobs");
  if (!d) return;
  const list = d.jobs || [];
  const mmdb = d.mmdb || sysMmdb;
  if (mmdb && mmdbHint) {
    const sz = mmdb.present ? `${(mmdb.size_bytes / (1024 * 1024)).toFixed(1)} MB` : _st("set.mmdbNotFound", "not found");
    const tok = mmdb.token_configured ? _st("set.mmdbConfigured", "configured") : _st("set.mmdbMissing", "missing in .env");
    mmdbHint.textContent = _st("set.mmdbHint", "Local IPinfo MMDB: {sz} ({backend}, token {tok}).")
      .replace("{sz}", sz).replace("{backend}", mmdb.reader_backend).replace("{tok}", tok);
  }
  const t = (k, fb) => (typeof I18n !== "undefined" ? I18n.t(k, fb) : fb);
  root.innerHTML = `<table class="feeds mobile-cards">
    <thead><tr><th>${esc(t("job.colJob", "Job"))}</th><th>${esc(t("job.colStatus", "Status"))}</th><th>${esc(t("job.colProgress", "Progress / Result"))}</th><th>${esc(t("job.colLastRun", "Last run"))}</th><th></th></tr></thead>
    <tbody>${list.map((j) => {
      const lbl = t(`job.${j.job_name}.label`, j.label);
      const desc = t(`job.${j.job_name}.desc`, j.description);
      const stLbl = t(`job.status.${j.status}`, String(j.status || "").toUpperCase());
      return `
      <tr data-job="${esc(j.job_name)}">
        <td data-label="${esc(t("job.colJob", "Job"))}"><b>${esc(lbl)}</b><div class="hint">${esc(desc)}</div></td>
        <td data-label="${esc(t("job.colStatus", "Status"))}"><span class="job-badge job-${esc(j.status)}">${esc(stLbl)}</span></td>
        <td data-label="${esc(t("job.colProgress", "Progress"))}">${j.last_error ? `<span class="ent-neg">${esc(j.last_error)}</span>` : esc(j.progress || "–")}</td>
        <td data-label="${esc(t("job.colLastRun", "Last run"))}" class="muted nowrap">${j.last_run_at ? esc(timeAgo(j.last_run_at)) : esc(t("common.never", "never"))}</td>
        <td class="nowrap"><button type="button" class="btn job-run" ${j.status === "running" ? "disabled" : ""}>${j.status === "running" ? esc(t("job.running", "Running…")) : esc(t("job.runNow", "Run now"))}</button></td>
      </tr>`;
    }).join("")}</tbody></table>`;

  root.querySelectorAll(".job-run").forEach((b) => {
    b.onclick = async () => {
      const name = b.closest("tr").dataset.job;
      b.disabled = true;
      b.textContent = _st("set.jobStarting", "Starting…");
      const res = await api("POST", `/api/admin/jobs/${encodeURIComponent(name)}/run`);
      if (res) {
        Auth.toast(res.started ? `Job "${name}" started.` : `Job "${name}" is already running.`);
        loadJobs();
      }
    };
  });

  clearTimeout(jobsPollTimer);
  if (list.some((j) => j.status === "running") && activeTab === "system") {
    jobsPollTimer = setTimeout(loadJobs, 2500);
  }
}

document.getElementById("jobs-refresh-btn").onclick = loadJobs;

async function loadSystemTab() {
  loadedSystem = true;
  const d = await api("GET", "/api/admin/system");
  if (d) {
    sysSettings = d.settings || [];
    sysMmdb = d.mmdb || null;
    renderSystemSettings();
    renderCidrRules();
  }
  loadTtsVoices();
  loadJobs();
}

// ==================== User: 2D Tag Interest Map & Reading Mirror ====================
async function loadTagInsights() {
  const root = document.getElementById("tag-insights-root");
  const meta = document.getElementById("tag-insights-meta");
  if (!root) return;
  const d = await api("GET", "/api/profile/insights?days=30");
  if (!d) return;
  loadedTagInsights = true;
  const nodes = d.nodes || [];
  const edges = d.edges || [];
  const cats = d.categories || [];
  const suggested = d.suggested_tags || [];
  const unused = d.unused_tags || [];
  const overlaps = d.overlaps || [];
  const isDwell = d.categories_mode === "dwell" && (d.total_dwell_sec || 0) >= 30;

  if (meta) {
    if (isDwell) {
      const mins = Math.max(1, Math.round(d.total_dwell_sec / 60));
      meta.textContent = _st("imap.metaDwell", "· {min} min reading time (median {med}s across {n} stories, 30d)")
        .replace("{min}", String(mins))
        .replace("{med}", String(Math.round(d.median_dwell_sec || 0)))
        .replace("{n}", String(d.measured_reads || 0));
    } else {
      meta.textContent = d.read_count ? _st("set.storiesRead30d", "· {n} stories read (30d)").replace("{n}", String(d.read_count)) : "";
    }
  }
  if (!nodes.length && !cats.length && !suggested.length && !unused.length && !overlaps.length) {
    root.innerHTML = `<div class="muted">${esc(_st("imap.empty", "Add a few tags, fill in 'About me', or read some stories to build your personal interest map."))}</div>`;
    return;
  }

  const fmtReason = (r) => {
    if (!r) return "";
    if (r === "about") return _st("imap.aboutReason", "matches About me");
    return _st("imap.similarTo", "similar to {a}").replace("{a}", r);
  };
  const fmtSec = (s) => (s >= 60 ? `${Math.floor(s / 60)}m ${Math.round(s % 60)}s` : `${Math.round(s)}s`);

  let html = "";
  if (cats.length) {
    const segs = cats.map((c, i) => {
      const detail = isDwell && c.seconds ? fmtSec(c.seconds) : `${c.count}`;
      return `<span class="imap-cat-seg imap-c${i % 6}" data-pct="${Math.max(2, c.pct)}" title="${esc(c.name)}: ${c.pct}% (${esc(detail)})"></span>`;
    }).join("");
    const leg = cats.map((c, i) =>
      `<span class="imap-cat-item"><span class="imap-cat-dot imap-c${i % 6}"></span>${esc(c.name)} <b>${c.pct}%</b></span>`
    ).join("");
    html += `<div class="imap-mix">
      ${isDwell ? `<div class="imap-mix-title muted">${esc(_st("imap.mixDwell", "Reading time by category (3–180s dwell):"))}</div>` : ""}
      <div class="imap-mix-bar">${segs}</div>
      <div class="imap-mix-leg">${leg}</div>
    </div>`;
  }

  if (nodes.length >= 3) {
    const W = 960, H = 340, PX = 64, PY = 30;
    const pts = nodes.map((n) => ({
      ...n,
      sx: PX + ((n.x + 1) / 2) * (W - PX * 2),
      sy: PY + ((1 - n.y) / 2) * (H - PY * 2),
      r: Math.max(4.5, Math.min(11, 4.5 + Math.sqrt(Math.abs(n.weight || 1)) * 1.9)),
    }));
    // Elliptical repulsion pass so wide horizontal tag labels stay legible without overlap.
    for (let iter = 0; iter < 35; iter++) {
      for (let i = 0; i < pts.length; i++) {
        for (let j = i + 1; j < pts.length; j++) {
          const dx = pts[j].sx - pts[i].sx;
          const dy = pts[j].sy - pts[i].sy;
          const minX = 76, minY = 26;
          const nx = dx / minX, ny = dy / minY;
          const dist = Math.hypot(nx, ny);
          if (dist < 1) {
            const safeDist = dist || 0.01;
            const push = (1 - dist) * 0.35;
            const px = (nx / safeDist) * push * minX;
            const py = (ny / safeDist) * push * minY;
            pts[i].sx = Math.max(PX, Math.min(W - PX, pts[i].sx - px));
            pts[i].sy = Math.max(PY, Math.min(H - PY, pts[i].sy - py));
            pts[j].sx = Math.max(PX, Math.min(W - PX, pts[j].sx + px));
            pts[j].sy = Math.max(PY, Math.min(H - PY, pts[j].sy + py));
          }
        }
      }
    }
    const linesSvg = edges.map((e) => {
      const a = pts[e.a], b = pts[e.b];
      if (!a || !b) return "";
      const op = Math.max(0.12, Math.min(0.45, (e.sim - 0.65) * 1.4));
      return `<line x1="${a.sx.toFixed(1)}" y1="${a.sy.toFixed(1)}" x2="${b.sx.toFixed(1)}" y2="${b.sy.toFixed(1)}" class="imap-edge" stroke-opacity="${op.toFixed(2)}" />`;
    }).join("");
    const dotsSvg = pts.map((p) => {
      const cls = p.weight < 0
        ? "imap-neg"
        : p.kind === "explicit"
          ? "imap-exp"
          : p.kind === "match"
            ? "imap-match"
            : "imap-lrn";
      const parts = [`#${p.tag}`];
      if (p.kind === "explicit") parts.push(`${p.weight > 0 ? "+" : ""}${p.weight}`);
      if (p.median_sec && p.samples) parts.push(`Median ${Math.round(p.median_sec)}s (${p.samples})`);
      if (p.sim) parts.push(`${Math.round(p.sim * 100)}%${p.reason ? ` · ${fmtReason(p.reason)}` : ""}`);
      const tip = parts.join(" · ");
      const lbl = p.tag.length > 18 ? `${p.tag.slice(0, 17)}…` : p.tag;
      return `<a href="/?tag=${encodeURIComponent(p.tag)}" class="imap-node ${cls}">
        <title>${esc(tip)}</title>
        <circle cx="${p.sx.toFixed(1)}" cy="${p.sy.toFixed(1)}" r="${p.r.toFixed(1)}" />
        <text x="${p.sx.toFixed(1)}" y="${(p.sy - p.r - 4).toFixed(1)}" text-anchor="middle">${esc(lbl)}</text>
      </a>`;
    }).join("");
    html += `<div class="imap-wrap">
      <svg viewBox="0 0 ${W} ${H}" class="imap-svg" role="img" aria-label="2D semantic tag interest map">
        ${linesSvg}
        ${dotsSvg}
      </svg>
      <div class="imap-legend muted">
        <span><span class="imap-leg-dot exp"></span>${esc(_st("imap.legExp", "Explicit"))}</span>
        <span><span class="imap-leg-dot lrn"></span>${esc(_st("imap.legDwell", "Reading focus / Learned"))}</span>
        <span><span class="imap-leg-dot match"></span>${esc(_st("imap.legMatch", "Profile match"))}</span>
        <span><span class="imap-leg-dot neg"></span>${esc(_st("imap.legNeg", "Muted / Negative"))}</span>
      </div>
    </div>`;
  }

  if (suggested.length) {
    html += `<div class="imap-suggested">
      <span class="muted">${esc(_st("imap.suggested", "Suggested for your profile (click to add):"))}</span>
      ${suggested.map((s) => {
        const badge = s.median_sec && s.samples
          ? `${Math.round(s.median_sec)}s`
          : (s.sim ? `${Math.round(s.sim * 100)}%` : "");
        const tipParts = [];
        if (s.median_sec && s.samples) tipParts.push(`Median ${Math.round(s.median_sec)}s (${s.samples}×)`);
        if (s.sim) tipParts.push(`${Math.round(s.sim * 100)}%${s.reason ? ` · ${fmtReason(s.reason)}` : ""}`);
        if (s.stories) tipParts.push(`${s.stories} Storys (30d)`);
        return `<button type="button" class="pill imap-add-tag" data-tag="${esc(s.tag)}" title="${esc(tipParts.join(" · "))}">+ #${esc(s.tag)}${badge ? ` <span class="muted">${esc(badge)}</span>` : ""}</button>`;
      }).join("")}
    </div>`;
  }

  if (unused.length || overlaps.length) {
    html += `<div class="imap-hygiene">`;
    if (overlaps.length) {
      html += `<div class="imap-hygiene-row">
        <span class="muted">${esc(_st("imap.overlapsLabel", "Similar explicit tags (≥ 85%):"))}</span>
        ${overlaps.map((o) => `<span class="imap-overlap${o.conflict ? " is-conflict" : ""}" title="${Math.round(o.sim * 100)}%">#${esc(o.a)} ↔ #${esc(o.b)} <span class="muted">${Math.round(o.sim * 100)}%${o.conflict ? ` · ${esc(_st("imap.conflict", "conflict"))}` : ""}</span></span>`).join("")}
      </div>`;
    }
    if (unused.length) {
      html += `<div class="imap-hygiene-row">
        <span class="muted">${esc(_st("imap.unusedLabel", "Unused tags (0 stories in 30d):"))}</span>
        ${unused.map((t) => `<span class="imap-unused">#${esc(t)}</span>`).join("")}
      </div>`;
    }
    html += `</div>`;
  }

  root.innerHTML = html;
  root.querySelectorAll(".imap-cat-seg[data-pct]").forEach((el) => {
    el.style.width = `${el.dataset.pct}%`;
  });
  root.querySelectorAll(".imap-add-tag").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const tag = btn.dataset.tag;
      if (!tag) return;
      const prev = { ...weights };
      weights[tag] = 2;
      renderWeights();
      await saveProfileChange(`Added #${tag} (+2).`, {
        extra: { tag_weights: weights },
        rollback: () => { weights = prev; renderWeights(); },
        undo: () => { weights = prev; renderWeights(); return saveProfileChange("", { extra: { tag_weights: prev } }); },
      });
      loadTagInsights();
    });
  });
}

// ==================== Admin: Live Server Logs Tab ====================
let logsPollTimer = 0;
let logsWired = false;

function stopLogsTab() {
  clearInterval(logsPollTimer);
  logsPollTimer = 0;
}

async function loadAdminLogs() {
  const box = document.getElementById("admin-logs-box");
  const meta = document.getElementById("admin-logs-meta");
  const levelEl = document.getElementById("admin-logs-level");
  const linesEl = document.getElementById("admin-logs-lines");
  const searchEl = document.getElementById("admin-logs-search");
  if (!box) return;

  const qs = new URLSearchParams({
    lines: linesEl ? linesEl.value : "500",
    level: levelEl ? levelEl.value : "",
    q: searchEl ? searchEl.value.trim() : "",
  });
  const wasNearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
  const d = await api("GET", `/api/admin/logs?${qs.toString()}`);
  if (!d) return;

  if (!d.configured) {
    if (meta) meta.textContent = "(NEWS_LOG_FILE not set)";
    box.innerHTML = '<div class="muted">Set <code>NEWS_LOG_FILE=server.log</code> in <code>.env</code> to view live server logs here.</div>';
    return;
  }
  const list = d.lines || [];
  if (meta) meta.textContent = `${d.file} · showing ${list.length} of ${d.total} matching lines`;
  if (!list.length) {
    box.innerHTML = '<div class="muted">No log lines match the current filter.</div>';
    return;
  }
  box.innerHTML = list.map((ln) => {
    const cls = (ln.includes(" ERROR ") || ln.includes(" CRITICAL ") || ln.startsWith("Traceback"))
      ? " log-err"
      : ln.includes(" WARNING ") ? " log-warn" : "";
    return `<div class="admin-log-line${cls}">${esc(ln)}</div>`;
  }).join("");
  if (wasNearBottom) box.scrollTop = box.scrollHeight;
}

function startLogsTab() {
  if (!logsWired) {
    logsWired = true;
    const refreshBtn = document.getElementById("admin-logs-refresh");
    const levelEl = document.getElementById("admin-logs-level");
    const linesEl = document.getElementById("admin-logs-lines");
    const searchEl = document.getElementById("admin-logs-search");
    const autoEl = document.getElementById("admin-logs-auto");
    if (refreshBtn) refreshBtn.onclick = loadAdminLogs;
    if (levelEl) levelEl.onchange = loadAdminLogs;
    if (linesEl) linesEl.onchange = loadAdminLogs;
    if (searchEl) {
      let t = 0;
      searchEl.oninput = () => { clearTimeout(t); t = setTimeout(loadAdminLogs, 250); };
    }
    if (autoEl) {
      autoEl.onchange = () => {
        stopLogsTab();
        if (autoEl.checked && activeTab === "jobs") {
          logsPollTimer = setInterval(() => { if (!document.hidden && activeTab === "jobs") loadAdminLogs(); }, 5000);
        }
      };
    }
  }
  loadAdminLogs();
  stopLogsTab();
  const autoEl = document.getElementById("admin-logs-auto");
  if (!autoEl || autoEl.checked) {
    logsPollTimer = setInterval(() => { if (!document.hidden && activeTab === "jobs") loadAdminLogs(); }, 5000);
  }
}

// ==================== User: Editable Keyboard Shortcuts ====================
const KB_ACTIONS = [
  ["next", "Move selection down to next story"],
  ["prev", "Move selection up to previous story"],
  ["open", "Expand or collapse selected story (primary)"],
  ["open_alt", "Jump to next story & expand it (secondary)"],
  ["read", "Toggle read / unread on selected story"],
  ["sources", "Show or hide source articles list"],
  ["chat", "Open AI story chat for selected story"],
  ["watch", "Open Follow / Watch alert popover"],
  ["search", "Jump straight to search box"],
];
const _KB_SPECIAL = new Set(["Enter", "Space", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"]);
let kbCapturingKey = null;

function renderShortcutsEditor() {
  const grid = document.getElementById("kb-editor-grid");
  if (!grid) return;
  const cur = { ...(typeof DEFAULT_SHORTCUTS !== "undefined" ? DEFAULT_SHORTCUTS : {}), ...(profilePrefs.shortcuts || {}) };
  const editableHtml = KB_ACTIONS.map(([act, desc]) => {
    const val = cur[act] || "";
    const capturing = kbCapturingKey === act;
    return `<div class="kb-row">
      <button type="button" class="kb-bind-btn${capturing ? " capturing" : ""}" data-kb-act="${esc(act)}" title="Click and press a new key">
        ${capturing ? "Press key…" : `<kbd>${esc(val)}</kbd>`}
      </button>
      <span>${esc(desc)}</span>
    </div>`;
  }).join("");
  const fixedHtml = `
    <div class="kb-row"><span class="kb-keys"><kbd>?</kbd> / <kbd>Esc</kbd></span><span>Toggle shortcuts help / clear selection</span></div>`;
  grid.innerHTML = editableHtml + fixedHtml;

  grid.querySelectorAll(".kb-bind-btn").forEach((btn) => {
    btn.onclick = () => {
      kbCapturingKey = btn.dataset.kbAct;
      renderShortcutsEditor();
      const onKey = (e) => {
        e.preventDefault();
        e.stopPropagation();
        window.removeEventListener("keydown", onKey, true);
        const act = kbCapturingKey;
        kbCapturingKey = null;
        if (e.key === "Escape" || !act) { renderShortcutsEditor(); return; }
        const keyVal = e.key === " " ? "Space" : e.key;
        const okKey = !e.ctrlKey && !e.metaKey && !e.altKey && keyVal !== "?" && (keyVal.length === 1 || _KB_SPECIAL.has(keyVal));
        if (!okKey) {
          Auth.toast("Press a single key, Space, Enter, or an Arrow key.");
          renderShortcutsEditor();
          return;
        }
        const prev = { ...(profilePrefs.shortcuts || {}) };
        const merged = { ...(typeof DEFAULT_SHORTCUTS !== "undefined" ? DEFAULT_SHORTCUTS : {}), ...prev };
        const conflict = Object.entries(merged).find(([k, v]) => k !== act && v === keyVal);
        if (conflict) {
          Auth.toast(`Key "${keyVal}" is already used for "${conflict[0]}".`);
          renderShortcutsEditor();
          return;
        }
        const next = { ...prev, [act]: keyVal };
        profilePrefs.shortcuts = next;
        if (typeof saveLocalShortcuts === "function") saveLocalShortcuts(next);
        renderShortcutsEditor();
        saveProfileChange(`Shortcut "${act}" set to "${keyVal}".`, {
          patchPrefs: { shortcuts: next },
          rollback: () => { profilePrefs.shortcuts = prev; if (typeof saveLocalShortcuts === "function") saveLocalShortcuts(prev); renderShortcutsEditor(); },
          undo: () => { profilePrefs.shortcuts = prev; if (typeof saveLocalShortcuts === "function") saveLocalShortcuts(prev); renderShortcutsEditor(); return saveProfileChange("", { patchPrefs: { shortcuts: prev } }); },
        });
      };
      window.addEventListener("keydown", onKey, true);
    };
  });

  const resetBtn = document.getElementById("kb-reset-btn");
  if (resetBtn) {
    resetBtn.onclick = () => {
      const prev = { ...(profilePrefs.shortcuts || {}) };
      profilePrefs.shortcuts = {};
      if (typeof saveLocalShortcuts === "function") saveLocalShortcuts(null);
      renderShortcutsEditor();
      saveProfileChange("Shortcuts reset to defaults.", {
        patchPrefs: { shortcuts: {} },
        rollback: () => { profilePrefs.shortcuts = prev; if (typeof saveLocalShortcuts === "function") saveLocalShortcuts(prev); renderShortcutsEditor(); },
        undo: () => { profilePrefs.shortcuts = prev; if (typeof saveLocalShortcuts === "function") saveLocalShortcuts(prev); renderShortcutsEditor(); return saveProfileChange("", { patchPrefs: { shortcuts: prev } }); },
      });
    };
  }
}

// ==================== User: Watches & Alerts Tabs ====================
// Uses shared WATCH_PRESETS from common.js.
const SETTINGS_WATCH_PRESETS = Object.fromEntries(
  WATCH_PRESETS.map(([id, , cond, sig, ntfyDefault]) => [id, [cond, sig, ntfyDefault]])
);

async function loadWatchesTab() {
  const lang = typeof I18n !== "undefined" ? I18n.getMode() : "";
  const qs = lang && lang !== "mix" ? `&lang=${encodeURIComponent(lang)}` : "";
  const d = await api("GET", `/api/watches?limit=100${qs}`);
  if (!d) return;
  loadedWatches = true;
  userWatches = d.watches || [];
  userAlerts = d.alerts || [];
  if (watchesCountEl) watchesCountEl.textContent = userWatches.length ? String(userWatches.length) : "";
  const unread = d.unread_count ?? userAlerts.filter((a) => !a.seen).length;
  if (alertsCountEl) alertsCountEl.textContent = unread ? String(unread) : "";
  if (typeof setUnreadAlertsBadge === "function") setUnreadAlertsBadge(unread);
  renderWatchesList();
  renderAlertsList();
}

function renderWatchesList() {
  const root = document.getElementById("watches-list");
  if (!root) return;
  const isAdmin = !!Auth.state.user?.is_admin;
  if (!userWatches.length) {
    root.innerHTML = '<div class="muted">No watches yet — add a project/entity above or click the bell icon on any story.</div>';
    return;
  }
  root.innerHTML = `<table class="feeds mobile-cards">
    <thead><tr><th>Type</th><th>Target</th><th>Condition / context</th><th>Sensitivity</th>${isAdmin ? "<th>ntfy</th>" : ""}<th>Active</th><th>Last fired</th><th></th></tr></thead>
    <tbody>${userWatches.map((w) => {
      const target = w.kind === "story"
        ? (w.story_id ? `<a href="/s/${Number(w.story_id)}">${esc(w.story_headline || `Story #${w.story_id}`)}</a>` : "Story")
        : w.kind === "entity" ? `<b>${esc(w.entity || "")}</b>` : '<span class="muted">Topic</span>';
      return `<tr data-wid="${Number(w.id)}">
        <td data-label="Type"><span class="cat-badge">${esc(w.kind)}</span></td>
        <td data-label="Target">${target}</td>
        <td data-label="Condition"><input type="text" class="w-cond-input" value="${esc(w.condition || "")}" maxlength="300" placeholder="(any matching update)" /></td>
        <td data-label="Sensitivity"><select class="w-sig-sel">
          <option value="3"${w.min_sig === 3 ? " selected" : ""}>Major (3)</option>
          <option value="2"${w.min_sig === 2 ? " selected" : ""}>Material (2)</option>
          <option value="1"${w.min_sig === 1 ? " selected" : ""}>Any (1)</option>
        </select></td>
        ${isAdmin ? `<td data-label="ntfy"><input type="checkbox" class="w-notify-chk"${w.notify ? " checked" : ""} title="Push via ntfy" /></td>` : ""}
        <td data-label="Active"><input type="checkbox" class="w-enabled-chk"${w.enabled ? " checked" : ""} title="Enable or pause watch" /></td>
        <td data-label="Last fired" class="muted nowrap">${w.last_fired_at ? esc(timeAgo(w.last_fired_at)) : "never"}</td>
        <td class="nowrap"><button type="button" class="btn w-del">Delete</button></td>
      </tr>`;
    }).join("")}</tbody></table>`;

  root.querySelectorAll("tr[data-wid]").forEach((row) => {
    const id = Number(row.dataset.wid);
    const w = userWatches.find((x) => x.id === id);
    const patchWatch = async (patch, label, prev) => {
      const updated = await api("PATCH", `/api/watches/${id}`, patch);
      if (!updated) { loadWatchesTab(); return; }
      Object.assign(w, updated);
      if (label) {
        showUndoToast(label, async () => {
          await api("PATCH", `/api/watches/${id}`, prev);
          loadWatchesTab();
        });
      }
    };
    const condInput = row.querySelector(".w-cond-input");
    bindDebouncedInput(condInput, (nextRaw, prevRaw) => {
      patchWatch({ condition: nextRaw.trim() }, "Watch condition saved.", { condition: prevRaw.trim() });
    });
    const sigSel = row.querySelector(".w-sig-sel");
    sigSel.onchange = () => {
      const prev = w.min_sig;
      patchWatch({ min_sig: Number(sigSel.value) }, "Watch sensitivity updated.", { min_sig: prev });
    };
    const enChk = row.querySelector(".w-enabled-chk");
    enChk.onchange = () => {
      const prev = !!w.enabled;
      patchWatch({ enabled: enChk.checked }, enChk.checked ? "Watch resumed." : "Watch paused.", { enabled: prev });
    };
    const ntfyChk = row.querySelector(".w-notify-chk");
    if (ntfyChk) {
      ntfyChk.onchange = () => {
        const prev = !!w.notify;
        patchWatch({ notify: ntfyChk.checked }, ntfyChk.checked ? "ntfy push enabled." : "ntfy push disabled.", { notify: prev });
      };
    }
    row.querySelector(".w-del").onclick = async () => {
      if (!(await confirmModal("Delete watch?", "Remove this watch and stop future alerts for it?", "Delete"))) return;
      if (await api("DELETE", `/api/watches/${id}`)) {
        Auth.toast("Watch deleted.");
        loadWatchesTab();
      }
    };
  });
}

function renderAlertsList() {
  const root = document.getElementById("alerts-list");
  if (!root) return;
  const list = userAlerts.filter((a) =>
    alertsFilter === "unread" ? !a.seen : alertsFilter === "seen" ? !!a.seen : true
  );
  if (!list.length) {
    root.innerHTML = `<div class="muted">No ${alertsFilter === "all" ? "" : `${alertsFilter} `}alerts yet.</div>`;
    return;
  }
  root.innerHTML = `<div class="alerts-archive-list">${list.map((a) => {
    const badge = a.watch_entity ? esc(a.watch_entity) : (a.watch_kind === "story" ? "Story" : "Topic");
    const href = a.story_id ? `/s/${Number(a.story_id)}` : "#";
    return `<div class="watch-alert-row${a.seen ? " seen" : ""}" data-aid="${Number(a.id)}">
      <span class="cat-badge">${badge}</span>
      <div class="watch-alert-main">
        <a href="${href}" class="watch-alert-headline">${esc(a.headline)}</a>
        <span class="watch-alert-reason muted">${esc(a.reason || "")} · ${esc(fmtShort(a.created_at))}${a.ntfy_sent ? " · ntfy" : ""}</span>
      </div>
      ${a.seen ? '<span class="muted">seen</span>' : '<button type="button" class="btn a-dismiss">Dismiss</button>'}
    </div>`;
  }).join("")}</div>`;

  root.querySelectorAll(".a-dismiss").forEach((btn) => {
    btn.onclick = async () => {
      const id = Number(btn.closest("[data-aid]").dataset.aid);
      if (await api("POST", `/api/watches/alerts/${id}/seen`)) loadWatchesTab();
    };
  });
}

const addWatchForm = document.getElementById("add-watch-form");
if (addWatchForm) {
  const kindEl = document.getElementById("wf-kind");
  const entWrap = document.getElementById("wf-entity-wrap");
  const entEl = document.getElementById("wf-entity");
  const presetEl = document.getElementById("wf-preset");
  const condEl = document.getElementById("wf-condition");
  const sigEl = document.getElementById("wf-sig");
  const ntfyEl = document.getElementById("wf-notify");

  kindEl.onchange = () => {
    entWrap.hidden = kindEl.value !== "entity";
  };
  presetEl.onchange = () => {
    const p = SETTINGS_WATCH_PRESETS[presetEl.value];
    if (!p) return;
    if (presetEl.value === "custom") {
      condEl.focus();
    } else {
      condEl.value = p[0];
      sigEl.value = String(p[1]);
      if (ntfyEl) ntfyEl.checked = !!p[2];
    }
  };
  addWatchForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const kind = kindEl.value;
    const payload = {
      kind,
      entity: kind === "entity" ? entEl.value.trim() : null,
      condition: condEl.value.trim(),
      min_sig: Number(sigEl.value) || 2,
      notify: ntfyEl ? ntfyEl.checked : false,
    };
    const created = await api("POST", "/api/watches", payload);
    if (!created) return;
    entEl.value = "";
    Auth.toast("Watch created.");
    loadWatchesTab();
  });
}

document.getElementById("alerts-filter")?.querySelectorAll("button[data-af]").forEach((btn) => {
  btn.onclick = () => {
    alertsFilter = btn.dataset.af;
    document.getElementById("alerts-filter").querySelectorAll("button").forEach((b) => b.classList.toggle("active", b === btn));
    renderAlertsList();
  };
});

document.getElementById("alerts-mark-all")?.addEventListener("click", async () => {
  if (await api("POST", "/api/watches/alerts/seen")) {
    Auth.toast("All alerts marked seen.");
    loadWatchesTab();
  }
});

// ==================== Boot ====================
(async function boot() {
  await Auth.init();
  if (!Auth.state.authenticated) {
    location.href = "/";
    return;
  }
  const user = Auth.state.user;
  statusEl.textContent = user?.is_admin ? `${user.name} · admin` : (user?.name || "");
  if (user?.is_admin) {
    tabsEl.querySelectorAll(".admin-tab").forEach((t) => { t.hidden = false; });
    const wfNotifyWrap = document.getElementById("wf-notify-wrap");
    if (wfNotifyWrap) wfNotifyWrap.hidden = false;
  }
  loadWatchesTab();

  const p = await api("GET", "/api/profile");
  if (!p) return;
  profilePrefs = { ...(p.preferences || {}) };
  homeDefaults = p.home_defaults || {};
  translationInfo = p.translation || { enabled: true, targets: ["de", "en"] };
  weights = { ...(p.tag_weights || {}) };
  learnedWeights = { ...(p.inferred_weights || {}) };
  reports = (p.ntfy_reports || []).map((r) => ({ ...r, days: [...(r.days || [])] }));
  headsUpSchedule = p.heads_up_schedule ? { ...p.heads_up_schedule } : null;
  headsUpStatus = p.heads_up_status || null;
  feedOverrides = { ...(p.feed_weights || {}) };
  catOverrides = { ...(p.source_weights || {}) };
  excluded = new Set((profilePrefs.excluded_feeds || []).map(String));
  feedTrustList = p.feed_trust || [];
  sourceTrustDefaults = p.source_trust_default || {};
  ntfy = p.ntfy || null;

  renderProfileFields(profilePrefs, homeDefaults);
  renderWeights();
  renderLearned(learnedWeights);
  renderTrust(sourceTrustDefaults, feedTrustList);
  if (headsUpSchedule) renderHeadsUpSchedule();
  if (ntfy) renderReports();
  loadShares();

  if (user?.is_admin) {
    loadAliases();
  }

  const hash = location.hash.replace(/^#/, "");
  switchTab(isAllowedTab(hash) ? hash : "profile", { pushHash: false });
})();

window.addEventListener("nc:langchange", () => {
  if (profileSectionsEl && Object.keys(profilePrefs).length) {
    renderProfileFields(profilePrefs, homeDefaults);
  }
  if (headsUpSchedule) renderHeadsUpSchedule();
  if (ntfy) renderReports();
  if (activeTab === "shortcuts") renderShortcutsEditor();
  if (loadedWatches) {
    renderWatches();
    renderAlerts();
  }
  if (loadedSystem) {
    renderSystemSettings();
    renderTtsPanel();
    loadJobs();
  }
  if (loadedSynonyms) loadAliases();
  if (loadedTagInsights) loadTagInsights();
});
