/* Feed management page — single sortable list with category labels & filter pills. */

const listEl = document.getElementById("feed-list");
const statusEl = document.getElementById("feed-status");
const addForm = document.getElementById("add-feed");
const searchEl = document.getElementById("feed-search");
const onlyErrorsEl = document.getElementById("only-errors");
const onlyEnabledEl = document.getElementById("only-enabled");
const catPillsEl = document.getElementById("feed-cat-pills");
const catBulkEl = document.getElementById("cat-bulk-bar");
let lastData = null;
let activeCat = "all";
let sortCol = "last_7d";
let sortDir = -1; // -1 = desc, 1 = asc

function avgPerDay(n7) {
  return (n7 / 7).toFixed(1) + "/d";
}

const fmtTrust = (v) => Number(v).toFixed(2);

// null = empty field (use the category's / default), undefined = invalid.
function parseTrust(input) {
  const raw = input.value.trim();
  if (raw === "") return input.validity.badInput ? undefined : null;
  const v = Number(raw);
  return Number.isFinite(v) && v >= 0 && v <= 1 ? v : undefined;
}

function visible(f) {
  const cat = f.category || "(uncategorized)";
  if (activeCat !== "all" && cat !== activeCat) return false;
  if (onlyErrorsEl.checked && !f.last_error) return false;
  if (onlyEnabledEl && onlyEnabledEl.checked && !f.enabled) return false;
  const q = searchEl.value.trim().toLowerCase();
  return !q || `${f.title} ${f.xml_url} ${f.category || ""}`.toLowerCase().includes(q);
}

async function loadFeeds() {
  try {
    const res = await fetch("/api/feeds");
    if (Auth.unauth(res)) return;
    if (!res.ok) {
      const _ft = (k, fb) => (typeof I18n !== "undefined" ? I18n.t(k, fb) : fb);
      statusEl.textContent = _ft("feeds.loadErr", "Failed to load feeds ({s})").replace("{s}", String(res.status));
      return;
    }
    lastData = await res.json();
    renderFeeds(lastData);
  } catch {
    const _ft = (k, fb) => (typeof I18n !== "undefined" ? I18n.t(k, fb) : fb);
    statusEl.textContent = _ft("feeds.loadNetErr", "Failed to load feeds — check connection.");
  }
}

function effectiveTrust(f, cats) {
  const cat = f.category || "(uncategorized)";
  return f.trust != null ? Number(f.trust) : Number(cats[cat]?.trust ?? 1);
}

function sortFeeds(feeds, cats) {
  const arr = [...feeds];
  const val = (f) => {
    switch (sortCol) {
      case "enabled": return f.enabled ? 1 : 0;
      case "title": return (f.title || "").toLowerCase();
      case "category": return (f.category || "").toLowerCase();
      case "trust": return effectiveTrust(f, cats);
      case "last_24h": return f.last_24h || 0;
      case "last_7d": return f.last_7d || 0;
      case "article_total": return f.article_total || 0;
      case "last_fetched_at": return parseUtc(f.last_fetched_at) || 0;
      default: return 0;
    }
  };
  arr.sort((a, b) => {
    const va = val(a), vb = val(b);
    if (typeof va === "string" && typeof vb === "string") return va.localeCompare(vb) * sortDir;
    return (va - vb) * sortDir || (a.title || "").localeCompare(b.title || "");
  });
  return arr;
}

