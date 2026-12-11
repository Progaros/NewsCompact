/* Shared podcast configuration options & renderer used by both
 * /podcasts (generation panel) and /settings (scheduled podcasts)
 * so both screens always expose the exact same settings. */

const PodcastOptions = (() => {
  const DURATIONS = [
    [3, "3 min"],
    [5, "5 min"],
    [15, "15 min"],
    [30, "30 min"],
    [60, "1 h"],
    [120, "2 h"],
  ];
  const LANGS = [
    ["auto", "Auto (profile)"],
    ["de", "Deutsch"],
    ["en", "English"],
  ];
  const STYLES = [
    ["informative", "Informative"],
    ["entertaining", "Entertaining"],
    ["analytical", "Analytical"],
    ["briefing", "Executive briefing"],
  ];
  const DAYPARTS = [
    ["none", "Neutral"],
    ["auto", "Auto (time)"],
    ["morning", "Morning"],
    ["midday", "Midday"],
    ["afternoon", "Afternoon"],
    ["evening", "Evening"],
  ];
  const FORMATS = [
    ["solo", "Solo host"],
    ["dialogue", "Two hosts (dialogue)"],
  ];
  const VIEWS = [
    ["personal", "For you"],
    ["default", "For everyone (public)"],
  ];

  function recommendedStories(min) {
    const m = Number(min) || 15;
    if (m <= 3) return 4;
    if (m <= 8) return 8;
    if (m <= 20) return 16;
    if (m <= 40) return 28;
    if (m <= 75) return 40;
    return 50;
  }

  function defaults(overrides = {}) {
    const dur = Math.max(1, Math.min(180, Math.round(Number(overrides.duration_minutes) || 15)));
    return {
      duration_minutes: dur,
      language: overrides.language || "auto",
      style: overrides.style || "informative",
      daypart: overrides.daypart || "none",
      format: overrides.format || "solo",
      view: overrides.view || "personal",
      max_stories: overrides.max_stories ? Math.max(3, Math.min(50, Math.round(Number(overrides.max_stories)))) : null,
      fact_check: overrides.fact_check !== false,
      notify: overrides.notify !== false,
      script_only: !!overrides.script_only,
    };
  }

  function _opts(list, selected) {
    return list
      .map(([v, lbl]) => `<option value="${esc(v)}"${v === selected ? " selected" : ""}>${esc(lbl)}</option>`)
      .join("");
  }

  function renderScheduleOptsHTML(raw) {
    const o = defaults(raw);
    const presetHit = DURATIONS.some(([m]) => m === o.duration_minutes);
    return `
      <div class="report-opts report-opts-podcast">
        <div class="report-opt report-opt-dur">
          <span>Length</span>
          <div class="segmented segmented-sm" data-f="dur-presets" role="group" aria-label="Podcast duration presets">
            ${DURATIONS.map(([m, lbl]) => `<button type="button" data-min="${m}" class="${m === o.duration_minutes ? "active" : ""}">${lbl}</button>`).join("")}
          </div>
          <input type="number" data-f="duration" min="1" max="180" step="1" value="${o.duration_minutes}" aria-label="Podcast duration in minutes" ${presetHit ? "" : 'class="custom"'} />
          <span class="muted">min</span>
        </div>
        <label class="report-opt"><span>Language</span><select data-f="language" aria-label="Podcast language">${_opts(LANGS, o.language)}</select></label>
        <label class="report-opt"><span>Style</span><select data-f="style" aria-label="Podcast style">${_opts(STYLES, o.style)}</select></label>
        <label class="report-opt"><span>Setting</span><select data-f="daypart" aria-label="Podcast time-of-day setting">${_opts(DAYPARTS, o.daypart)}</select></label>
        <label class="report-opt"><span>Format</span><select data-f="format" aria-label="Podcast format">${_opts(FORMATS, o.format)}</select></label>
        <label class="report-opt"><span>Feed</span><select data-f="view" aria-label="Podcast feed">${_opts(VIEWS, o.view)}</select></label>
        <label class="report-opt"><span>Top stories</span><input type="number" data-f="max_stories" min="3" max="50" step="1" value="${o.max_stories || ""}" placeholder="${recommendedStories(o.duration_minutes)}" aria-label="Top stories count" /></label>
        <label class="check report-check"><input type="checkbox" data-f="fact_check" ${o.fact_check ? "checked" : ""} /> Fact-check</label>
        <label class="check report-check"><input type="checkbox" data-f="notify" ${o.notify ? "checked" : ""} /> Notify via ntfy</label>
        <label class="check report-check"><input type="checkbox" data-f="script_only" ${o.script_only ? "checked" : ""} /> Script only</label>
      </div>`;
  }

  function bindScheduleOpts(card, target) {
    const durInput = card.querySelector('[data-f="duration"]');
    const presetWrap = card.querySelector('[data-f="dur-presets"]');
    const storiesInput = card.querySelector('[data-f="max_stories"]');
    const syncDuration = (val) => {
      const m = Math.max(1, Math.min(180, Math.round(Number(val) || 15)));
      target.duration_minutes = m;
      if (durInput) durInput.value = String(m);
      if (presetWrap) {
        presetWrap.querySelectorAll("button[data-min]").forEach((b) => {
          b.classList.toggle("active", Number(b.dataset.min) === m);
        });
      }
      if (storiesInput && !storiesInput.value) {
        storiesInput.placeholder = String(recommendedStories(m));
      }
    };
    if (presetWrap) {
      presetWrap.querySelectorAll("button[data-min]").forEach((btn) => {
        btn.addEventListener("click", () => syncDuration(btn.dataset.min));
      });
    }
    const bind = (sel, fn) => { const n = card.querySelector(sel); if (n) n.onchange = fn; };
    bind('[data-f="duration"]', (e) => syncDuration(e.target.value));
    bind('[data-f="language"]', (e) => { target.language = e.target.value; });
    bind('[data-f="style"]', (e) => { target.style = e.target.value; });
    bind('[data-f="daypart"]', (e) => { target.daypart = e.target.value; });
    bind('[data-f="format"]', (e) => { target.format = e.target.value; });
    bind('[data-f="view"]', (e) => { target.view = e.target.value; });
    bind('[data-f="max_stories"]', (e) => {
      const v = Number(e.target.value);
      if (v >= 3 && v <= 50) target.max_stories = Math.round(v);
      else delete target.max_stories;
    });
    bind('[data-f="fact_check"]', (e) => { target.fact_check = e.target.checked; });
    bind('[data-f="notify"]', (e) => { target.notify = e.target.checked; });
    bind('[data-f="script_only"]', (e) => { target.script_only = e.target.checked; });
  }

  function toPayload(raw) {
    const o = defaults(raw);
    return {
      duration_minutes: o.duration_minutes,
      language: o.language,
      style: o.style,
      daypart: o.daypart,
      format: o.format,
      view: o.view,
      max_stories: o.max_stories,
      fact_check: o.fact_check,
      notify: o.notify,
      script_only: o.script_only,
    };
  }

  return {
    DURATIONS,
    LANGS,
    STYLES,
    DAYPARTS,
    FORMATS,
    VIEWS,
    recommendedStories,
    defaults,
    renderScheduleOptsHTML,
    bindScheduleOpts,
    toPayload,
  };
})();