function renderCatPills(feeds, cats) {
  if (!catPillsEl) return;
  const _ft = (k, fb) => (typeof I18n !== "undefined" ? I18n.t(k, fb) : fb);
  const names = Object.keys(cats).sort((a, b) => a.localeCompare(b));
  if (activeCat !== "all" && !cats[activeCat]) activeCat = "all";
  catPillsEl.innerHTML = [
    `<button type="button" class="pill${activeCat === "all" ? " active" : ""}" data-cat="all">${esc(_ft("feeds.all", "All"))} <span class="muted">${feeds.length}</span></button>`,
    ...names.map((c) => `<button type="button" class="pill${activeCat === c ? " active" : ""}" data-cat="${esc(c)}">${esc(c)} <span class="muted">${cats[c].feeds}</span></button>`),
  ].join("");
  catPillsEl.querySelectorAll("[data-cat]").forEach((btn) => {
    btn.addEventListener("click", () => {
      activeCat = btn.dataset.cat;
      renderFeeds(lastData);
    });
  });

  if (!catBulkEl) return;
  if (activeCat === "all" || !cats[activeCat]) {
    catBulkEl.hidden = true;
    catBulkEl.innerHTML = "";
    return;
  }
  const g = cats[activeCat];
  const allOn = g.enabled === g.feeds;
  catBulkEl.hidden = false;
  catBulkEl.innerHTML = `
    <span class="cat-badge">${esc(activeCat)}</span>
    <span class="muted">${g.enabled}/${g.feeds} · ${g.last_24h} / 24h · ${avgPerDay(g.last_7d)}</span>
    <label class="cat-bulk-trust">${esc(_ft("feeds.defaultTrust", "Default trust"))}
      <input class="trust" type="number" min="0" max="1" step="0.05" value="${esc(fmtTrust(g.trust))}"
        title="Default trust for feeds in ${esc(activeCat)} without their own value" />
    </label>
    <button type="button" class="btn cat-toggle">${esc(allOn ? _ft("feeds.turnAllOff", "Turn all off") : _ft("feeds.turnAllOn", "Turn all on"))}</button>`;
  catBulkEl.querySelector(".cat-toggle").addEventListener("click", () =>
    postCategory(activeCat, { enabled: allOn ? 0 : 1 }),
  );
  catBulkEl.querySelector(".trust").addEventListener("change", (e) => {
    const trust = parseTrust(e.target);
    if (trust === undefined) return Auth.toast("Trust must be between 0 and 1.");
    postCategory(activeCat, { trust });
  });
}

function renderFeeds(data) {
  const feeds = data.feeds;
  const cats = data.categories || {};
  renderCatPills(feeds, cats);
  const _ft = (k, fb) => (typeof I18n !== "undefined" ? I18n.t(k, fb) : fb);
  const shownFeeds = sortFeeds(feeds.filter(visible), cats);
  const errors = feeds.filter((f) => f.last_error).length;
  statusEl.textContent = _ft("feeds.status", "{n} feeds · {e} enabled")
    .replace("{n}", String(feeds.length))
    .replace("{e}", String(feeds.filter((f) => f.enabled).length))
    + (errors ? ` · ${_ft("feeds.failing", "{n} failing").replace("{n}", String(errors))}` : "");
  statusEl.title = statusEl.textContent;

  const dl = document.getElementById("catlist");
  const existing = [...new Set(feeds.map((f) => f.category).filter(Boolean))].sort();
  dl.innerHTML = existing.map((c) => `<option value="${esc(c)}">`).join("");

  const cols = [
    ["enabled", "Status", ""],
    ["title", "Feed", ""],
    ["category", "Category", ""],
    ["trust", "Trust", "num"],
    ["last_24h", "24h", "num"],
    ["last_7d", "7d", "num"],
    ["last_7d", "avg/day", "num"],
    ["article_total", "Total", "num"],
    ["last_fetched_at", "Last fetched", ""],
  ];

  const table = document.createElement("table");
  table.className = "feeds mobile-cards";
  table.innerHTML = `<thead><tr>${cols.map(([key, lbl, cls], i) => {
    const active = sortCol === key && !(i === 6 && sortCol === "last_7d");
    const arrow = active ? (sortDir > 0 ? " ↑" : " ↓") : "";
    return `<th class="sortable ${cls}${active ? " sorted" : ""}" data-sort="${key}" tabindex="0" role="button">${lbl}${arrow}</th>`;
  }).join("")}<th></th></tr></thead>`;

  table.querySelectorAll("th.sortable").forEach((th) => {
    const activate = () => {
      const k = th.dataset.sort;
      if (sortCol === k) sortDir = -sortDir;
      else { sortCol = k; sortDir = (k === "title" || k === "category") ? 1 : -1; }
      renderFeeds(lastData);
    };
    th.addEventListener("click", activate);
    th.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); activate(); } });
  });

  const body = document.createElement("tbody");
  if (!shownFeeds.length) {
    body.innerHTML = `<tr><td colspan="10" class="muted">No feeds match the current filter.</td></tr>`;
  }
  for (const f of shownFeeds) {
    const cat = f.category || "(uncategorized)";
    const g = cats[cat] || { trust: 1 };
    const tr = document.createElement("tr");
    tr.className = f.enabled ? "feed-on" : "feed-off";
    const a = f.analysis;
    const aBits = a
      ? [
          a.avg_quality != null ? `Q ${a.avg_quality.toFixed(1)}` : "",
          a.analyzed ? `${a.analyzed} bias samples` : "",
          a.avg_clickbait != null ? `CB ${a.avg_clickbait}/10` : "",
        ].filter(Boolean).join(" · ")
      : "";
    const aLink = f.outlet
      ? `<div class="feed-analysis"><a href="/analytics?outlet=${encodeURIComponent(f.outlet)}#outlets">${aBits ? esc(aBits) + " · " : ""}Analysis \u2192</a></div>`
      : "";
    tr.innerHTML = `
      <td data-label="Enabled"><button class="btn toggle" title="${f.enabled ? "Disable AI ingestion" : "Enable AI ingestion"}">${f.enabled ? "on" : "off"}</button></td>
      <td data-label="Feed" class="feed-name">
        <div class="name">${esc(f.title)}</div>
        <div class="url">${esc(f.xml_url)}</div>
        ${aLink}
        ${f.last_error ? `<div class="feed-error" title="${esc(f.last_error)}">Fetch failing: ${esc(f.last_error.slice(0, 80))}</div>` : ""}
      </td>
      <td data-label="Category"><input class="cat cat-pill-input" list="catlist" value="${esc(f.category || "")}" placeholder="uncategorized" aria-label="Category of ${esc(f.title)}" /></td>
      <td data-label="Trust" class="num"><input class="trust" type="number" min="0" max="1" step="0.05"
        value="${f.trust == null ? "" : esc(fmtTrust(f.trust))}" placeholder="${esc(fmtTrust(g.trust))}"
        title="${f.trust == null ? "Uses the category's trust — type a value to set this feed's own" : "Own trust — clear the field to use the category's"}"
        aria-label="Trust of ${esc(f.title)}" /></td>
      <td data-label="24h" class="num">${f.last_24h}</td>
      <td data-label="7d" class="num">${f.last_7d}</td>
      <td data-label="Avg/day" class="num">${avgPerDay(f.last_7d)}</td>
      <td data-label="Total" class="num">${f.article_total}</td>
      <td data-label="Fetched" class="muted nowrap" title="${esc(fmtUtc(f.last_fetched_at))}">${esc(timeAgo(f.last_fetched_at))}</td>
      <td class="nowrap"><button class="btn fetch-one" title="Fetch this feed now">↻</button><button class="btn edit" title="Edit name and URLs">✎</button><button class="btn del" title="Delete feed + its articles">✕</button></td>`;
    tr.querySelector(".toggle").addEventListener("click", () => {
      patch(f.id, { enabled: f.enabled ? 0 : 1 });
    });
    const fetchBtn = tr.querySelector(".fetch-one");
    fetchBtn.addEventListener("click", () => fetchOne(f.id, f.title, fetchBtn));
    tr.querySelector(".edit").addEventListener("click", () => editFeed(tr, f));
    tr.querySelector(".del").addEventListener("click", async () => {
      if (await confirmModal("Delete feed?", `Delete feed "${f.title}" and its ${f.article_total} articles?`, "Delete")) {
        del(f.id);
      }
    });
    tr.querySelector(".cat").addEventListener("change", (e) => {
      patch(f.id, { category: e.target.value });
    });
    tr.querySelector(".trust").addEventListener("change", (e) => {
      const trust = parseTrust(e.target);
      if (trust === undefined) return Auth.toast("Trust must be between 0 and 1.");
      patch(f.id, { trust });
    });
    body.appendChild(tr);
  }
  table.appendChild(body);
  listEl.innerHTML = "";
  listEl.appendChild(table);
}

// Inline form for name, feed URL and website URL; only changed fields are sent.
function editFeed(tr, f) {
  const cell = tr.querySelector(".feed-name");
  cell.innerHTML = `<form class="edit-form">
      <input name="title" value="${esc(f.title)}" placeholder="Name" maxlength="300" required aria-label="Name" />
      <input name="xml_url" type="url" value="${esc(f.xml_url)}" placeholder="Feed URL" maxlength="2000" required aria-label="Feed URL" />
      <input name="site_url" type="url" value="${esc(f.site_url || "")}" placeholder="Website URL (optional)" maxlength="2000" aria-label="Website URL" />
      <div class="row"><button class="btn" type="submit">Save</button><button class="btn cancel" type="button">Cancel</button></div>
    </form>`;
  const form = cell.querySelector("form");
  const cancel = () => renderFeeds(lastData);
  form.elements.title.focus();
  form.querySelector(".cancel").addEventListener("click", cancel);
  form.addEventListener("keydown", (e) => { if (e.key === "Escape") cancel(); });
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const changes = {};
    for (const key of ["title", "xml_url", "site_url"]) {
      const v = form.elements[key].value.trim();
      if (v !== (f[key] || "")) changes[key] = v;
    }
    if (!Object.keys(changes).length) return cancel();
    patch(f.id, changes);
  });
}

async function patch(id, body) {
  const res = await fetch(`/api/feeds/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (Auth.unauth(res)) return;
  if (res.ok) {
    loadFeeds();
  } else {
    const detail = (await res.json().catch(() => ({}))).detail;
    Auth.toast(`update failed: ${typeof detail === "string" ? detail : res.status}`);
  }
}

async function postCategory(cat, change) {
  const res = await fetch("/api/feeds/category", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ category: cat === "(uncategorized)" ? null : cat, ...change }),
  });
  if (Auth.unauth(res)) return;
  if (res.ok) {
    loadFeeds();
  } else {
    Auth.toast(`category update failed: ${res.status}`);
  }
}

async function fetchOne(id, title, btn) {
  if (btn) { btn.disabled = true; btn.textContent = "…"; }
  try {
    const res = await fetch(`/api/feeds/${id}/fetch`, { method: "POST" });
    if (Auth.unauth(res)) return;
    const data = await res.json().catch(() => ({}));
    if (res.ok) {
      if (data.last_error) Auth.toast(`${title || "Feed"}: ${data.last_error}`);
      else Auth.toast(`${title || "Feed"}: +${data.new_articles || 0} new`);
      loadFeeds();
    } else {
      Auth.toast(`fetch failed: ${data.detail || res.status}`);
    }
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = "↻"; }
  }
}

async function del(id) {
  const res = await fetch(`/api/feeds/${id}`, { method: "DELETE" });
  if (Auth.unauth(res)) return;
  if (res.ok) {
    loadFeeds();
  } else {
    Auth.toast(`delete failed: ${res.status}`);
  }
}

const urlInput = addForm.querySelector('[name="xml_url"]');
const titleInput = addForm.querySelector('[name="title"]');
let previewSeq = 0;

async function previewTitle(url, titleEl) {
  if (!url || titleEl.value.trim()) return;
  const seq = ++previewSeq;
  try {
    const res = await fetch(`/api/feeds/preview?url=${encodeURIComponent(url)}`);
    if (Auth.unauth(res)) return;
    if (res.ok) {
      const d = await res.json();
      if (seq === previewSeq && d.title && !titleEl.value.trim() && urlInput.value.trim() === url) {
        titleEl.value = d.title;
      }
    }
  } catch (e) {
    // network hiccup — leave title empty, submit will retry
  }
}

urlInput.addEventListener("change", () => previewTitle(urlInput.value.trim(), titleInput));

addForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const fd = new FormData(addForm);
  const xmlUrl = (fd.get("xml_url") || "").trim();
  let title = titleInput.value.trim();
  if (!title) {
    // User typed a URL but no title — try to fetch the feed's <title> server-side.
    await previewTitle(xmlUrl, titleInput);
    title = titleInput.value.trim();
  }
  if (!title) {
    Auth.toast("Could not fetch a title from the URL — please enter one manually.");
    return;
  }
  const res = await fetch("/api/feeds", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      title,
      xml_url: xmlUrl,
      category: (fd.get("category") || "").trim() || null,
    }),
  });
  if (Auth.unauth(res)) return;
  if (res.ok) {
    const added = await res.json().catch(() => ({}));
    addForm.reset();
    Auth.toast("Feed added — fetching now…");
    loadFeeds();
    if (added.id) fetchOne(added.id, title);
  } else {
    const detail = (await res.json().catch(() => ({}))).detail;
    Auth.toast(`add failed: ${typeof detail === "string" ? detail : res.status}`);
  }
});

async function loadPlugins() {
  const wrap = document.getElementById("plugin-forms");
  const tabBar = document.getElementById("feed-source-tabs");
  if (!wrap || !tabBar) return;
  try {
    const res = await fetch("/api/feeds/plugins");
    if (!res.ok) return;
    const data = await res.json();
    const plugins = data.plugins || [];
    if (!plugins.length) return;

    const switchSrc = (tabId) => {
      tabBar.querySelectorAll("[data-src-tab]").forEach((b) => {
        const on = b.dataset.srcTab === tabId;
        b.classList.toggle("active", on);
        b.setAttribute("aria-selected", String(on));
      });
      document.querySelectorAll("[data-src-pane]").forEach((p) => {
        p.hidden = p.dataset.srcPane !== tabId;
      });
    };

    for (const p of plugins) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.setAttribute("role", "tab");
      btn.setAttribute("aria-selected", "false");
      btn.dataset.srcTab = p.name;
      btn.textContent = p.label;
      tabBar.appendChild(btn);
    }
    tabBar.querySelectorAll("[data-src-tab]").forEach((b) => {
      b.onclick = () => switchSrc(b.dataset.srcTab);
    });

    wrap.innerHTML = plugins.map((p) => {
      const fieldsHtml = (p.fields || []).map((f) => {
        const tip = f.title ? ` title="${esc(f.title)}"` : "";
        if (f.type === "select") {
          const opts = (f.options || []).map(([v, lbl]) =>
            `<option value="${esc(v)}"${v === f.default ? " selected" : ""}>${esc(lbl)}</option>`
          ).join("");
          return `<label class="plugin-field"${tip}><span>${esc(f.label)}</span><select name="${esc(f.name)}">${opts}</select></label>`;
        }
        if (f.type === "text") {
          return `<label class="plugin-field plugin-field-text"${tip}><span>${esc(f.label)}</span><input name="${esc(f.name)}" type="text" value="${esc(f.default ?? "")}" placeholder="${esc(f.placeholder || "")}" maxlength="60" /></label>`;
        }
        return `<label class="plugin-field"${tip}><span>${esc(f.label)}</span><input name="${esc(f.name)}" type="number" value="${esc(f.default ?? "")}" min="${esc(f.min ?? 0)}" max="${esc(f.max ?? 9999)}" /></label>`;
      }).join("");
      return `<form class="feed-add-row" data-src-pane="${esc(p.name)}" data-plugin="${esc(p.name)}" hidden>
        ${fieldsHtml}
        <label class="plugin-field plugin-field-grow"><span>Category</span><input name="category" list="catlist" value="${esc(p.default_category || "")}" placeholder="Category" /></label>
        <button class="btn primary" type="submit">Add ${esc(p.label)}</button>
      </form>`;
    }).join("");

    wrap.querySelectorAll("form[data-plugin]").forEach((form) => {
      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        const fd = new FormData(form);
        const params = {};
        for (const [k, v] of fd.entries()) {
          if (k !== "category") params[k] = String(v).trim();
        }
        const resAdd = await fetch(`/api/feeds/plugins/${encodeURIComponent(form.dataset.plugin)}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            params,
            category: String(fd.get("category") || "").trim() || null,
          }),
        });
        if (Auth.unauth(resAdd)) return;
        if (resAdd.ok) {
          const added = await resAdd.json().catch(() => ({}));
          Auth.toast("Plugin source added — fetching now…");
          loadFeeds();
          if (added.id) fetchOne(added.id, added.title);
        } else {
          const detail = (await resAdd.json().catch(() => ({}))).detail;
          Auth.toast(`add failed: ${typeof detail === "string" ? detail : resAdd.status}`);
        }
      });
    });
  } catch { /* ignore */ }
}

document.getElementById("reload").addEventListener("click", loadFeeds);
searchEl.addEventListener("input", () => lastData && renderFeeds(lastData));
onlyErrorsEl.addEventListener("change", () => lastData && renderFeeds(lastData));
onlyEnabledEl?.addEventListener("change", () => lastData && renderFeeds(lastData));

window.addEventListener("nc:langchange", () => {
  if (lastData) renderFeeds(lastData);
});

(async function boot() {
  await Auth.init();
  loadFeeds();
  loadPlugins();
})();
