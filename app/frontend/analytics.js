/* Analytics (/analytics): tabbed view combining
 * 1) Outlets & Bias (/api/outlets)
 * 2) AI Usage (/api/stats)
 * 3) Pipeline & Articles (/api/articles) */

const statusEl = document.getElementById("analytics-status");
const tabsEl = document.getElementById("analytics-tabs");
const panes = [...document.querySelectorAll(".page-pane")];

const VALID_TABS = new Set(["overview", "outlets", "usage", "articles", "visitors", "pipeline3d"]);
const loaded = { overview: false, outlets: false, usage: false, articles: false, visitors: false, pipeline3d: false };
let activeTab = "overview";
const p3dRoot = document.getElementById("p3d-root");

async function api(method, url) {
  const res = await fetch(url, { method });
  if (Auth.unauth(res)) return null;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const d = data.detail;
    Auth.toast(typeof d === "string" ? d : `Failed (${res.status})`);
    return null;
  }
  return data;
}

function initialTab() {
  const params = new URLSearchParams(location.search);
  const hash = location.hash.replace(/^#/, "");
  if (VALID_TABS.has(hash)) return hash;
  const qtab = params.get("tab");
  if (VALID_TABS.has(qtab)) return qtab;
  if (params.get("outlet")) return "outlets";
  return "overview";
}

let visRefreshTimer = 0;
function switchTab(id, { pushHash = true } = {}) {
  if (!VALID_TABS.has(id)
      || (id === "articles" && !Auth.state.authenticated)
      || (id === "visitors" && !Auth.state.user?.is_admin)) {
    id = "overview";
  }
  activeTab = id;
  tabsEl.querySelectorAll('[role="tab"]').forEach((t) => {
    const on = t.dataset.tab === id;
    t.setAttribute("aria-selected", on);
    t.tabIndex = on ? 0 : -1;
  });
  panes.forEach((p) => { p.hidden = p.dataset.pane !== id; });
  if (pushHash && location.hash !== `#${id}`) {
    history.replaceState(null, "", `${location.pathname}${location.search}#${id}`);
  }
  if (id === "overview" && !loaded.overview) loadOverview();
  if (id === "outlets" && !loaded.outlets) loadOutlets();
  if (id === "usage" && !loaded.usage) loadUsage();
  if (id === "articles" && !loaded.articles) loadArticles();
  if (id === "visitors") {
    if (!loaded.visitors) loadVisitors();
    if (!visRefreshTimer) {
      visRefreshTimer = setInterval(() => { if (!document.hidden && activeTab === "visitors") loadVisitors(); }, 20000);
    }
  } else if (visRefreshTimer) {
    clearInterval(visRefreshTimer);
    visRefreshTimer = 0;
  }
  if (window.Pipeline3D && p3dRoot) {
    if (id === "pipeline3d" && !loaded.pipeline3d) {
      loaded.pipeline3d = true;
      window.Pipeline3D.mount(p3dRoot);
    }
    window.Pipeline3D.setVisible(p3dRoot, id === "pipeline3d");
  }
}

tabsEl.querySelectorAll('[role="tab"]').forEach((btn) => {
  btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  btn.addEventListener("keydown", (e) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    const all = [...tabsEl.querySelectorAll('[role="tab"]')].filter((t) => !t.hidden);
    const next = all[(all.indexOf(btn) + (e.key === "ArrowRight" ? 1 : -1) + all.length) % all.length];
    switchTab(next.dataset.tab);
    next.focus();
  });
});

window.addEventListener("hashchange", () => {
  const h = location.hash.replace(/^#/, "");
  if (VALID_TABS.has(h) && h !== activeTab) switchTab(h, { pushHash: false });
});

// ==================== 1. Outlets & Bias ====================
const budgetEl = document.getElementById("budget-pill");
const outletDaysEl = document.getElementById("outlet-days");
const sampleBtn = document.getElementById("sample-btn");
const compassBox = document.getElementById("compass-box");
const chartModesEl = document.getElementById("chart-modes");
const compassZoomEl = document.getElementById("compass-zoom");
const compassZoomWrap = document.getElementById("compass-zoom-wrap");
const compassRelEl = document.getElementById("compass-relative");
const compassRelWrap = document.getElementById("compass-rel-wrap");
const zaxisWrap = document.getElementById("zaxis-wrap");
const space3dZEl = document.getElementById("space3d-z");
const compassLownEl = document.getElementById("compass-lown");
const outletGroupsEl = document.getElementById("outlet-groups");
const outletHighlightsEl = document.getElementById("outlet-highlights");
const detailEl = document.getElementById("outlet-detail");
const outletSearchEl = document.getElementById("outlet-search");
const outletMinSamplesEl = document.getElementById("outlet-min-samples");
const outletSortEl = document.getElementById("outlet-sort");
const outletsBodyEl = document.getElementById("outlets-body");

const T = (k, fb) => (typeof I18n !== "undefined" ? I18n.t(k, fb) : (fb || k));
const toneLabel = (k) => T(`ana.tone.${k}`, k);
const roleLabel = (k) => T(`ana.role.${k}`, k);
const groupLabel = (g) => ({
  news: T("ana.grpNews", "News"),
  tech: T("ana.grpTech", "Tech"),
  science: T("ana.grpScience", "Science"),
  official: T("ana.grpOfficial", "Official"),
  aggregator: T("ana.grpAgg", "Aggregators"),
}[g] || g);

let allOutlets = [];
let fleetMedian = { econ: null, soc: null };
let activeGroup = "all";
let chartMode = "compass";
let selectedOutlet = new URLSearchParams(location.search).get("outlet") || "";

function fmtAxis(v) {
  if (v == null) return "–";
  return `${v > 0 ? "+" : ""}${Number(v).toFixed(2)}`;
}

function fmtLag(mins) {
  if (mins == null) return "–";
  if (mins < 60) return `+${mins}m`;
  return `+${(mins / 60).toFixed(1)}h`;
}

function filteredOutlets() {
  return activeGroup === "all"
    ? allOutlets
    : allOutlets.filter((o) => (o.category_group || "news") === activeGroup);
}

let compassView = { k: 1, tx: 0, ty: 0 };
let scatterView = { k: 1, tx: 0, ty: 0 };
let outletReqSeq = 0;

function relaxOverlaps(items, bounds) {
  for (const it of items) { it.x = it.tx; it.y = it.ty; }
  const n = items.length;
  if (n < 2) return;
  for (let iter = 0; iter < 26; iter++) {
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const a = items[i], b = items[j];
        let dx = b.x - a.x;
        let dy = b.y - a.y;
        let dist = Math.hypot(dx, dy);
        const minDist = (a.r + b.r) * 0.88 + 0.8;
        if (dist < minDist) {
          if (dist < 0.01) {
            const ang = ((i * 7 + j * 13) % 360) * (Math.PI / 180);
            dx = Math.cos(ang);
            dy = Math.sin(ang);
            dist = 1;
          }
          const push = (minDist - dist) * 0.48;
          const ux = dx / dist, uy = dy / dist;
          a.x -= ux * push;
          a.y -= uy * push;
          b.x += ux * push;
          b.y += uy * push;
        }
      }
    }
    const pull = iter < 14 ? 0.22 : 0.14;
    const maxDrift = 16;
    for (const it of items) {
      it.x += (it.tx - it.x) * pull;
      it.y += (it.ty - it.y) * pull;
      const offX = it.x - it.tx, offY = it.y - it.ty;
      const offD = Math.hypot(offX, offY);
      if (offD > maxDrift) {
        it.x = it.tx + (offX / offD) * maxDrift;
        it.y = it.ty + (offY / offD) * maxDrift;
      }
      it.x = Math.max(bounds.x1 + it.r, Math.min(bounds.x2 - it.r, it.x));
      it.y = Math.max(bounds.y1 + it.r, Math.min(bounds.y2 - it.r, it.y));
    }
  }
}

function placeCleanLabels(items, bounds) {
  const placedBoxes = [];
  const overlaps = (a, b) => !(a.x2 < b.x1 || a.x1 > b.x2 || a.y2 < b.y1 || a.y1 > b.y2);
  const inBounds = (b) => b.x1 >= bounds.x1 && b.x2 <= bounds.x2 && b.y1 >= bounds.y1 && b.y2 <= bounds.y2;
  const hitsCircle = (box, self) => items.some((other) => {
    if (other === self) return false;
    const cx = Math.max(box.x1, Math.min(other.x, box.x2));
    const cy = Math.max(box.y1, Math.min(other.y, box.y2));
    return Math.hypot(other.x - cx, other.y - cy) < other.r + 2;
  });
  for (const it of items) {
    const { o, x, y, r, short } = it;
    const estW = short.length * 5.4 + 4;
    const lh = 10;
    const candidates = [
      { lx: x + r + 3.5, ly: y + 3.5, anchor: "start", box: { x1: x + r + 2, x2: x + r + 2 + estW, y1: y - 5.5, y2: y + 4.5 } },
      { lx: x - r - 3.5, ly: y + 3.5, anchor: "end", box: { x1: x - r - 2 - estW, x2: x - r - 2, y1: y - 5.5, y2: y + 4.5 } },
      { lx: x, ly: y - r - 3.5, anchor: "middle", box: { x1: x - estW / 2, x2: x + estW / 2, y1: y - r - lh - 2, y2: y - r - 2 } },
      { lx: x, ly: y + r + 10, anchor: "middle", box: { x1: x - estW / 2, x2: x + estW / 2, y1: y + r + 1, y2: y + r + lh + 1 } },
    ];
    let chosen = candidates.find((c) => inBounds(c.box) && !placedBoxes.some((b) => overlaps(c.box, b)) && !hitsCircle(c.box, it)) || null;
    it.showLabel = chosen !== null || o.outlet === selectedOutlet;
    if (!chosen) chosen = candidates.find((c) => inBounds(c.box)) || candidates[0];
    if (it.showLabel) placedBoxes.push(chosen.box);
    it.lx = chosen.lx; it.ly = chosen.ly; it.anchor = chosen.anchor;
  }
}

function createSvgHud(el, svg, W, H) {
  const hud = el("g", { class: "compass-hud", visibility: "hidden" });
  const bg = el("rect", { rx: 6, class: "compass-hud-bg" });
  const t1 = el("text", { class: "compass-hud-title" });
  const t2 = el("text", { class: "compass-hud-sub" });
  hud.appendChild(bg);
  hud.appendChild(t1);
  hud.appendChild(t2);
  svg.appendChild(hud);
  return {
    show(sx, sy, r, line1, line2) {
      t1.textContent = line1;
      t2.textContent = line2;
      const bw = Math.max(line1.length * 5.8, line2.length * 5.3) + 18;
      const bh = 32;
      const bx = Math.max(6, Math.min(W - bw - 6, sx - bw / 2));
      const by = sy - r - bh - 10 > 6 ? sy - r - bh - 10 : Math.min(H - bh - 6, sy + r + 10);
      bg.setAttribute("x", bx.toFixed(1));
      bg.setAttribute("y", by.toFixed(1));
      bg.setAttribute("width", bw.toFixed(1));
      bg.setAttribute("height", String(bh));
      t1.setAttribute("x", (bx + 8).toFixed(1));
      t1.setAttribute("y", (by + 13).toFixed(1));
      t2.setAttribute("x", (bx + 8).toFixed(1));
      t2.setAttribute("y", (by + 25).toFixed(1));
      hud.setAttribute("visibility", "visible");
    },
    hide() { hud.setAttribute("visibility", "hidden"); },
  };
}

function attachSvgZoomPan(svg, vp, { W, H, cx, cy, rx, ry, viewState, onReset, onDragStart }) {
  const resetBtn = document.getElementById("compass-reset");
  const state = { suppressClick: false };
  const clampView = () => {
    viewState.k = Math.max(1, Math.min(8, viewState.k));
    const maxTx = rx * (viewState.k - 1) + rx * 0.4;
    const maxTy = ry * (viewState.k - 1) + ry * 0.4;
    if (viewState.k <= 1.001) {
      viewState.k = 1; viewState.tx = 0; viewState.ty = 0;
    } else {
      viewState.tx = Math.max(-maxTx, Math.min(maxTx, viewState.tx));
      viewState.ty = Math.max(-maxTy, Math.min(maxTy, viewState.ty));
    }
  };
  const applyTransform = () => {
    clampView();
    const { k, tx, ty } = viewState;
    const x = tx + cx * (1 - k);
    const y = ty + cy * (1 - k);
    vp.setAttribute("transform", `translate(${x.toFixed(2)},${y.toFixed(2)}) scale(${k.toFixed(4)})`);
    if (resetBtn) resetBtn.hidden = k <= 1.001 && Math.abs(tx) < 1 && Math.abs(ty) < 1;
  };
  applyTransform();

  const toSvg = (clientX, clientY) => {
    const rect = svg.getBoundingClientRect();
    if (!rect.width || !rect.height) return { x: cx, y: cy };
    return { x: ((clientX - rect.left) / rect.width) * W, y: ((clientY - rect.top) / rect.height) * H };
  };
  const toScreen = (x, y) => {
    const { k, tx, ty } = viewState;
    return { sx: tx + cx * (1 - k) + x * k, sy: ty + cy * (1 - k) + y * k };
  };

  svg.addEventListener("wheel", (e) => {
    e.preventDefault();
    if (onDragStart) onDragStart();
    const p = toSvg(e.clientX, e.clientY);
    const oldK = viewState.k;
    const newK = Math.max(1, Math.min(8, oldK * Math.exp(-e.deltaY * 0.0018)));
    const ratio = newK / oldK;
    viewState.tx = (p.x - cx) * (1 - ratio) + viewState.tx * ratio;
    viewState.ty = (p.y - cy) * (1 - ratio) + viewState.ty * ratio;
    viewState.k = newK;
    applyTransform();
  }, { passive: false });

  const pointers = new Map();
  let dragStart = null;
  let pinchStart = null;
  svg.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 1) {
      dragStart = { x: e.clientX, y: e.clientY, tx: viewState.tx, ty: viewState.ty, moved: false };
      pinchStart = null;
    } else if (pointers.size === 2) {
      for (const pid of pointers.keys()) { try { svg.setPointerCapture(pid); } catch {} }
      const [a, b] = [...pointers.values()];
      pinchStart = {
        dist: Math.hypot(b.x - a.x, b.y - a.y) || 1,
        mid: toSvg((a.x + b.x) / 2, (a.y + b.y) / 2),
        k: viewState.k, tx: viewState.tx, ty: viewState.ty,
      };
      dragStart = null;
      state.suppressClick = true;
    }
  });
  svg.addEventListener("pointermove", (e) => {
    if (!pointers.has(e.pointerId)) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 2 && pinchStart) {
      if (onDragStart) onDragStart();
      const [a, b] = [...pointers.values()];
      const dist = Math.hypot(b.x - a.x, b.y - a.y) || 1;
      const mid = toSvg((a.x + b.x) / 2, (a.y + b.y) / 2);
      const newK = Math.max(1, Math.min(8, pinchStart.k * (dist / pinchStart.dist)));
      const ratio = newK / pinchStart.k;
      viewState.k = newK;
      viewState.tx = (mid.x - cx) - (pinchStart.mid.x - cx - pinchStart.tx) * ratio;
      viewState.ty = (mid.y - cy) - (pinchStart.mid.y - cy - pinchStart.ty) * ratio;
      applyTransform();
    } else if (pointers.size === 1 && dragStart && viewState.k > 1.001) {
      const dxPx = e.clientX - dragStart.x;
      const dyPx = e.clientY - dragStart.y;
      const dragThresh = e.pointerType === "touch" ? 12 : 5;
      if (!dragStart.moved && Math.hypot(dxPx, dyPx) > dragThresh) {
        dragStart.moved = true;
        state.suppressClick = true;
        if (onDragStart) onDragStart();
        try { svg.setPointerCapture(e.pointerId); } catch {}
        svg.classList.add("dragging");
      }
      if (dragStart.moved) {
        const rect = svg.getBoundingClientRect();
        viewState.tx = dragStart.tx + dxPx * (rect.width ? W / rect.width : 1);
        viewState.ty = dragStart.ty + dyPx * (rect.height ? H / rect.height : 1);
        applyTransform();
      }
    }
  });
  const endPointer = (e) => {
    pointers.delete(e.pointerId);
    svg.classList.remove("dragging");
    if (pointers.size < 2) pinchStart = null;
    if (pointers.size === 0) {
      dragStart = null;
      if (state.suppressClick) setTimeout(() => { state.suppressClick = false; }, 0);
    }
  };
  svg.addEventListener("pointerup", endPointer);
  svg.addEventListener("pointercancel", endPointer);
  const doReset = () => {
    if (onReset) onReset();
    applyTransform();
  };
  svg.addEventListener("dblclick", doReset);
  if (resetBtn) resetBtn.onclick = doReset;
  return { state, toScreen, applyTransform };
}

const CHART_W = 500;
const CHART_H = 380;
const CHART_GROUPS = ["news", "tech", "science", "official", "aggregator"];

function fmtInt(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n.toLocaleString() : String(v ?? 0);
}

function outletShortLabel(outlet) {
  const clean = String(outlet || "")
    .replace(/^(www|newsfeed|feeds?|rss|m|amp)\./i, "")
    .replace(/\.(de|com|org|net|info|ch|at|co\.uk|fr|biz|io|gov|eu)$/i, "");
  return clean.length > 14 ? `${clean.slice(0, 13)}…` : clean;
}

function percentileSpan(vals, pct = 0.94) {
  if (!vals.length) return 0.25;
  const sorted = [...vals].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * pct)));
  const p = sorted[idx];
  return Math.min(1.0, Math.max(0.25, Math.ceil(Math.max(p, 0.15) * 1.2 * 10) / 10));
}

function chartPalette() {
  const cs = getComputedStyle(document.documentElement);
  const cssVar = (name, fb) => (cs.getPropertyValue(name) || "").trim() || fb;
  const colors = {
    bg: cssVar("--bg", "#0f172a"),
    panel: cssVar("--panel", "#1e293b"),
    border: cssVar("--border", "#334155"),
    muted: cssVar("--muted", "#94a3b8"),
    text: cssVar("--text", "#e2e8f0"),
    accent: cssVar("--accent", "#38bdf8"),
    accent2: cssVar("--accent-2", "#10b981"),
    danger: cssVar("--danger", "#ef4444"),
  };
  colors.groupColor = (g) => ({
    news: colors.accent,
    tech: colors.accent2,
    science: "#e09f3e",
    official: "#a78bfa",
    aggregator: colors.muted,
  }[g] || colors.accent);
  return colors;
}

function appendSvgDotGradients(el, defs, pal, prefix) {
  for (const grp of CHART_GROUPS) {
    const grad = el("radialGradient", { id: `${prefix}-${grp}`, cx: "34%", cy: "32%", r: "68%" });
    grad.appendChild(el("stop", { offset: "0%", "stop-color": "#ffffff", "stop-opacity": "0.85" }));
    grad.appendChild(el("stop", { offset: "34%", "stop-color": pal.groupColor(grp), "stop-opacity": "1" }));
    grad.appendChild(el("stop", { offset: "100%", "stop-color": pal.bg, "stop-opacity": "0.95" }));
    defs.appendChild(grad);
  }
}

function buildChartTopbar(groupsPresent, hintText) {
  const bar = document.createElement("div");
  bar.className = "compass-topbar";
  if (hintText) {
    const h = document.createElement("span");
    h.className = "compass-topbar-hint";
    h.textContent = hintText;
    bar.appendChild(h);
  }
  if (groupsPresent.length > 1) {
    const leg = document.createElement("span");
    leg.className = "compass-legend-items";
    for (const g of groupsPresent) {
      const item = document.createElement("span");
      item.className = "compass-legend-item";
      const dot = document.createElement("span");
      dot.className = `compass-legend-dot compass-legend-dot-${g}`;
      item.appendChild(dot);
      item.appendChild(document.createTextNode(groupLabel(g)));
      leg.appendChild(item);
    }
    bar.appendChild(leg);
  }
  return bar;
}

function renderCompass(outlets) {
  const showLowN = !!compassLownEl?.checked;
  const relative = !!compassRelEl?.checked && fleetMedian.econ != null && fleetMedian.soc != null;
  const autoZoom = compassZoomEl ? compassZoomEl.checked : true;
  const medE = relative ? fleetMedian.econ : 0;
  const medS = relative ? fleetMedian.soc : 0;

  const axisN = (o) => o.compass_n ?? o.political_n ?? 0;
  let pts = outlets.filter((o) =>
    o.economic_axis != null && o.social_axis != null
    && (activeGroup !== "all" || o.category_group !== "aggregator")
    && (showLowN || axisN(o) >= 10 || o.outlet === selectedOutlet)
  );
  // Fallback if no outlet has >=10 political samples yet (e.g. fresh install).
  if (!pts.length && !showLowN) {
    pts = outlets.filter((o) => o.economic_axis != null && o.social_axis != null);
  }

  const NS = "http://www.w3.org/2000/svg";
  const W = CHART_W, H = CHART_H;
  const PADX = 16, PADT = 26, PADB = 26;
  const cx = W / 2, cy = PADT + (H - PADT - PADB) / 2;
  const rx = (W - PADX * 2) / 2, ry = (H - PADT - PADB) / 2;
  const pal = chartPalette();

  let span = 1.0;
  if (autoZoom && pts.length) {
    const absVals = pts.map((o) => Math.max(Math.abs(o.economic_axis - medE), Math.abs(o.social_axis - medS)));
    span = pts.length >= 10 ? percentileSpan(absVals, 0.94) : Math.min(1.0, Math.max(0.25, Math.ceil(Math.max(...absVals, 0.15) * 1.15 * 10) / 10));
  }

  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  svg.setAttribute("class", "compass-svg");

  const el = (tag, attrs, text) => {
    const n = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs || {})) n.setAttribute(k, String(v));
    if (text != null) n.textContent = text;
    return n;
  };

  // Clip zoomed/panned plot contents neatly inside the chart area.
  const defs = el("defs");
  const clip = el("clipPath", { id: "compass-clip" });
  clip.appendChild(el("rect", { x: 0, y: 0, width: W, height: H }));
  defs.appendChild(clip);
  appendSvgDotGradients(el, defs, pal, "compass-dot");
  svg.appendChild(defs);

  svg.appendChild(el("rect", { x: 0, y: 0, width: W, height: H, class: "compass-bg" }));

  const clipGroup = el("g", { "clip-path": "url(#compass-clip)" });
  const vp = el("g", { class: "compass-vp" });
  clipGroup.appendChild(vp);
  svg.appendChild(clipGroup);

  // Subtle quadrant grid lines at ±50% of span (matches 3D floor grid)
  for (const frac of [-0.5, 0.5]) {
    const gx = cx + frac * rx;
    const gy = cy - frac * ry;
    vp.appendChild(el("line", { x1: gx, y1: PADT - ry * 3, x2: gx, y2: H - PADB + ry * 3, class: "compass-grid" }));
    vp.appendChild(el("line", { x1: PADX - rx * 3, y1: gy, x2: W - PADX + rx * 3, y2: gy, class: "compass-grid" }));
  }

  vp.appendChild(el("line", { x1: PADX - rx * 4, y1: cy, x2: W - PADX + rx * 4, y2: cy, class: "compass-axis" }));
  vp.appendChild(el("line", { x1: cx, y1: PADT - ry * 4, x2: cx, y2: H - PADB + ry * 4, class: "compass-axis" }));

  const spanLbl = span < 1.0 ? `±${span.toFixed(1)}` : "±1";
  const topLbl = relative ? T("ana.compassMoreCons", "More conservative ({s} vs median)").replace("{s}", spanLbl) : `${T("ana.compassCons", "Conservative")} (+${span.toFixed(1)})`;
  const botLbl = relative ? T("ana.compassMoreProg", "More progressive ({s} vs median)").replace("{s}", spanLbl) : `${T("ana.compassProg", "Progressive")} (-${span.toFixed(1)})`;
  const leftLbl = relative ? T("ana.compassLeft", "Left") : `${T("ana.compassLeft", "Left")} (-${span.toFixed(1)})`;
  const rightLbl = relative ? T("ana.compassMarket", "Market") : `${T("ana.compassMarket", "Market")} (+${span.toFixed(1)})`;

  svg.appendChild(el("text", { x: cx, y: 16, "text-anchor": "middle", class: "compass-lbl" }, topLbl));
  svg.appendChild(el("text", { x: cx, y: H - 10, "text-anchor": "middle", class: "compass-lbl" }, botLbl));
  svg.appendChild(el("text", { x: 10, y: cy - 6, "text-anchor": "start", class: "compass-lbl" }, leftLbl));
  svg.appendChild(el("text", { x: W - 10, y: cy - 6, "text-anchor": "end", class: "compass-lbl" }, rightLbl));

  const hud = createSvgHud(el, svg, W, H);
  let hoveredG = null;
  const clearHover = () => {
    if (hoveredG) hoveredG.classList.remove("hovered");
    hoveredG = null;
    vp.classList.remove("has-hover");
    hud.hide();
  };
  const zoomCtl = attachSvgZoomPan(svg, vp, {
    W, H, cx, cy, rx, ry,
    viewState: compassView,
    onReset: () => { compassView.k = 1; compassView.tx = 0; compassView.ty = 0; },
    onDragStart: clearHover,
  });

  if (!pts.length) {
    svg.appendChild(el("text", { x: cx, y: cy + 4, "text-anchor": "middle", class: "compass-empty" },
      T("ana.noPolSamples", "No political samples yet.")));
  } else {
    const ordered = [...pts].sort((a, b) => axisN(b) - axisN(a) || a.outlet.localeCompare(b.outlet));
    const items = ordered.map((o) => {
      const dx = (o.economic_axis - medE) / span;
      const dy = (o.social_axis - medS) / span;
      const tx = cx + Math.max(-1, Math.min(1, dx)) * rx;
      const ty = cy - Math.max(-1, Math.min(1, dy)) * ry;
      const r = Math.min(9.5, 4.0 + Math.sqrt(axisN(o) || 1) * 0.34);
      return { o, tx, ty, x: tx, y: ty, r, short: outletShortLabel(o.outlet) };
    });
    relaxOverlaps(items, { x1: PADX, x2: W - PADX, y1: PADT, y2: H - PADB });
    // Snap only the selected outlet back to its true coordinate (without shifting any other dots).
    for (const it of items) {
      if (it.o.outlet === selectedOutlet) { it.x = it.tx; it.y = it.ty; }
    }
    placeCleanLabels(items, { x1: 6, x2: W - 6, y1: PADT, y2: H - PADB - 6 });

    const drawItems = [...items.reverse()].sort((a, b) =>
      (a.o.outlet === selectedOutlet ? 1 : 0) - (b.o.outlet === selectedOutlet ? 1 : 0)
    );
    for (const it of drawItems) {
      const { o, tx, ty, x, y, r, short, lx, ly, anchor, showLabel } = it;
      const n = axisN(o);
      const lowN = n < 10;
      const grp = CHART_GROUPS.includes(o.category_group) ? o.category_group : "news";
      const g = el("g", {
        class: `compass-pt${o.outlet === selectedOutlet ? " active" : ""}${lowN ? " low-n" : ""}`,
        tabindex: "0",
        role: "button",
        "aria-label": o.outlet,
      });
      if (Math.hypot(x - tx, y - ty) > 4.5) {
        g.appendChild(el("line", { x1: tx.toFixed(1), y1: ty.toFixed(1), x2: x.toFixed(1), y2: y.toFixed(1), class: "compass-tether" }));
        g.appendChild(el("circle", { cx: tx.toFixed(1), cy: ty.toFixed(1), r: "1.8", class: "compass-anchor" }));
      }
      g.appendChild(el("circle", { cx: x.toFixed(1), cy: y.toFixed(1), r: (r + 8).toFixed(1), class: "compass-hit" }));
      g.appendChild(el("circle", { cx: x.toFixed(1), cy: y.toFixed(1), r: r.toFixed(1), class: "compass-dot", fill: `url(#compass-dot-${grp})` }));
      g.appendChild(el("text", {
        x: lx.toFixed(1), y: ly.toFixed(1), "text-anchor": anchor,
        class: `compass-pt-lbl${showLabel ? "" : " hidden-lbl"}`,
      }, short));

      const line1 = `${o.outlet} (${grp}, n=${n}${lowN ? ", low" : ""})`;
      const relStr = relative ? ` · rel ${fmtAxis(o.economic_axis - medE)}/${fmtAxis(o.social_axis - medS)}` : "";
      const line2 = `Econ ${fmtAxis(o.economic_axis)} · Social ${fmtAxis(o.social_axis)}${relStr}`;
      g.addEventListener("pointerenter", (e) => {
        if (e.pointerType !== "mouse") return;
        clearHover();
        hoveredG = g;
        g.classList.add("hovered");
        vp.classList.add("has-hover");
        const { sx, sy } = zoomCtl.toScreen(x, y);
        hud.show(sx, sy, r * compassView.k, line1, line2);
      });
      g.addEventListener("pointerleave", clearHover);
      g.addEventListener("click", () => {
        if (!zoomCtl.state.suppressClick) selectOutlet(o.outlet, { fromChart: true });
      });
      g.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") { e.preventDefault(); selectOutlet(o.outlet, { fromChart: true }); }
      });
      vp.appendChild(g);
    }
  }

  svg.addEventListener("pointerleave", clearHover);
  const groupsPresent = [...new Set(pts.map((o) => CHART_GROUPS.includes(o.category_group) ? o.category_group : "news"))];
  compassBox.replaceChildren(
    buildChartTopbar(groupsPresent, T("ana.chartHint2d", "Scroll to zoom · Drag to pan · Hover for exact values")),
    svg
  );
}

function renderScatterChart(outlets, mode) {
  const showLowN = !!compassLownEl?.checked;
  const isCbTone = mode === "clickbait_tone";
  let pts = outlets.filter((o) => {
    if (activeGroup === "all" && o.category_group === "aggregator") return false;
    if (o.clickbait_pct == null) return false;
    if (isCbTone && o.sensational_pct == null) return false;
    if (!isCbTone && o.avg_quality == null) return false;
    return showLowN || (o.analyzed || 0) >= 10 || o.outlet === selectedOutlet;
  });
  if (!pts.length && !showLowN) {
    pts = outlets.filter((o) =>
      o.clickbait_pct != null && (isCbTone ? o.sensational_pct != null : o.avg_quality != null)
    );
  }

  const NS = "http://www.w3.org/2000/svg";
  const W = CHART_W, H = CHART_H, PADL = 44, PADR = 18, PADT = 32, PADB = 34;
  const plotW = W - PADL - PADR, plotH = H - PADT - PADB;
  const pal = chartPalette();
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  svg.setAttribute("class", "compass-svg scatter-svg");

  const el = (tag, attrs, text) => {
    const n = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs || {})) n.setAttribute(k, String(v));
    if (text != null) n.textContent = text;
    return n;
  };

  const defs = el("defs");
  const clip = el("clipPath", { id: "scatter-clip" });
  clip.appendChild(el("rect", { x: PADL, y: PADT, width: plotW, height: plotH }));
  defs.appendChild(clip);
  appendSvgDotGradients(el, defs, pal, "scatter-dot");
  svg.appendChild(defs);

  svg.appendChild(el("rect", { x: 0, y: 0, width: W, height: H, class: "compass-bg" }));

  if (!pts.length) {
    svg.appendChild(el("text", { x: W / 2, y: H / 2 + 4, "text-anchor": "middle", class: "compass-empty" },
      T("ana.noAnalyzedSamples", "No analyzed samples yet.")));
    compassBox.replaceChildren(svg);
    return;
  }

  const clipGroup = el("g", { "clip-path": "url(#scatter-clip)" });
  const vp = el("g", { class: "compass-vp" });
  clipGroup.appendChild(vp);
  svg.appendChild(clipGroup);

  const xVals = pts.map((o) => o.clickbait_pct);
  const yVals = pts.map((o) => isCbTone ? o.sensational_pct : o.avg_quality);
  const xMax = Math.max(20, Math.min(100, Math.ceil(Math.max(...xVals, 10) / 10) * 10));
  const yMin = isCbTone ? 0 : Math.max(0, Math.floor(Math.min(...yVals) - 0.5));
  const yMax = isCbTone
    ? Math.max(20, Math.min(100, Math.ceil(Math.max(...yVals, 10) / 10) * 10))
    : Math.min(10, Math.ceil(Math.max(...yVals) + 0.5));
  const ySpan = Math.max(1, yMax - yMin);

  const toX = (v) => PADL + (Math.max(0, Math.min(xMax, v)) / xMax) * plotW;
  const toY = (v) => PADT + plotH - ((Math.max(yMin, Math.min(yMax, v)) - yMin) / ySpan) * plotH;

  // Subtle internal grid lines + plot axes inside zoomable viewport
  for (const frac of [0.25, 0.5, 0.75]) {
    const gx = PADL + plotW * frac;
    const gy = PADT + plotH * frac;
    vp.appendChild(el("line", { x1: gx.toFixed(1), y1: PADT, x2: gx.toFixed(1), y2: PADT + plotH, class: "compass-grid" }));
    vp.appendChild(el("line", { x1: PADL, y1: gy.toFixed(1), x2: PADL + plotW, y2: gy.toFixed(1), class: "compass-grid" }));
  }
  svg.appendChild(el("line", { x1: PADL, y1: PADT, x2: PADL, y2: PADT + plotH, class: "compass-grid" }));
  svg.appendChild(el("line", { x1: PADL, y1: PADT + plotH, x2: PADL + plotW, y2: PADT + plotH, class: "compass-grid" }));

  // Median reference lines
  const medX = median(xVals);
  const medY = median(yVals);
  if (medX != null) {
    const mx = toX(medX);
    vp.appendChild(el("line", { x1: mx.toFixed(1), y1: PADT, x2: mx.toFixed(1), y2: PADT + plotH, class: "compass-axis" }));
  }
  if (medY != null) {
    const my = toY(medY);
    vp.appendChild(el("line", { x1: PADL, y1: my.toFixed(1), x2: PADL + plotW, y2: my.toFixed(1), class: "compass-axis" }));
  }

  // Axis labels & ticks
  svg.appendChild(el("text", { x: PADL + plotW / 2, y: H - 9, "text-anchor": "middle", class: "compass-lbl" }, `Clickbait ≥4 (0–${xMax}%) →`));
  svg.appendChild(el("text", { x: 10, y: 16, "text-anchor": "start", class: "compass-lbl" },
    isCbTone ? `↑ Emotional + Alarmist (0–${yMax}%)` : `↑ Avg Quality (${yMin}–${yMax}/10)`));
  svg.appendChild(el("text", { x: PADL - 6, y: PADT + 6, "text-anchor": "end", class: "compass-lbl" }, isCbTone ? `${yMax}%` : String(yMax)));
  svg.appendChild(el("text", { x: PADL - 6, y: PADT + plotH, "text-anchor": "end", class: "compass-lbl" }, isCbTone ? "0%" : String(yMin)));
  svg.appendChild(el("text", { x: PADL + plotW, y: PADT + plotH + 13, "text-anchor": "end", class: "compass-lbl" }, `${xMax}%`));
  svg.appendChild(el("text", { x: PADL, y: PADT + plotH + 13, "text-anchor": "start", class: "compass-lbl" }, "0%"));

  const hud = createSvgHud(el, svg, W, H);
  let hoveredG = null;
  const clearHover = () => {
    if (hoveredG) hoveredG.classList.remove("hovered");
    hoveredG = null;
    vp.classList.remove("has-hover");
    hud.hide();
  };
  const zoomCtl = attachSvgZoomPan(svg, vp, {
    W, H, cx: PADL + plotW / 2, cy: PADT + plotH / 2, rx: plotW / 2, ry: plotH / 2,
    viewState: scatterView,
    onReset: () => { scatterView.k = 1; scatterView.tx = 0; scatterView.ty = 0; },
    onDragStart: clearHover,
  });

  const ordered = [...pts].sort((a, b) => (b.analyzed || 0) - (a.analyzed || 0) || a.outlet.localeCompare(b.outlet));
  const items = ordered.map((o) => {
    const tx = toX(o.clickbait_pct);
    const ty = toY(isCbTone ? o.sensational_pct : o.avg_quality);
    const r = Math.min(9.5, 4.0 + Math.sqrt(o.analyzed || 1) * 0.34);
    return { o, tx, ty, x: tx, y: ty, r, short: outletShortLabel(o.outlet) };
  });
  relaxOverlaps(items, { x1: PADL + 2, x2: PADL + plotW - 2, y1: PADT + 2, y2: PADT + plotH - 2 });
  for (const it of items) {
    if (it.o.outlet === selectedOutlet) { it.x = it.tx; it.y = it.ty; }
  }
  placeCleanLabels(items, { x1: PADL + 2, x2: PADL + plotW - 2, y1: PADT + 2, y2: PADT + plotH - 2 });

  const drawItems = [...items.reverse()].sort((a, b) =>
    (a.o.outlet === selectedOutlet ? 1 : 0) - (b.o.outlet === selectedOutlet ? 1 : 0)
  );
  for (const it of drawItems) {
    const { o, tx, ty, x, y, r, short, lx, ly, anchor, showLabel } = it;
    const lowN = (o.analyzed || 0) < 10;
    const grp = CHART_GROUPS.includes(o.category_group) ? o.category_group : "news";
    const g = el("g", {
      class: `compass-pt${o.outlet === selectedOutlet ? " active" : ""}${lowN ? " low-n" : ""}`,
      tabindex: "0",
      role: "button",
      "aria-label": o.outlet,
    });
    if (Math.hypot(x - tx, y - ty) > 4.5) {
      g.appendChild(el("line", { x1: tx.toFixed(1), y1: ty.toFixed(1), x2: x.toFixed(1), y2: y.toFixed(1), class: "compass-tether" }));
      g.appendChild(el("circle", { cx: tx.toFixed(1), cy: ty.toFixed(1), r: "1.8", class: "compass-anchor" }));
    }
    g.appendChild(el("circle", { cx: x.toFixed(1), cy: y.toFixed(1), r: (r + 8).toFixed(1), class: "compass-hit" }));
    g.appendChild(el("circle", { cx: x.toFixed(1), cy: y.toFixed(1), r: r.toFixed(1), class: "compass-dot", fill: `url(#scatter-dot-${grp})` }));
    g.appendChild(el("text", {
      x: lx.toFixed(1), y: ly.toFixed(1), "text-anchor": anchor,
      class: `compass-pt-lbl${showLabel ? "" : " hidden-lbl"}`,
    }, short));

    const line1 = `${o.outlet} (${grp}, n=${o.analyzed}${lowN ? ", low" : ""})`;
    const line2 = isCbTone
      ? `Clickbait ≥4: ${o.clickbait_pct}% · Sensational: ${o.sensational_pct}% · Opinion: ${o.opinionated_pct ?? 0}%`
      : `Quality: ${o.avg_quality?.toFixed(1)}/10 · Clickbait ≥4: ${o.clickbait_pct}%`;
    g.addEventListener("pointerenter", (e) => {
      if (e.pointerType !== "mouse") return;
      clearHover();
      hoveredG = g;
      g.classList.add("hovered");
      vp.classList.add("has-hover");
      const { sx, sy } = zoomCtl.toScreen(x, y);
      hud.show(sx, sy, r * scatterView.k, line1, line2);
    });
    g.addEventListener("pointerleave", clearHover);
    g.addEventListener("click", () => {
      if (!zoomCtl.state.suppressClick) selectOutlet(o.outlet, { fromChart: true });
    });
    g.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); selectOutlet(o.outlet, { fromChart: true }); }
    });
    vp.appendChild(g);
  }
  svg.addEventListener("pointerleave", clearHover);
  const groupsPresent = [...new Set(pts.map((o) => CHART_GROUPS.includes(o.category_group) ? o.category_group : "news"))];
  compassBox.replaceChildren(
    buildChartTopbar(groupsPresent, T("ana.chartHint2d", "Scroll to zoom · Drag to pan · Hover for exact values")),
    svg
  );
}

let space3dCam = { yaw: -0.58, pitch: 0.40, zoom: 1.16 };
const SPACE3D_DEFAULT = { yaw: -0.58, pitch: 0.40, zoom: 1.16 };
const SPACE3D_Z_META = {
  avg_quality: { key: "ana.zQuality", label: "Quality", fmt: (v) => `${Number(v).toFixed(1)}/10`, isPct: false },
  clickbait_pct: { key: "ana.zClickbait", label: "Clickbait ≥4", fmt: (v) => `${Math.round(v)}%`, isPct: true },
  factual_pct: { key: "ana.zNeutral", label: "Neutral tone", fmt: (v) => `${Math.round(v)}%`, isPct: true },
  sensational_pct: { key: "ana.zSensational", label: "Sensational tone", fmt: (v) => `${Math.round(v)}%`, isPct: true },
  opinionated_pct: { key: "ana.zOpinionated", label: "Opinionated", fmt: (v) => `${Math.round(v)}%`, isPct: true },
};

function render3DSpace(outlets) {
  const showLowN = !!compassLownEl?.checked;
  const relative = !!compassRelEl?.checked && fleetMedian.econ != null && fleetMedian.soc != null;
  const autoZoom = compassZoomEl ? compassZoomEl.checked : true;
  const medE = relative ? fleetMedian.econ : 0;
  const medS = relative ? fleetMedian.soc : 0;
  const zKey = space3dZEl?.value || "avg_quality";
  const zMeta = SPACE3D_Z_META[zKey] || SPACE3D_Z_META.avg_quality;
  const axisN = (o) => o.compass_n ?? o.political_n ?? 0;

  let pts = outlets.filter((o) =>
    o.economic_axis != null && o.social_axis != null && o[zKey] != null
    && (activeGroup !== "all" || o.category_group !== "aggregator")
    && (showLowN || axisN(o) >= 10 || o.outlet === selectedOutlet)
  );
  if (!pts.length && !showLowN) {
    pts = outlets.filter((o) => o.economic_axis != null && o.social_axis != null && o[zKey] != null);
  }

  const W = CHART_W, H = CHART_H;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const canvas = document.createElement("canvas");
  canvas.className = "compass-canvas";
  canvas.width = W * dpr;
  canvas.height = H * dpr;
  canvas.setAttribute("aria-label", `3D outlet space: Economic, Social, and ${zMeta.label} (drag to rotate, scroll or pinch to zoom)`);
  const ctx = canvas.getContext("2d");

  const colors = chartPalette();
  const groupColor = colors.groupColor;

  // Match 2D compass Auto-zoom & Relative-to-median scaling so 2D and 3D stay in sync.
  let xySpan = 1.0;
  if (autoZoom && pts.length) {
    const absXY = pts.map((o) => Math.max(Math.abs(o.economic_axis - medE), Math.abs(o.social_axis - medS)));
    xySpan = pts.length >= 10 ? percentileSpan(absXY, 0.94) : Math.min(1.0, Math.max(0.25, Math.ceil(Math.max(...absXY, 0.15) * 1.15 * 10) / 10));
  }
  const zVals = pts.map((o) => Number(o[zKey]));
  const zMin = zMeta.isPct ? 0 : (zVals.length ? Math.max(0, Math.floor(Math.min(...zVals) - 0.5)) : 0);
  const zMax = zMeta.isPct
    ? Math.max(25, Math.min(100, Math.ceil(Math.max(...zVals, 10) / 10) * 10))
    : (zVals.length ? Math.min(10, Math.ceil(Math.max(...zVals) + 0.5)) : 10);
  const zSpan = Math.max(1, zMax - zMin);
  const FLOOR_Y = -0.66;
  const CEIL_Y = 0.72;

  const nodes = pts.map((o) => {
    const nx = Math.max(-1, Math.min(1, (o.economic_axis - medE) / xySpan));
    const ny = Math.max(-1, Math.min(1, (o.social_axis - medS) / xySpan));
    const nzFrac = Math.max(0, Math.min(1, (Number(o[zKey]) - zMin) / zSpan));
    const wy = FLOOR_Y + nzFrac * (CEIL_Y - FLOOR_Y);
    const short = outletShortLabel(o.outlet);
    const n = axisN(o);
    return {
      o, short, n, lowN: n < 10,
      wx: nx, wy, wz: -ny,
      baseR: Math.min(8.5, 4 + Math.sqrt(n || 1) * 0.3),
      color: groupColor(o.category_group || "news"),
    };
  });

  const resetBtn = document.getElementById("compass-reset");
  const syncResetBtn = () => {
    if (!resetBtn) return;
    const moved = Math.abs(space3dCam.yaw - SPACE3D_DEFAULT.yaw) > 0.02
      || Math.abs(space3dCam.pitch - SPACE3D_DEFAULT.pitch) > 0.02
      || Math.abs(space3dCam.zoom - SPACE3D_DEFAULT.zoom) > 0.02;
    resetBtn.hidden = !moved;
  };

  let hovered = null;
  let projectedNodes = [];

  const project = (wx, wy, wz) => {
    const cosY = Math.cos(space3dCam.yaw), sinY = Math.sin(space3dCam.yaw);
    const cosP = Math.cos(space3dCam.pitch), sinP = Math.sin(space3dCam.pitch);
    const x1 = wx * cosY - wz * sinY;
    const z1 = wx * sinY + wz * cosY;
    const y2 = wy * cosP - z1 * sinP;
    const z2 = wy * sinP + z1 * cosP;
    const depth = Math.max(0.8, 4.1 - z2);
    const scale = (450 * space3dCam.zoom) / depth;
    return { sx: W / 2 + x1 * scale, sy: H / 2 + 12 - y2 * scale, depth, scale };
  };

  const draw = () => {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = colors.bg;
    ctx.fillRect(0, 0, W, H);

    if (!nodes.length) {
      ctx.fillStyle = colors.muted;
      ctx.font = "11px system-ui, sans-serif";
      ctx.textAlign = "center";
      ctx.fillText(T("ana.no3dSamples", "No samples with political & Z-axis data yet."), W / 2, H / 2);
      return;
    }

    // 1. Floor plane & grid at wy = FLOOR_Y
    const corners = [
      project(-1, FLOOR_Y, -1), project(1, FLOOR_Y, -1),
      project(1, FLOOR_Y, 1), project(-1, FLOOR_Y, 1),
    ];
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(corners[0].sx, corners[0].sy);
    for (let i = 1; i < 4; i++) ctx.lineTo(corners[i].sx, corners[i].sy);
    ctx.closePath();
    ctx.fillStyle = colors.panel;
    ctx.globalAlpha = 0.42;
    ctx.fill();
    ctx.globalAlpha = 0.7;
    ctx.strokeStyle = colors.border;
    ctx.lineWidth = 1;
    ctx.stroke();

    // Subtle grid lines on floor (matches 2D ±50% grid)
    ctx.globalAlpha = 0.35;
    ctx.beginPath();
    for (const t of [-0.5, 0.5]) {
      const a = project(t, FLOOR_Y, -1), b = project(t, FLOOR_Y, 1);
      ctx.moveTo(a.sx, a.sy); ctx.lineTo(b.sx, b.sy);
      const c = project(-1, FLOOR_Y, t), d = project(1, FLOOR_Y, t);
      ctx.moveTo(c.sx, c.sy); ctx.lineTo(d.sx, d.sy);
    }
    ctx.stroke();

    // Main X (Econ) and Y (Social) floor axes
    ctx.globalAlpha = 0.8;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    const xL = project(-1, FLOOR_Y, 0), xR = project(1, FLOOR_Y, 0);
    const yC = project(0, FLOOR_Y, -1), yP = project(0, FLOOR_Y, 1);
    ctx.moveTo(xL.sx, xL.sy); ctx.lineTo(xR.sx, xR.sy);
    ctx.moveTo(yC.sx, yC.sy); ctx.lineTo(yP.sx, yP.sy);
    ctx.stroke();

    // Vertical Z-axis pillar on back-left corner (-1, FLOOR_Y..CEIL_Y, -1)
    ctx.setLineDash([]);
    const zBot = project(-1, FLOOR_Y, -1);
    const zTop = project(-1, CEIL_Y, -1);
    ctx.beginPath();
    ctx.moveTo(zBot.sx, zBot.sy);
    ctx.lineTo(zTop.sx, zTop.sy);
    ctx.stroke();
    ctx.restore();

    // Axis end labels
    ctx.fillStyle = colors.muted;
    ctx.font = "10px system-ui, sans-serif";
    ctx.textAlign = "center";
    const lblLeft = project(-1.16, FLOOR_Y, 0);
    const lblRight = project(1.16, FLOOR_Y, 0);
    const lblCons = project(0, FLOOR_Y, -1.24);
    const lblProg = project(0, FLOOR_Y, 1.18);
    const lblZTop = project(-1.02, CEIL_Y + 0.14, -1.02);
    ctx.fillText(relative ? T("ana.compassLeft", "Left") : `${T("ana.compassLeft", "Left")} (-${xySpan.toFixed(1)})`, lblLeft.sx, lblLeft.sy + 3);
    ctx.fillText(relative ? T("ana.compassMarket", "Market") : `${T("ana.compassMarket", "Market")} (+${xySpan.toFixed(1)})`, lblRight.sx, lblRight.sy + 3);
    ctx.fillText(T("ana.compassCons", "Conservative"), lblCons.sx, lblCons.sy + 3);
    ctx.fillText(T("ana.compassProg", "Progressive"), lblProg.sx, lblProg.sy + 3);
    ctx.fillText(`↑ ${T(zMeta.key, zMeta.label)} (${zMeta.fmt(zMax)})`, lblZTop.sx, lblZTop.sy);

    // 2. Project & depth-sort outlets (back-to-front painter's algorithm)
    projectedNodes = nodes.map((nd) => {
      const p = project(nd.wx, nd.wy, nd.wz);
      const fp = project(nd.wx, FLOOR_Y, nd.wz);
      const r = Math.max(3.2, nd.baseR * (p.scale / 115));
      return { nd, sx: p.sx, sy: p.sy, depth: p.depth, r, fx: fp.sx, fy: fp.sy };
    }).sort((a, b) => b.depth - a.depth);

    // Draw drop-lines & shaded spheres back-to-front first
    for (const item of projectedNodes) {
      const { nd, sx, sy, r, fx, fy } = item;
      const isSel = nd.o.outlet === selectedOutlet;
      const isHov = hovered && hovered.nd === nd;

      ctx.save();
      ctx.strokeStyle = isSel || isHov ? nd.color : colors.muted;
      ctx.globalAlpha = isSel || isHov ? 0.85 : (nd.lowN ? 0.16 : 0.30);
      ctx.lineWidth = isSel || isHov ? 1.5 : 1;
      ctx.beginPath();
      ctx.moveTo(fx, fy);
      ctx.lineTo(sx, sy);
      ctx.stroke();

      ctx.fillStyle = nd.color;
      ctx.globalAlpha = isSel || isHov ? 0.65 : 0.24;
      ctx.beginPath();
      ctx.arc(fx, fy, Math.max(1.5, r * 0.34), 0, Math.PI * 2);
      ctx.fill();

      ctx.globalAlpha = isSel || isHov ? 1 : (nd.lowN ? 0.55 : 0.92);
      const grad = ctx.createRadialGradient(sx - r * 0.32, sy - r * 0.32, r * 0.12, sx, sy, r);
      grad.addColorStop(0, "#ffffff");
      grad.addColorStop(0.34, nd.color);
      grad.addColorStop(1, colors.bg);
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(sx, sy, r, 0, Math.PI * 2);
      ctx.fill();

      ctx.strokeStyle = isSel || isHov ? colors.text : colors.bg;
      ctx.lineWidth = isSel || isHov ? 1.8 : 1.1;
      if (nd.lowN && !isSel) ctx.setLineDash([2, 1.5]);
      ctx.stroke();
      ctx.restore();
    }

    // Draw labels in priority order (selected -> hovered -> highest sample count) so key outlets stay legible
    const placedLabels = [];
    const labelCollides = (box) => placedLabels.some((b) => !(box.x2 < b.x1 || box.x1 > b.x2 || box.y2 < b.y1 || box.y1 > b.y2));
    const labelOrder = [...projectedNodes].sort((a, b) =>
      (b.nd.o.outlet === selectedOutlet ? 1 : 0) - (a.nd.o.outlet === selectedOutlet ? 1 : 0)
      || ((hovered && hovered.nd === b.nd) ? 1 : 0) - ((hovered && hovered.nd === a.nd) ? 1 : 0)
      || b.nd.n - a.nd.n
    );
    for (const item of labelOrder) {
      const { nd, sx, sy, r } = item;
      const isSel = nd.o.outlet === selectedOutlet;
      const isHov = hovered && hovered.nd === nd;
      ctx.font = `${isSel || isHov ? "bold " : ""}10px system-ui, sans-serif`;
      const tw = ctx.measureText(nd.short).width;
      const pad = 2;
      const candidates = [
        { lx: sx + r + 4, ly: sy + 3.5, align: "left", box: { x1: sx + r + 2, x2: sx + r + 6 + tw + pad, y1: sy - 7.5, y2: sy + 5.5 } },
        { lx: sx - r - 4, ly: sy + 3.5, align: "right", box: { x1: sx - r - 6 - tw - pad, x2: sx - r - 2, y1: sy - 7.5, y2: sy + 5.5 } },
        { lx: sx, ly: sy - r - 4, align: "center", box: { x1: sx - tw / 2 - pad, x2: sx + tw / 2 + pad, y1: sy - r - 15, y2: sy - r - 2 } },
      ];
      let chosen = null;
      for (const c of candidates) {
        if (c.box.x1 >= 6 && c.box.x2 <= W - 6 && c.box.y1 >= 14 && c.box.y2 <= H - 14 && !labelCollides(c.box)) {
          chosen = c;
          break;
        }
      }
      if (!chosen && (isSel || isHov)) chosen = candidates[0];
      if (!chosen) continue;
      placedLabels.push(chosen.box);
      ctx.save();
      ctx.lineWidth = 3;
      ctx.strokeStyle = colors.bg;
      ctx.textAlign = chosen.align;
      ctx.strokeText(nd.short, chosen.lx, chosen.ly);
      ctx.fillStyle = isSel || isHov ? colors.text : colors.muted;
      ctx.fillText(nd.short, chosen.lx, chosen.ly);
      ctx.restore();
    }

    // 5. Hover HUD card
    if (hovered) {
      const o = hovered.nd.o;
      const line1 = `${o.outlet} (${o.category_group || "news"}, n=${hovered.nd.n})`;
      const line2 = `Econ ${fmtAxis(o.economic_axis)} · Soc ${fmtAxis(o.social_axis)} · ${zMeta.label} ${zMeta.fmt(o[zKey])}`;
      ctx.font = "bold 10px system-ui, sans-serif";
      const w1 = ctx.measureText(line1).width;
      ctx.font = "9.5px system-ui, sans-serif";
      const w2 = ctx.measureText(line2).width;
      const bw = Math.max(w1, w2) + 14;
      const bh = 32;
      const bx = Math.max(6, Math.min(W - bw - 6, hovered.sx - bw / 2));
      const by = hovered.sy - hovered.r - bh - 8 > 6 ? hovered.sy - hovered.r - bh - 8 : hovered.sy + hovered.r + 8;
      ctx.save();
      ctx.fillStyle = colors.panel;
      ctx.strokeStyle = colors.border;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.roundRect(bx, by, bw, bh, 6);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = colors.text;
      ctx.font = "bold 10px system-ui, sans-serif";
      ctx.textAlign = "left";
      ctx.fillText(line1, bx + 7, by + 13);
      ctx.fillStyle = colors.muted;
      ctx.font = "9.5px system-ui, sans-serif";
      ctx.fillText(line2, bx + 7, by + 26);
      ctx.restore();
    }
    syncResetBtn();
  };

  const toCanvas = (clientX, clientY) => {
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return { x: W / 2, y: H / 2 };
    return {
      x: ((clientX - rect.left) / rect.width) * W,
      y: ((clientY - rect.top) / rect.height) * H,
    };
  };

  const hitTest = (x, y, isTouch = false) => {
    const minHit = isTouch ? 20 : 12;
    const pad = isTouch ? 10 : 6;
    for (let i = projectedNodes.length - 1; i >= 0; i--) {
      const it = projectedNodes[i];
      if (Math.hypot(it.sx - x, it.sy - y) <= Math.max(minHit, it.r + pad)) return it;
    }
    return null;
  };

  const pointers = new Map();
  let orbitStart = null;
  let pinchStart = null;
  let moved = false;

  canvas.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    try { canvas.setPointerCapture(e.pointerId); } catch {}
    if (pointers.size === 1) {
      orbitStart = { x: e.clientX, y: e.clientY, yaw: space3dCam.yaw, pitch: space3dCam.pitch };
      pinchStart = null;
      moved = false;
    } else if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      pinchStart = { dist: Math.hypot(b.x - a.x, b.y - a.y) || 1, zoom: space3dCam.zoom };
      orbitStart = null;
      moved = true;
    }
  });

  canvas.addEventListener("pointermove", (e) => {
    if (!pointers.has(e.pointerId)) {
      if (e.pointerType === "mouse") {
        const p = toCanvas(e.clientX, e.clientY);
        const h = hitTest(p.x, p.y);
        if (h !== hovered) {
          hovered = h;
          canvas.classList.toggle("pointing", !!h);
          draw();
        }
      }
      return;
    }
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 2 && pinchStart) {
      const [a, b] = [...pointers.values()];
      const dist = Math.hypot(b.x - a.x, b.y - a.y) || 1;
      space3dCam.zoom = Math.max(0.65, Math.min(3.2, pinchStart.zoom * (dist / pinchStart.dist)));
      hovered = null;
      draw();
    } else if (pointers.size === 1 && orbitStart) {
      const dx = e.clientX - orbitStart.x;
      const dy = e.clientY - orbitStart.y;
      const dragThresh = e.pointerType === "touch" ? 12 : 5;
      if (!moved && Math.hypot(dx, dy) > dragThresh) {
        moved = true;
        hovered = null;
        canvas.classList.add("dragging");
      }
      if (moved) {
        space3dCam.yaw = orbitStart.yaw + dx * 0.01;
        space3dCam.pitch = Math.max(-0.15, Math.min(1.48, orbitStart.pitch + dy * 0.009));
        draw();
      }
    }
  });

  const endPointer = (e) => {
    const wasSingleTap = pointers.size === 1 && !moved;
    pointers.delete(e.pointerId);
    canvas.classList.remove("dragging");
    if (pointers.size < 2) pinchStart = null;
    if (pointers.size === 0) {
      orbitStart = null;
      if (wasSingleTap) {
        const p = toCanvas(e.clientX, e.clientY);
        const h = hitTest(p.x, p.y, e.pointerType === "touch");
        if (h) selectOutlet(h.nd.o.outlet, { fromChart: true });
      }
    }
  };
  canvas.addEventListener("pointerup", endPointer);
  canvas.addEventListener("pointercancel", endPointer);
  canvas.addEventListener("pointerleave", () => {
    if (hovered) { hovered = null; canvas.classList.remove("pointing"); draw(); }
  });

  canvas.addEventListener("wheel", (e) => {
    e.preventDefault();
    const factor = Math.exp(-e.deltaY * 0.0018);
    space3dCam.zoom = Math.max(0.65, Math.min(3.2, space3dCam.zoom * factor));
    draw();
  }, { passive: false });

  const reset3D = () => {
    space3dCam = { ...SPACE3D_DEFAULT };
    draw();
  };
  canvas.addEventListener("dblclick", reset3D);
  if (resetBtn) resetBtn.onclick = reset3D;

  const groupsPresent = [...new Set(nodes.map((n) => CHART_GROUPS.includes(n.o.category_group) ? n.o.category_group : "news"))];
  compassBox.replaceChildren(
    buildChartTopbar(groupsPresent, T("ana.chartHint3d", "Drag to orbit · Scroll / pinch to zoom")),
    canvas
  );
  draw();
}

function renderAnalysisChart(outlets) {
  const isCompass = chartMode === "compass";
  const is3D = chartMode === "space3d";
  if (compassZoomWrap) compassZoomWrap.hidden = !(isCompass || is3D);
  if (compassRelWrap) compassRelWrap.hidden = !(isCompass || is3D);
  if (zaxisWrap) zaxisWrap.hidden = !is3D;
  if (isCompass) renderCompass(outlets);
  else if (is3D) render3DSpace(outlets);
  else renderScatterChart(outlets, chartMode);
}

function renderOutletHighlights(outlets) {
  if (!outletHighlightsEl) return;
  const pool = activeGroup === "all"
    ? outlets.filter((o) => o.category_group !== "aggregator")
    : outlets;
  if (!pool.length) {
    outletHighlightsEl.hidden = true;
    return;
  }
  const totals = { factual: 0, opinionated: 0, emotional: 0, alarmist: 0 };
  let totalSamples = 0;
  for (const o of pool) {
    totalSamples += o.analyzed || 0;
    const t = o.tones || {};
    for (const k of Object.keys(totals)) totals[k] += t[k] || 0;
  }
  const sampled = pool.filter((o) => (o.analyzed || 0) >= 5);
  const topBy = (arr, fn, minVal = 0) => {
    const eligible = arr.filter((o) => fn(o) != null && fn(o) > minVal);
    if (!eligible.length) return null;
    eligible.sort((a, b) => fn(b) - fn(a) || (b.analyzed || 0) - (a.analyzed || 0));
    return eligible[0];
  };
  const bestQ = topBy(pool.filter((o) => (o.quality_n || 0) >= 10), (o) => o.quality_shrunk ?? o.avg_quality);
  const fastest = topBy(pool.filter((o) => o.first_pct != null && o.articles >= 10), (o) => o.first_pct);
  const mostCb = topBy(sampled, (o) => o.clickbait_pct, 0);
  const mostOp = topBy(sampled, (o) => o.opinionated_pct, 0);
  const mostAl = topBy(sampled, (o) => o.alarmist_pct, 0);

  const chips = [
    bestQ ? { label: T("ana.highQuality", "Highest quality"), o: bestQ.outlet, val: `${bestQ.avg_quality.toFixed(1)}/10` } : null,
    fastest ? { label: T("ana.fastest", "Fastest"), o: fastest.outlet, val: `${fastest.first_pct}%` } : null,
    mostCb ? { label: T("ana.highClickbait", "Highest clickbait"), o: mostCb.outlet, val: `${mostCb.clickbait_pct}%` } : null,
    mostOp ? { label: T("ana.mostOpinion", "Most opinion"), o: mostOp.outlet, val: `${mostOp.opinionated_pct}%` } : null,
    mostAl ? { label: T("ana.mostAlarmist", "Most alarmist"), o: mostAl.outlet, val: `${mostAl.alarmist_pct}%` } : null,
  ].filter(Boolean);

  outletHighlightsEl.hidden = false;
  outletHighlightsEl.innerHTML = `
    <div class="oh-tone">
      <span class="muted">${esc(T("ana.groupTone", "{n} outlets · {s} samples · Group tone:").replace("{n}", pool.length).replace("{s}", totalSamples))}</span>
      ${toneBarHtml(totals, totalSamples)}
    </div>
    ${chips.length ? `<div class="oh-chips">${chips.map((c) =>
      `<button type="button" class="pill similar-chip" data-jump-outlet="${esc(c.o)}" title="≥5 Samples"><span class="muted">${esc(c.label)}:</span> <b>${esc(c.o)}</b> <span class="muted">${esc(c.val)}</span></button>`
    ).join("")}</div>` : ""}`;
  outletHighlightsEl.querySelectorAll("[data-jump-outlet]").forEach((btn) => {
    btn.addEventListener("click", () => selectOutlet(btn.dataset.jumpOutlet));
  });
}

let outletColSort = "articles";
let outletColDir = -1; // -1 desc, 1 asc

function syncOutletSortHeaders() {
  document.querySelectorAll("#outlets-table th.sortable").forEach((th) => {
    const col = th.dataset.col;
    const base = th.dataset.label || th.textContent.replace(/\s*[↑↓]$/, "");
    th.dataset.label = base;
    const on = col === outletColSort;
    th.classList.toggle("sorted", on);
    th.textContent = on ? `${base} ${outletColDir > 0 ? "↑" : "↓"}` : base;
  });
}

document.querySelectorAll("#outlets-table th.sortable").forEach((th) => {
  const colToDropdown = {
    articles: "articles", avg_quality: "quality", first_pct: "first",
    analyzed: "analyzed", clickbait_pct: "clickbait", factual_pct: "factual",
  };
  const act = () => {
    const col = th.dataset.col;
    if (outletColSort === col) outletColDir = -outletColDir;
    else { outletColSort = col; outletColDir = col === "outlet" ? 1 : -1; }
    if (outletSortEl && colToDropdown[col]) outletSortEl.value = colToDropdown[col];
    syncOutletSortHeaders();
    renderOutletsTable();
  };
  th.addEventListener("click", act);
  th.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); act(); } });
});

outletSortEl?.addEventListener("change", () => {
  const map = {
    articles: ["articles", -1], quality: ["avg_quality", -1], first: ["first_pct", -1],
    exclusive: ["exclusive_pct", -1], analyzed: ["analyzed", -1], clickbait: ["clickbait_pct", -1],
    factual: ["factual_pct", -1], opinionated: ["opinionated_pct", -1],
    emotional: ["emotional_pct", -1], alarmist: ["alarmist_pct", -1],
    econ_left: ["economic_axis", 1], econ_right: ["economic_axis", -1],
    soc_prog: ["social_axis", 1], soc_cons: ["social_axis", -1],
  };
  const pair = map[outletSortEl.value];
  if (pair) { [outletColSort, outletColDir] = pair; syncOutletSortHeaders(); }
  renderOutletsTable();
});

function toneBarCompactHtml(o) {
  const n = o.analyzed || 0;
  if (!n) return '<span class="muted">–</span>';
  const t = o.tones || {};
  const order = ["factual", "opinionated", "emotional", "alarmist"];
  let x = 0;
  const segs = order.filter((k) => (t[k] || 0) > 0).map((k) => {
    const pct = (100 * t[k]) / n;
    const rect = `<rect x="${x.toFixed(2)}" y="0" width="${pct.toFixed(2)}" height="8" class="tone-seg tone-${k}"></rect>`;
    x += pct;
    return rect;
  }).join("");
  const tip = order.map((k) => `${toneLabel(k)}: ${Math.round((100 * (t[k] || 0)) / n)}%`).join(" · ") + ` (n=${n})`;
  return `<div class="tone-bar-cell" title="${esc(tip)}"><svg class="tone-bar" viewBox="0 0 100 8" preserveAspectRatio="none" aria-label="${esc(tip)}">${segs}</svg></div>`;
}

const expandedMobileOutlets = new Set();

function renderOutletsTable() {
  const q = outletSearchEl.value.trim().toLowerCase();
  const minSamples = Number(outletMinSamplesEl?.value || 0);
  const rows = filteredOutlets().filter((o) =>
    (o.analyzed || 0) >= minSamples
    && (!q || o.outlet.toLowerCase().includes(q)
      || (o.feeds || []).some((f) => f.toLowerCase().includes(q))
      || (o.top_tags || []).some((t) => t.toLowerCase().includes(q)))
  );
  rows.sort((a, b) => {
    if (outletColSort === "outlet") return a.outlet.localeCompare(b.outlet) * outletColDir;
    const key = outletColSort === "avg_quality" ? "quality_shrunk" : outletColSort;
    const va = a[key] ?? a[outletColSort];
    const vb = b[key] ?? b[outletColSort];
    if (va == null && vb == null) return 0;
    if (va == null) return 1;
    if (vb == null) return -1;
    return (Number(va) - Number(vb)) * outletColDir || (b.analyzed || 0) - (a.analyzed || 0) || (b.articles || 0) - (a.articles || 0);
  });
  if (!rows.length) {
    outletsBodyEl.innerHTML = `<tr><td colspan="8" class="muted">${esc(T("ana.noOutletsMatch", "No outlets match."))}</td></tr>`;
    return;
  }
  const fmtSamplePct = (val, n, extraTip = "") => {
    if (val == null) return '<span class="muted">–</span>';
    const low = (n || 0) < 10;
    const tip = `${extraTip ? `${extraTip} · ` : ""}n=${n}${low ? " (low sample)" : ""}`;
    return `<span class="${low ? "muted" : ""}" title="${esc(tip)}">${val}%</span>`;
  };
  outletsBodyEl.innerHTML = rows.map((o) => {
    const axisN = o.compass_n ?? o.political_n ?? 0;
    const lowAxis = axisN < 10;
    const n = o.analyzed || 0;
    const compass = o.economic_axis != null
      ? `<span class="${lowAxis ? "muted" : ""}" title="econ n=${o.econ_n ?? axisN}, soc n=${o.soc_n ?? axisN}">${fmtAxis(o.economic_axis)} / ${fmtAxis(o.social_axis)}</span>`
      : '<span class="muted">–</span>';
    const qTitle = o.avg_quality != null
      ? `Avg ${o.avg_quality.toFixed(1)}/10 (n=${o.quality_n ?? o.articles})${o.quality_shrunk != null ? ` · Bayesian rank ${o.quality_shrunk.toFixed(2)}` : ""}`
      : "";
    const cbCell = fmtSamplePct(o.clickbait_pct, n, o.avg_clickbait != null ? `Mean ${o.avg_clickbait}/10` : "");
    const warn = o.paywall_warning
      ? ' <span class="paywall-badge" title="Low full-text extraction (<25%) — likely paywalled or feed-only; bias samples may be unrepresentative">⚠</span>'
      : "";
    const isOpen = expandedMobileOutlets.has(o.outlet);
    const ftCls = o.paywall_warning ? "ent-neg" : "muted";
    return `<tr class="outlet-row${o.outlet === selectedOutlet ? " selected" : ""}${isOpen ? " mob-open" : ""}" data-outlet="${esc(o.outlet)}" tabindex="0">
      <td class="col-prio"><b>${esc(o.outlet)}</b>${warn}${o.feeds.length > 1 ? ` <span class="muted">(${o.feeds.length})</span>` : ""}</td>
      <td class="num col-sec nowrap">${o.articles} <span class="${ftCls}">(${o.fulltext_pct}%)</span></td>
      <td class="num col-prio" title="${esc(qTitle)}">${o.avg_quality != null ? o.avg_quality.toFixed(1) : "–"}</td>
      <td class="num col-sec" title="${o.median_lag_min != null ? `Median lag ${fmtLag(o.median_lag_min)}` : ""}">${o.first_pct != null ? `${o.first_pct}%` : "–"}</td>
      <td class="num col-sec">${n}</td>
      <td class="num col-sec">${cbCell}</td>
      <td class="col-prio">${toneBarCompactHtml(o)}</td>
      <td class="nowrap col-prio">${compass}</td>
    </tr>
    <tr class="outlet-mobile-detail${isOpen ? " open" : ""}" data-outlet-detail="${esc(o.outlet)}">
      <td colspan="4">
        <div class="mob-detail-grid">
          <span><b>Articles:</b> ${o.articles} (${o.fulltext_pct}% FT)</span>
          <span><b>First %:</b> ${o.first_pct != null ? `${o.first_pct}%` : "–"}</span>
          <span><b>Samples:</b> ${n}</span>
          <span><b>Clickbait ≥4:</b> ${o.clickbait_pct != null ? `${o.clickbait_pct}%` : "–"}</span>
        </div>
      </td>
    </tr>`;
  }).join("");
  outletsBodyEl.querySelectorAll("tr[data-outlet]").forEach((tr) => {
    const activate = () => {
      const name = tr.dataset.outlet;
      if (window.matchMedia("(max-width: 768px)").matches) {
        if (expandedMobileOutlets.has(name)) expandedMobileOutlets.delete(name);
        else expandedMobileOutlets.add(name);
      }
      selectOutlet(name);
    };
    tr.addEventListener("click", activate);
    tr.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); activate(); }
    });
  });
}

function toneBarHtml(tones, total) {
  if (!total) return `<span class="muted">${esc(T("ana.noSamplesYet", "no samples yet"))}</span>`;
  const order = ["factual", "opinionated", "emotional", "alarmist"];
  let x = 0;
  const segs = order.filter((k) => tones[k] > 0).map((k) => {
    const pct = (100 * tones[k]) / total;
    const lbl = toneLabel(k);
    const rect = `<rect x="${x.toFixed(2)}" y="0" width="${pct.toFixed(2)}" height="8" class="tone-seg tone-${k}"><title>${esc(lbl)}: ${tones[k]}/${total} (${Math.round(pct)}%)</title></rect>`;
    x += pct;
    return rect;
  }).join("");
  const labels = order.filter((k) => tones[k] > 0)
    .map((k) => `${toneLabel(k)} ${Math.round((100 * tones[k]) / total)}%`).join(" · ");
  return `<svg class="tone-bar" viewBox="0 0 100 8" preserveAspectRatio="none" aria-hidden="true">${segs}</svg><span class="muted">${esc(labels)}</span>`;
}

async function selectOutlet(outlet, { fromChart = false } = {}) {
  const reqId = ++outletReqSeq;
  selectedOutlet = outlet;
  const u = new URL(location.href);
  u.searchParams.set("outlet", outlet);
  u.hash = "#outlets";
  history.replaceState(null, "", u);
  renderAnalysisChart(filteredOutlets());
  renderOutletsTable();

  detailEl.classList.remove("outlet-detail-flash");
  void detailEl.offsetWidth;
  detailEl.classList.add("outlet-detail-flash");
  if (fromChart) {
    const rect = detailEl.getBoundingClientRect();
    if (rect.top > window.innerHeight * 0.72 || rect.bottom < 0) {
      detailEl.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  }

  detailEl.innerHTML = `<div class="muted">${esc(T("ana.loadingOutlet", "Loading outlet details…"))}</div>`;
  const lang = typeof I18n !== "undefined" ? I18n.getMode() : "";
  const langQs = lang && lang !== "mix" ? `&lang=${encodeURIComponent(lang)}` : "";
  const data = await api("GET", `/api/outlets/${encodeURIComponent(outlet)}?days=${outletDaysEl.value}${langQs}`);
  if (reqId !== outletReqSeq) return;
  if (!data) {
    detailEl.innerHTML = `<div class="muted">${esc(T("ana.outletUnavailable", "Outlet details unavailable."))}</div>`;
    return;
  }
  const s = data.summary;
  const favHtml = (s.favored || []).length
    ? s.favored.map((e) => `<span class="weight-chip" title="${esc(e.name)} — +${e.count} / -${e.against || 0} (${Math.round((e.share || 1) * 100)}%)"><span class="w-tag ent-pos">${esc(e.name)}</span><span class="muted">+${e.count}${e.against ? `/-${e.against}` : ""}</span></span>`).join("")
    : `<span class="muted">${esc(T("ana.noneNetLean", "None (no clear net lean)"))}</span>`;
  const critHtml = (s.criticized || []).length
    ? s.criticized.map((e) => `<span class="weight-chip" title="${esc(e.name)} — -${e.count} / +${e.against || 0} (${Math.round((e.share || 1) * 100)}%)"><span class="w-tag ent-neg">${esc(e.name)}</span><span class="muted">-${e.count}${e.against ? `/+${e.against}` : ""}</span></span>`).join("")
    : `<span class="muted">${esc(T("ana.noneNetLean", "None (no clear net lean)"))}</span>`;
  const tagsHtml = (s.top_tags || []).length
    ? s.top_tags.map((t) => `<a class="tag" href="/?tag=${encodeURIComponent(t)}">#${esc(t)}</a>`).join(" ")
    : '<span class="muted">–</span>';
  const fd = s.framing_delta;
  const framingHtml = fd
    ? `<div class="outlet-sub"><b>${esc(T("ana.framingDelta", "Same-story framing delta"))}</b> <span class="muted">${esc(T("ana.vsPeers", "(vs peers on {n} shared stories):").replace("{n}", fd.n))}</span> `
      + `${fd.econ != null ? `econ <b>${fmtAxis(fd.econ)}</b> · ` : ""}`
      + `${fd.soc != null ? `soc <b>${fmtAxis(fd.soc)}</b> · ` : ""}`
      + `${fd.clickbait != null ? `clickbait <b>${fd.clickbait > 0 ? "+" : ""}${fd.clickbait}</b>` : ""}</div>`
    : "";
  const spreadStr = (s.econ_std != null || s.soc_std != null)
    ? `${s.econ_std != null ? s.econ_std.toFixed(2) : "–"} / ${s.soc_std != null ? s.soc_std.toFixed(2) : "–"}`
    : "–";
  const warnBanner = s.paywall_warning
    ? `<div class="outlet-warn">⚠ ${s.fulltext_pct}% ${esc(T("ana.kpi.fulltext", "Full-text"))} — Paywall / Feed-only.${Auth.state.user?.is_admin ? ' <a href="/feeds">Feeds →</a>' : ""}</div>`
    : "";
  const similarHtml = (data.similar_outlets || []).length
    ? `<div class="outlet-sub"><b>${esc(T("ana.similarCoverage", "Most similar coverage:"))}</b> ${data.similar_outlets.map((x) =>
        `<button type="button" class="pill similar-chip" data-jump-outlet="${esc(x.outlet)}">${esc(x.outlet)} <span class="muted">${x.overlap_pct}% (${x.shared})</span></button>`
      ).join(" ")}</div>`
    : "";

  const renderBlindList = (list) => (list || []).length
    ? `<ul class="pod-stories">${list.map((b) =>
        `<li><a href="/s/${Number(b.id)}" target="_blank" rel="noopener">${esc(b.headline)}</a> <span class="muted">(${b.outlets} ${esc(T("story.outlets", "outlets"))})</span></li>`
      ).join("")}</ul>`
    : `<div class="muted">${esc(T("ana.noBlindSpots", "No major blind spots in this window."))}</div>`;

  const hasPeerBlinds = !!data.blind_spots_peer_group;
  const feedsHtml = (data.feeds || []).length
    ? `<details class="pod-transcript"><summary>${esc(T("ana.feedsHealth", "Feeds health ({n})").replace("{n}", data.feeds.length))}</summary>
        <ul class="feed-health-list">${data.feeds.map((f) => {
          const ft = f.fulltext_pct != null ? `${f.fulltext_pct}% ${T("ana.kpi.fulltext", "Full-text")}` : "0";
          const bad = f.last_error || (f.articles >= 5 && f.fulltext_pct < 25);
          return `<li class="${bad ? "ent-neg" : ""}"><b>${esc(f.title)}</b> <span class="muted">(${f.articles} · ${esc(ft)}${f.last_error ? ` · ${esc(f.last_error.slice(0, 60))}` : ""})</span></li>`;
        }).join("")}</ul></details>`
    : "";

  const samples = data.samples || [];
  const renderSamplesList = (filter) => {
    const filtered = samples.filter((a) => {
      if (filter === "all") return true;
      if (filter === "clickbait") return (a.clickbait || 0) >= 4;
      return a.tone === filter;
    });
    if (!filtered.length) return `<div class="muted">${esc(T("ana.noMatchingSamples", "No matching samples in this window."))}</div>`;
    return filtered.map((a) => `
      <div class="outlet-sample">
        <div>
          <a href="${esc(safeUrl(a.url))}" target="_blank" rel="noopener">${esc(a.title)}</a>
          ${a.story_id ? ` <a class="muted" href="/s/${Number(a.story_id)}" target="_blank" rel="noopener">[story]</a>` : ""}
        </div>
        <div class="muted">
          <span class="tone-dot tone-${esc(a.tone)}"></span>${esc(toneLabel(a.tone))} · clickbait ${a.clickbait}/10
          ${a.political ? `· econ ${fmtAxis(a.economic_axis)} · soc ${fmtAxis(a.social_axis)}` : "· non-political"}
          ${a.favored.length ? `· <span class="ent-pos">+${esc(a.favored.join(", "))}</span>` : ""}
          ${a.criticized.length ? `· <span class="ent-neg">-${esc(a.criticized.join(", "))}</span>` : ""}
        </div>
      </div>`).join("");
  };
  const sampleFilterPills = [
    ["all", `${T("common.all", "All")} (${samples.length})`],
    ...["factual", "opinionated", "emotional", "alarmist"]
      .map((k) => [k, `${toneLabel(k)} (${samples.filter((a) => a.tone === k).length})`])
      .filter(([k]) => samples.some((a) => a.tone === k)),
    ...(samples.some((a) => (a.clickbait || 0) >= 4)
      ? [["clickbait", `Clickbait ≥4 (${samples.filter((a) => (a.clickbait || 0) >= 4).length})`]]
      : []),
  ];
  const samplesHtml = samples.length
    ? `<details class="pod-transcript"><summary>${esc(T("ana.analyzedArticles", "Analyzed articles ({n})").replace("{n}", samples.length))}</summary>
        <div class="sample-filter-pills">${sampleFilterPills.map(([k, lbl], i) =>
          `<button type="button" class="pill${i === 0 ? " active" : ""}" data-sample-filter="${esc(k)}">${esc(lbl)}</button>`
        ).join("")}</div>
        <div class="outlet-samples" id="outlet-samples-list">${renderSamplesList("all")}</div></details>`
    : "";

  detailEl.innerHTML = `
    <div class="outlet-detail-head">
      <h3>${esc(s.outlet)} <span class="exp-badge">${esc(groupLabel(s.category_group || "news"))}</span></h3>
      <span class="muted">${s.articles} ${esc(T("th.articles", "Articles"))} · ${s.stories} ${esc(T("th.stories", "Stories"))} · ${s.analyzed} Samples</span>
    </div>
    ${warnBanner}
    <div class="outlet-kpis">
      <div><span class="muted">${esc(T("ana.kpi.quality", "Quality"))}</span><b>${s.avg_quality != null ? `${s.avg_quality.toFixed(1)}/10` : "–"}</b></div>
      <div><span class="muted">${esc(T("ana.kpi.fulltext", "Full-text"))}</span><b>${s.fulltext_pct}%</b></div>
      <div><span class="muted">${esc(T("ana.kpi.firstLag", "First / Lag"))}</span><b>${s.first_pct != null ? `${s.first_pct}%` : "–"} <span class="muted">${fmtLag(s.median_lag_min)}</span></b></div>
      <div><span class="muted">${esc(T("ana.kpi.exclusive", "Exclusive"))}</span><b>${s.exclusive_pct != null ? `${s.exclusive_pct}%` : "–"}</b></div>
      <div><span class="muted">${esc(T("ana.kpi.duplicates", "Duplicates"))}</span><b>${s.duplicate_pct != null ? `${s.duplicate_pct}%` : "–"}</b></div>
      <div><span class="muted">${esc(T("ana.kpi.political", "Political"))}</span><b title="${s.political_n || 0}/${s.analyzed || 0}">${s.political_pct != null ? `${s.political_pct}%` : "–"}</b></div>
      <div><span class="muted">Clickbait ≥4</span><b title="Ø ${s.avg_clickbait ?? "–"}/10">${s.clickbait_pct != null ? `${s.clickbait_pct}%` : "–"}</b></div>
      <div><span class="muted">${esc(T("ana.kpi.spread", "Spread (σ)"))}</span><b>${spreadStr}</b></div>
    </div>
    <div class="outlet-sub"><b>${esc(T("ana.toneStyle", "Tone (writing style):"))}</b> ${toneBarHtml(s.tones || {}, s.analyzed || 0)}</div>
    ${framingHtml}
    <div class="outlet-sub"><b>${esc(T("ana.topTopics", "Top topics:"))}</b> ${tagsHtml}</div>
    ${similarHtml}
    <div class="entity-grid">
      <div><div class="podcast-label">${esc(T("ana.netFavored", "Net favored"))}</div><div class="weight-chips">${favHtml}</div></div>
      <div><div class="podcast-label">${esc(T("ana.netCriticized", "Net criticized"))}</div><div class="weight-chips">${critHtml}</div></div>
    </div>
    <details class="pod-transcript">
      <summary>${esc(T("ana.blindSpots", "Blind spots — major stories not covered"))} (${(data.blind_spots || []).length}${hasPeerBlinds ? ` · ${esc(groupLabel(data.blind_spots_peer_group))}` : ""})</summary>
      ${hasPeerBlinds ? `<div class="blind-toggle"><button type="button" class="pill active" data-blind-mode="peers">${esc(groupLabel(data.blind_spots_peer_group))} (${(data.blind_spots || []).length})</button><button type="button" class="pill" data-blind-mode="all">${esc(T("ana.allOutlets", "All outlets"))} (${(data.blind_spots_all || []).length})</button></div>` : ""}
      <div id="blind-spots-body">${renderBlindList(data.blind_spots)}</div>
    </details>
    ${feedsHtml}
    ${samplesHtml}`;

  detailEl.querySelectorAll("[data-jump-outlet]").forEach((btn) => {
    btn.addEventListener("click", () => selectOutlet(btn.dataset.jumpOutlet));
  });
  detailEl.querySelectorAll("[data-blind-mode]").forEach((btn) => {
    btn.addEventListener("click", () => {
      detailEl.querySelectorAll("[data-blind-mode]").forEach((b) => b.classList.toggle("active", b === btn));
      const box = detailEl.querySelector("#blind-spots-body");
      if (box) box.innerHTML = renderBlindList(btn.dataset.blindMode === "all" ? data.blind_spots_all : data.blind_spots);
    });
  });
  detailEl.querySelectorAll("[data-sample-filter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      detailEl.querySelectorAll("[data-sample-filter]").forEach((b) => b.classList.toggle("active", b === btn));
      const box = detailEl.querySelector("#outlet-samples-list");
      if (box) box.innerHTML = renderSamplesList(btn.dataset.sampleFilter);
    });
  });
}

function showLoadError(el, label, retryFn) {
  if (!el) return;
  el.innerHTML = `<div class="muted">Failed to load ${esc(label)}. <button type="button" class="link" data-retry>Retry</button></div>`;
  const btn = el.querySelector("[data-retry]");
  if (btn && retryFn) btn.addEventListener("click", retryFn);
}

async function loadOutlets() {
  const data = await api("GET", `/api/outlets?days=${outletDaysEl.value}`);
  if (!data) {
    showLoadError(compassBox, "outlets", loadOutlets);
    return;
  }
  loaded.outlets = true;
  allOutlets = data.outlets || [];
  fleetMedian = data.fleet_median || { econ: null, soc: null };
  const b = data.budget || {};
  const pct = ((b.share || 0) * 100).toFixed(1);
  const capPart = b.max_share > 0 ? ` / ${(b.max_share * 100).toFixed(0)}% cap` : "";
  budgetEl.textContent = `LLM share (7d): ${pct}%${capPart} · ${b.total_analyzed || 0} samples`;
  if (activeTab === "outlets") statusEl.textContent = `${allOutlets.length} outlets · ${data.days}d`;
  const cur = filteredOutlets();
  renderOutletHighlights(cur);
  renderAnalysisChart(cur);
  renderOutletsTable();
  if (selectedOutlet && allOutlets.some((o) => o.outlet === selectedOutlet)) {
    selectOutlet(selectedOutlet);
  }
}

outletGroupsEl?.querySelectorAll("[data-group]").forEach((btn) => {
  btn.addEventListener("click", () => {
    activeGroup = btn.dataset.group;
    outletGroupsEl.querySelectorAll("[data-group]").forEach((b) => b.classList.toggle("active", b === btn));
    const cur = filteredOutlets();
    renderOutletHighlights(cur);
    renderAnalysisChart(cur);
    renderOutletsTable();
  });
});
chartModesEl?.querySelectorAll("[data-mode]").forEach((btn) => {
  btn.addEventListener("click", () => {
    chartMode = btn.dataset.mode;
    chartModesEl.querySelectorAll("[data-mode]").forEach((b) => b.classList.toggle("active", b === btn));
    renderAnalysisChart(filteredOutlets());
  });
});
[compassZoomEl, compassRelEl, compassLownEl].forEach((cb) => {
  cb?.addEventListener("change", () => renderAnalysisChart(filteredOutlets()));
});
space3dZEl?.addEventListener("change", () => renderAnalysisChart(filteredOutlets()));
outletDaysEl.addEventListener("change", loadOutlets);
outletSearchEl.addEventListener("input", renderOutletsTable);
outletMinSamplesEl?.addEventListener("change", renderOutletsTable);
sampleBtn.addEventListener("click", async () => {
  sampleBtn.disabled = true;
  sampleBtn.textContent = T("ana.sampling", "Sampling…");
  const res = await api("POST", "/api/outlets/sample?count=5");
  sampleBtn.disabled = false;
  sampleBtn.textContent = T("ana.sample5", "Sample 5 articles");
  if (res) {
    Auth.toast(`Analyzed ${res.analyzed}.`);
    loadOutlets();
  }
});

// ==================== 2. AI Usage ====================
const usageDaysEl = document.getElementById("usage-days");

function fmtTok(n) {
  n = Number(n) || 0;
  if (n < 1e3) return String(n);
  if (n < 1e6) return (n / 1e3).toFixed(n < 1e4 ? 1 : 0) + "k";
  if (n < 1e9) return (n / 1e6).toFixed(1) + "M";
  return (n / 1e9).toFixed(1) + "B";
}

function renderUsage(data) {
  const llm = data.llm || {};
  const emb = data.embedding || {};
  const days = data.days || 30;
  const llmIn = llm.in_tokens || 0;
  const llmOut = llm.out_tokens || 0;
  const embTok = (emb.in_tokens || 0) + (emb.out_tokens || 0);

  document.getElementById("llm-label").textContent = T("ana.llmTokens", "LLM tokens ({d}d)").replace("{d}", days);
  document.getElementById("embed-label").textContent = T("ana.embedTokens", "Embedding tokens ({d}d)").replace("{d}", days);
  document.getElementById("llm-total").textContent = fmtTok(llmIn + llmOut);
  document.getElementById("llm-sub").textContent =
    `${fmtTok(llmIn)} in · ${fmtTok(llmOut)} out · ${Number(llm.calls || 0).toLocaleString()} ${T("th.calls", "Calls").toLowerCase()}`;
  document.getElementById("embed-total").textContent = fmtTok(embTok);
  document.getElementById("embed-sub").textContent = `${Number(emb.calls || 0).toLocaleString()} ${T("th.calls", "Calls").toLowerCase()}`;
  if (activeTab === "usage") statusEl.textContent = `${days}d · ${new Date().toISOString().slice(0, 10)}`;

  // Chart
  const chartEl = document.getElementById("stat-chart");
  const series = data.series || [];
  if (!series.length || series.every((d) => !d.tokens)) {
    chartEl.innerHTML = `<div class="empty">${esc(T("ana.noUsage", "No usage recorded yet."))}</div>`;
  } else {
    const max = Math.max(...series.map((d) => d.tokens), 1);
    const step = series.length <= 10 ? 1 : series.length <= 35 ? 5 : 14;
    const bars = document.createElement("div");
    bars.className = "bars";
    series.forEach((d, i) => {
      const col = document.createElement("div");
      col.className = "bar-col";
      col.title = `${d.day} · ${fmtTok(d.tokens)} tokens (${fmtTok(d.in_tokens)} in / ${fmtTok(d.out_tokens)} out)`;
      const bar = document.createElement("div");
      bar.className = "bar";
      if (d.tokens > 0) {
        bar.style.height = `${Math.max(2, (d.tokens / max) * 100)}%`;
        if (d.embed_tokens > 0) {
          const embSpan = document.createElement("span");
          embSpan.className = "bar-embed";
          embSpan.style.height = `${(d.embed_tokens / d.tokens) * 100}%`;
          bar.appendChild(embSpan);
        }
      } else {
        bar.classList.add("bar-zero");
      }
      const label = document.createElement("div");
      label.className = "bar-label";
      const showLabel = i === 0 || i === series.length - 1 || (i % step === 0 && series.length - 1 - i >= Math.ceil(step / 2));
      label.textContent = showLabel ? (d.day ? d.day.slice(5) : "") : "\u00a0";
      col.append(bar, label);
      bars.appendChild(col);
    });
    chartEl.replaceChildren(bars);
  }

  // Roles & Models tables (signed-in only)
  const roleBlock = document.getElementById("role-block");
  const modelBlock = document.getElementById("model-block");
  if (!Auth.state.authenticated || !data.roles) {
    if (roleBlock) roleBlock.hidden = true;
    if (modelBlock) modelBlock.hidden = true;
    return;
  }
  if (roleBlock) roleBlock.hidden = false;
  if (modelBlock) modelBlock.hidden = false;

  // Roles table
  const roleBody = document.getElementById("role-body");
  const roleRows = Object.entries(data.roles || {})
    .sort((a, b) => (b[1].in_tokens + b[1].out_tokens) - (a[1].in_tokens + a[1].out_tokens));
  if (!roleRows.length) {
    roleBody.innerHTML = `<tr><td colspan="6" class="muted">${esc(T("ana.noUsage", "No usage recorded yet."))}</td></tr>`;
  } else {
    const llmGrand = roleRows.filter(([r]) => r !== "embedding")
      .reduce((acc, [, v]) => acc + v.in_tokens + v.out_tokens, 0);
    roleBody.innerHTML = roleRows.map(([role, v]) => {
      const tot = v.in_tokens + v.out_tokens;
      const share = role === "embedding" ? "–" : (llmGrand > 0 ? `${((tot / llmGrand) * 100).toFixed(1)}%` : "0%");
      return `<tr>
        <td data-label="${esc(T("th.role", "Role"))}">${esc(roleLabel(role))}</td>
        <td data-label="${esc(T("th.calls", "Calls"))}" class="num">${Number(v.calls).toLocaleString()}</td>
        <td data-label="${esc(T("th.input", "Input"))}" class="num">${fmtTok(v.in_tokens)}</td>
        <td data-label="${esc(T("th.output", "Output"))}" class="num">${fmtTok(v.out_tokens)}</td>
        <td data-label="${esc(T("th.tokens", "Tokens"))}" class="num"><b>${fmtTok(tot)}</b></td>
        <td data-label="${esc(T("th.share", "Share"))}" class="num muted">${share}</td>
      </tr>`;
    }).join("");
  }

  // Models table
  const modelBody = document.getElementById("model-body");
  const models = data.models || [];
  if (!models.length) {
    modelBody.innerHTML = `<tr><td colspan="4" class="muted">${esc(T("ana.noUsage", "No usage recorded yet."))}</td></tr>`;
  } else {
    modelBody.innerHTML = models.map((m) => {
      const rNames = (m.roles || []).map((r) => roleLabel(r)).join(", ");
      const tot = (m.in_tokens || 0) + (m.out_tokens || 0);
      return `<tr>
        <td data-label="${esc(T("th.model", "Model"))}"><b>${esc(m.model)}</b></td>
        <td data-label="${esc(T("th.roles", "Roles"))}" class="muted">${esc(rNames)}</td>
        <td data-label="${esc(T("th.calls", "Calls"))}" class="num">${Number(m.calls || 0).toLocaleString()}</td>
        <td data-label="${esc(T("th.tokens", "Tokens"))}" class="num"><b>${fmtTok(tot)}</b></td>
      </tr>`;
    }).join("");
  }
}

async function loadUsage() {
  const data = await api("GET", `/api/stats?days=${usageDaysEl.value}`);
  if (!data) {
    showLoadError(document.getElementById("stat-cards"), "AI usage", loadUsage);
    return;
  }
  loaded.usage = true;
  renderUsage(data);
}

usageDaysEl.addEventListener("change", loadUsage);

// ==================== 3. Pipeline & Articles ====================
const driftBlockEl = document.getElementById("drift-block");
const driftBadgeEl = document.getElementById("drift-badge");
const driftDaysEl = document.getElementById("drift-days");
const driftSummaryEl = document.getElementById("drift-summary");
const driftAlertsEl = document.getElementById("drift-alerts");
const artListEl = document.getElementById("article-list");
const artMoreBtn = document.getElementById("art-load-more");
const artSortBtn = document.getElementById("art-sort-toggle");
const artSearchEl = document.getElementById("art-search");
const artStatusEl = document.getElementById("art-status-filter");

const ART_PAGE_SIZE = 100;
const ART_COLS = [
  ["wait", "Wait", "Queue wait: first seen → pipeline start"],
  ["embed", "Embed", "Embedding call"],
  ["cluster", "Cluster", "Vector search + LLM event verification"],
  ["harness", "Harness", "Quality/breaking LLM call"],
  ["story", "Story", "Prompt 2: story headline/summary update"],
  ["wall", "Work", "Pipeline work for this article"],
  ["latency", "Latency", "First seen → in a story (wait + work)"],
  ["merge", "Merge", "Recall merge timing"],
];
let artOrder = "newest", artShown = 0, artTotal = 0, artRows = [], artWorker = {}, artLoading = false;

function median(values) {
  const v = values.filter((x) => x != null).sort((a, b) => a - b);
  if (!v.length) return null;
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
}

function renderArticles() {
  const table = document.createElement("table");
  table.className = "feeds mobile-cards";
  table.innerHTML = `<thead><tr>
      <th>${esc(T("ana.art.firstSeen", "First seen"))}</th><th>${esc(T("ana.art.title", "Title"))}</th><th>${esc(T("ana.art.source", "Source"))}</th><th>${esc(T("ana.art.class", "Class"))}</th><th>${esc(T("th.quality", "Quality"))}</th><th>${esc(T("th.status", "Status"))}</th>
      ${ART_COLS.map(([key, label, title]) => `<th class="num" title="${esc(title)}">${esc(T(`ana.art.${key}`, label))}</th>`).join("")}
    </tr></thead>`;
  const body = document.createElement("tbody");
  if (!artRows.length) {
    const emptyTr = document.createElement("tr");
    emptyTr.innerHTML = `<td colspan="${6 + ART_COLS.length}" class="muted">${esc(T("ana.noArticlesMatch", "No articles match the current filter."))}</td>`;
    body.appendChild(emptyTr);
  }
  for (const a of artRows) {
    const t = a.timings || {};
    const tr = document.createElement("tr");
    const statusCls = { dead: "dead", pending: "muted", skipped: "muted", duplicate: "muted" }[a.status] || "";
    const src = [a.feed, a.author, a.published_date ? fmtShort(a.published_date) : null].filter(Boolean).join(" · ") || "–";
    tr.innerHTML = `
      <td data-label="${esc(T("ana.art.firstSeen", "First seen"))}" class="muted nowrap" title="${esc(fmtUtc(a.created_at))} · ${esc(fmtUtc(a.processed_at))}">${esc(fmtShort(a.created_at))}</td>
      <td data-label="${esc(T("ana.art.title", "Title"))}"><a href="${esc(safeUrl(a.url))}" target="_blank" rel="noopener noreferrer">${esc(a.title)}</a></td>
      <td data-label="${esc(T("ana.art.source", "Source"))}" class="muted">${esc(src)}</td>
      <td data-label="${esc(T("ana.art.class", "Class"))}">${esc(a.class || "–")}</td>
      <td data-label="${esc(T("th.quality", "Quality"))}">${a.quality ?? "–"}</td>
      <td data-label="${esc(T("th.status", "Status"))}" class="${statusCls}">${esc(a.status)}</td>
      ${ART_COLS.map(([key, label]) => `<td data-label="${esc(T(`ana.art.${key}`, label))}" class="num${key === "latency" ? "" : " muted"}">${fmtDuration(t[key])}</td>`).join("")}`;
    body.appendChild(tr);
  }
  table.appendChild(body);
  artListEl.replaceChildren(table);
  artMoreBtn.hidden = artShown >= artTotal;

  if (activeTab === "articles") {
    const work = median(artRows.map((a) => a.timings?.wall));
    const lat = median(artRows.map((a) => a.timings?.latency));
    let txt = `showing ${Math.min(artShown, artRows.length)}/${artTotal} articles`;
    if (lat != null) txt += ` · median work ${fmtDuration(work)}, latency ${fmtDuration(lat)}`;
    if (artWorker.pipeline_running) txt += " · pipeline running";
    statusEl.textContent = txt;
  }
}

async function loadDrift() {
  if (!driftBlockEl) return;
  const days = driftDaysEl ? driftDaysEl.value : "7";
  const data = await api("GET", `/api/health/drift?days=${days}`);
  if (!data) return;
  driftBlockEl.hidden = false;
  const st = (data.status || "ok").toUpperCase();
  if (driftBadgeEl) driftBadgeEl.textContent = st;
  const c = data.clustering || {};
  const tot = c.totals || {};
  if (driftSummaryEl) {
    driftSummaryEl.textContent =
      `Stories: ${tot.stories_created || 0} created · ${tot.articles_joined || 0} joined · ` +
      `Merges: ${tot.merges || 0} (${Math.round((c.merge_rate || 0) * 100)}%) · ` +
      `Splits: ${tot.splits || 0} (${Math.round((c.split_rate || 0) * 100)}%) · ` +
      `Resynth checkpoints: ${tot.resynths || 0} · ` +
      `Degraded feeds: ${data.degraded_feeds || 0}`;
  }
  if (driftAlertsEl) {
    const alerts = data.alerts || [];
    if (!alerts.length) {
      driftAlertsEl.innerHTML = `<div class="muted">${esc(T("ana.noDriftAlerts", "No feed degradation or clustering drift alerts in this window."))}</div>`;
    } else {
      driftAlertsEl.innerHTML = alerts.slice(0, 12).map((a) => {
        const sev = (a.severity || "").toLowerCase();
        const badgeCls = sev === "alert" ? "drift-sev-alert" : "drift-sev-warn";
        return `<div class="drift-alert-row"><span class="drift-sev ${badgeCls}">${esc(sev.toUpperCase())}</span> <span>${esc(a.message || "")}</span></div>`;
      }).join("");
    }
  }
}

if (driftDaysEl) driftDaysEl.addEventListener("change", loadDrift);

async function loadArticles() {
  artShown = 0;
  artRows = [];
  await Promise.all([loadDrift(), loadMoreArticles()]);
}

async function loadMoreArticles() {
  if (artLoading) return;
  artLoading = true;
  artMoreBtn.disabled = true;
  try {
    const offset = artRows.length;
    const params = new URLSearchParams({ limit: String(ART_PAGE_SIZE), offset: String(offset), order: artOrder });
    if (artSearchEl.value.trim()) params.set("q", artSearchEl.value.trim());
    if (artStatusEl.value) params.set("status", artStatusEl.value);
    const data = await api("GET", `/api/articles?${params}`);
    if (!data) return;
    loaded.articles = true;
    const page = data.articles || [];
    artRows = offset === 0 ? page : artRows.concat(page);
    artTotal = data.count || 0;
    artWorker = data.worker || {};
    artShown = artRows.length;
    renderArticles();
  } finally {
    artLoading = false;
    artMoreBtn.disabled = false;
  }
}

artSortBtn.addEventListener("click", () => {
  artOrder = artOrder === "newest" ? "oldest" : "newest";
  artSortBtn.textContent = artOrder === "newest" ? T("ana.newestFirst", "newest first") : T("ana.oldestFirst", "oldest first");
  loadArticles();
});
artMoreBtn.addEventListener("click", loadMoreArticles);
artStatusEl.addEventListener("change", loadArticles);
let artSearchTimer;
artSearchEl.addEventListener("input", () => {
  clearTimeout(artSearchTimer);
  artSearchTimer = setTimeout(loadArticles, 300);
});

// ==================== 0. Stories & Coverage Overview ====================
const ovDaysEl = document.getElementById("ov-days");
let ovData = null;
const ovSort = {
  stories: { col: "outlets", dir: -1 },
  tags: { col: "stories", dir: -1 },
  overlap: { col: "overlap_pct", dir: -1 },
};

function bindTableSort(tableId, stateObj, renderFn) {
  const tbl = document.getElementById(tableId);
  if (!tbl) return;
  const sync = () => {
    tbl.querySelectorAll("th.sortable").forEach((th) => {
      const k = th.dataset.sort;
      const base = th.dataset.label || th.textContent.replace(/\s*[↑↓]$/, "");
      th.dataset.label = base;
      const on = k === stateObj.col;
      th.classList.toggle("sorted", on);
      th.textContent = on ? `${base} ${stateObj.dir > 0 ? "↑" : "↓"}` : base;
    });
  };
  tbl.querySelectorAll("th.sortable").forEach((th) => {
    const act = () => {
      const k = th.dataset.sort;
      if (stateObj.col === k) stateObj.dir = -stateObj.dir;
      else { stateObj.col = k; stateObj.dir = (k === "headline" || k === "tag" || k === "a" || k === "b" || k === "page" || k === "event_type") ? 1 : -1; }
      sync();
      renderFn();
    };
    th.addEventListener("click", act);
    th.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); act(); } });
  });
}

function sortArr(arr, col, dir) {
  return [...arr].sort((a, b) => {
    const va = a[col], vb = b[col];
    if (va == null && vb == null) return 0;
    if (va == null) return 1;
    if (vb == null) return -1;
    if (typeof va === "string" && typeof vb === "string") return va.localeCompare(vb) * dir;
    return (Number(va) - Number(vb)) * dir;
  });
}

function fmtCompactNum(n) {
  if (n >= 10000) return `${(n / 1000).toFixed(0)}k`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(Math.round(n));
}

function renderDualBarChart(containerEl, series, keyA, keyB, labelA, labelB) {
  if (!containerEl) return;
  if (!series || !series.length) {
    containerEl.innerHTML = `<div class="muted">${esc(T("ana.noDataWindow", "No data in this window."))}</div>`;
    return;
  }
  const W = 540, H = 210;
  const PL = 38, PR = 10, PT = 14, PB = 26;
  const plotW = W - PL - PR;
  const plotH = H - PT - PB;
  const maxVal = Math.max(1, ...series.map((d) => Math.max(d[keyA] || 0, d[keyB] || 0)));
  const n = series.length;
  const step = plotW / n;
  const groupW = Math.max(3, step * 0.78);
  const gap = Math.min(2, groupW * 0.14);
  const barW = Math.max(1.2, (groupW - gap) / 2);

  const ticks = [0, maxVal / 2, maxVal];
  const grid = ticks.map((v) => {
    const y = PT + plotH - (v / maxVal) * plotH;
    return `<line x1="${PL}" y1="${y.toFixed(1)}" x2="${W - PR}" y2="${y.toFixed(1)}" class="chart-grid" />
      <text x="${PL - 6}" y="${(y + 3).toFixed(1)}" text-anchor="end" class="chart-axis-lbl">${esc(fmtCompactNum(v))}</text>`;
  }).join("");

  const bars = series.map((d, i) => {
    const va = d[keyA] || 0;
    const vb = d[keyB] || 0;
    const ha = va > 0 ? Math.max(2, (va / maxVal) * plotH) : 0;
    const hb = vb > 0 ? Math.max(2, (vb / maxVal) * plotH) : 0;
    const gx = PL + i * step + (step - groupW) / 2;
    const tip = `${d.day}: ${va.toLocaleString()} ${labelA}, ${vb.toLocaleString()} ${labelB}`;
    return `<g class="chart-bar-grp">
      <title>${esc(tip)}</title>
      <rect x="${(PL + i * step).toFixed(1)}" y="${PT}" width="${step.toFixed(1)}" height="${plotH}" class="chart-bar-hit" />
      ${ha > 0 ? `<rect x="${gx.toFixed(1)}" y="${(PT + plotH - ha).toFixed(1)}" width="${barW.toFixed(1)}" height="${ha.toFixed(1)}" rx="1.5" class="chart-bar bar-a" />` : ""}
      ${hb > 0 ? `<rect x="${(gx + barW + gap).toFixed(1)}" y="${(PT + plotH - hb).toFixed(1)}" width="${barW.toFixed(1)}" height="${hb.toFixed(1)}" rx="1.5" class="chart-bar bar-b" />` : ""}
    </g>`;
  }).join("");

  const xLabels = [
    [PL, "start", series[0].day],
    [PL + plotW / 2, "middle", series[Math.floor(n / 2)].day],
    [W - PR, "end", series[n - 1].day],
  ].map(([x, anchor, txt]) =>
    `<text x="${x.toFixed(1)}" y="${H - 6}" text-anchor="${anchor}" class="chart-axis-lbl">${esc(txt)}</text>`
  ).join("");

  containerEl.innerHTML = `<svg viewBox="0 0 ${W} ${H}" class="mini-bars-svg" role="img" aria-label="${esc(labelA)} and ${esc(labelB)} over time">
    ${grid}
    ${bars}
    <line x1="${PL}" y1="${PT + plotH}" x2="${W - PR}" y2="${PT + plotH}" class="chart-baseline" />
    ${xLabels}
  </svg>`;
}

function renderQualitySpeedScatter(pts) {
  const box = document.getElementById("ov-qs-chart");
  if (!box) return;
  if (!pts || !pts.length) {
    box.innerHTML = `<div class="muted">${esc(T("ana.notEnoughMulti", "Not enough multi-outlet stories in this window yet."))}</div>`;
    return;
  }
  const W = 540, H = 260;
  const PL = 40, PR = 16, PT = 22, PB = 34;
  const plotW = W - PL - PR;
  const plotH = H - PT - PB;
  const maxLag = Math.max(60, ...pts.map((p) => p.median_lag_min));
  const minQ = Math.max(1, Math.floor(Math.min(...pts.map((p) => p.avg_quality)) - 0.5));
  const maxQ = Math.min(10, Math.ceil(Math.max(...pts.map((p) => p.avg_quality)) + 0.5));
  const spanQ = Math.max(1, maxQ - minQ);

  // Use log1p scale on lag so fast outlets (0–60m) aren't crushed against the left wall by slow outliers.
  const logMax = Math.log1p(maxLag);
  const xOf = (lag) => PL + (Math.log1p(Math.max(0, Math.min(lag, maxLag))) / logMax) * plotW;
  const yOf = (q) => PT + plotH - ((q - minQ) / spanQ) * plotH;

  // Y-axis quality gridlines
  const yStep = spanQ > 4 ? 2 : 1;
  const yTicks = [];
  for (let q = minQ; q <= maxQ; q += yStep) yTicks.push(q);
  if (yTicks[yTicks.length - 1] !== maxQ) yTicks.push(maxQ);
  const yGrid = yTicks.map((q) => {
    const y = yOf(q);
    return `<line x1="${PL}" y1="${y.toFixed(1)}" x2="${W - PR}" y2="${y.toFixed(1)}" class="chart-grid" />
      <text x="${PL - 6}" y="${(y + 3).toFixed(1)}" text-anchor="end" class="chart-axis-lbl">${q}/10</text>`;
  }).join("");

  // X-axis lag gridlines (log-spaced friendly ticks)
  const candX = [0, 10, 30, 60, 180, 360, 720, 1440];
  const xTicks = candX.filter((m) => m <= maxLag * 0.92);
  if (!xTicks.length || xTicks[xTicks.length - 1] < maxLag * 0.7) xTicks.push(Math.round(maxLag));
  const fmtTick = (m) => (m === 0 ? "0m" : m < 60 ? `${m}m` : `${(m / 60).toFixed(m % 60 === 0 ? 0 : 1)}h`);
  let lastTickX = -999;
  const xGrid = xTicks.map((m) => {
    const x = xOf(m);
    if (x - lastTickX < 34) return "";
    lastTickX = x;
    return `<line x1="${x.toFixed(1)}" y1="${PT}" x2="${x.toFixed(1)}" y2="${PT + plotH}" class="chart-grid" />
      <text x="${x.toFixed(1)}" y="${PT + plotH + 13}" text-anchor="middle" class="chart-axis-lbl">${esc(fmtTick(m))}</text>`;
  }).join("");

  // Prioritize high-volume outlets for label placement and avoid overlaps with other labels & dots.
  const ordered = [...pts].sort((a, b) => (b.multi_stories || 0) - (a.multi_stories || 0));
  const coords = ordered.map((p) => ({
    p,
    x: xOf(p.median_lag_min),
    y: yOf(p.avg_quality),
    r: Math.min(7.5, 3.5 + Math.sqrt(p.multi_stories || 1) * 0.18),
  }));
  const dotBoxes = coords.map(({ x, y, r }) => ({ x1: x - r - 1, x2: x + r + 1, y1: y - r - 1, y2: y + r + 1 }));
  const placedLabels = [];
  const overlaps = (a, b) => !(a.x2 < b.x1 || a.x1 > b.x2 || a.y2 < b.y1 || a.y1 > b.y2);
  const collides = (b, selfIdx) =>
    placedLabels.some((p) => overlaps(b, p))
    || dotBoxes.some((d, idx) => idx !== selfIdx && overlaps(b, d));
  const inBounds = (b) => b.x1 >= PL + 2 && b.x2 <= W - PR - 2 && b.y1 >= PT + 2 && b.y2 <= PT + plotH - 2;

  const items = coords.map(({ p, x, y, r }, idx) => {
    const short = p.outlet.replace(/\.(de|com|org|net|info|ch|at|co\.uk|fr|eu)$/i, "").slice(0, 12);
    const estW = short.length * 5.2 + 4;
    const lh = 10;
    const candidates = [
      { lx: x + r + 4, ly: y + 3, anchor: "start", box: { x1: x + r + 3, x2: x + r + 3 + estW, y1: y - 5, y2: y + 5 } },
      { lx: x - r - 4, ly: y + 3, anchor: "end", box: { x1: x - r - 3 - estW, x2: x - r - 3, y1: y - 5, y2: y + 5 } },
      { lx: x, ly: y - r - 4, anchor: "middle", box: { x1: x - estW / 2, x2: x + estW / 2, y1: y - r - lh - 2, y2: y - r - 2 } },
      { lx: x, ly: y + r + 10, anchor: "middle", box: { x1: x - estW / 2, x2: x + estW / 2, y1: y + r + 1, y2: y + r + lh + 1 } },
    ];
    let labelPos = null;
    for (const c of candidates) {
      if (inBounds(c.box) && !collides(c.box, idx)) {
        placedLabels.push(c.box);
        labelPos = c;
        break;
      }
    }
    return { p, x, y, r, short, labelPos };
  });

  // Render smallest dots first so prominent outlets sit on top.
  const dots = items.reverse().map(({ p, x, y, r, short, labelPos }) => {
    const lbl = labelPos
      ? `<text x="${labelPos.lx.toFixed(1)}" y="${labelPos.ly.toFixed(1)}" text-anchor="${labelPos.anchor}" class="qs-lbl">${esc(short)}</text>`
      : "";
    return `<g class="qs-pt" data-jump-outlet="${esc(p.outlet)}" tabindex="0" role="button">
      <title>${esc(p.outlet)} · Q ${p.avg_quality}/10 · median lag ${fmtLag(p.median_lag_min)} · first ${p.first_pct}% (${p.multi_stories} shared stories)</title>
      <circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${r.toFixed(1)}" class="qs-dot" />
      ${lbl}
    </g>`;
  }).join("");

  box.innerHTML = `<svg viewBox="0 0 ${W} ${H}" class="qs-svg" role="img" aria-label="${esc(T("ana.qualSpeed", "Quality vs. Reporting Speed"))}">
    <rect x="${PL}" y="${PT}" width="${plotW}" height="${plotH}" rx="6" class="compass-bg" />
    ${yGrid}
    ${xGrid}
    <text x="${PL}" y="13" text-anchor="start" class="compass-lbl">${esc(T("ana.higherQuality", "Higher quality ↑"))}</text>
    <text x="${PL + plotW / 2}" y="${H - 5}" text-anchor="middle" class="compass-lbl">${esc(T("ana.medianLagAxis", "Median reporting lag, log scale (faster ← → slower)"))}</text>
    ${dots}
  </svg>`;

  box.querySelectorAll("[data-jump-outlet]").forEach((g) => {
    const jump = () => {
      const outl = g.dataset.jumpOutlet;
      selectedOutlet = outl;
      switchTab("outlets");
      if (loaded.outlets) selectOutlet(outl);
    };
    g.addEventListener("click", jump);
    g.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); jump(); }
    });
  });
}

function renderOverviewTables() {
  if (!ovData) return;
  const sBody = document.getElementById("ov-stories-body");
  if (sBody) {
    const rows = sortArr(ovData.top_stories || [], ovSort.stories.col, ovSort.stories.dir);
    sBody.innerHTML = rows.length ? rows.map((s) => `<tr>
      <td data-label="Story"><a href="/s/${Number(s.id)}">${esc(s.headline)}</a></td>
      <td data-label="Outlets" class="num"><b>${s.outlets}</b></td>
      <td data-label="Articles" class="num">${s.articles}</td>
      <td data-label="Quality" class="num">${s.quality != null ? s.quality.toFixed(1) : "–"}</td>
      <td data-label="Urgency" class="num">${s.urgency}/10</td>
      <td data-label="${esc(T("th.status", "Status"))}">${esc(T(`story.status.${s.status}`, s.status))}</td>
      <td data-label="${esc(T("th.updated", "Updated"))}" class="muted nowrap">${esc(timeAgo(s.news_at))}</td>
    </tr>`).join("") : `<tr><td colspan="7" class="muted">${esc(T("ana.noStoriesWindow", "No stories in this window."))}</td></tr>`;
  }
  const tBody = document.getElementById("ov-tags-body");
  if (tBody) {
    const rows = sortArr(ovData.top_tags || [], ovSort.tags.col, ovSort.tags.dir);
    tBody.innerHTML = rows.length ? rows.map((t) => `<tr>
      <td data-label="${esc(T("th.tag", "Tag"))}"><a class="tag" href="/?tag=${encodeURIComponent(t.tag)}">#${esc(t.tag)}</a></td>
      <td data-label="${esc(T("th.stories", "Stories"))}" class="num"><b>${t.stories}</b></td>
      <td data-label="${esc(T("th.share", "Share"))}" class="num">${t.share}%</td>
      <td data-label="${esc(T("th.avgQ", "Avg Q"))}" class="num">${t.avg_quality.toFixed(1)}</td>
      <td data-label="${esc(T("th.avgOutlets", "Avg Outlets"))}" class="num">${t.avg_outlets.toFixed(1)}</td>
    </tr>`).join("") : `<tr><td colspan="5" class="muted">${esc(T("ana.noTagsYet", "No tags yet."))}</td></tr>`;
  }
  const oBody = document.getElementById("ov-overlap-body");
  if (oBody) {
    const rows = sortArr(ovData.outlet_overlap || [], ovSort.overlap.col, ovSort.overlap.dir);
    oBody.innerHTML = rows.length ? rows.map((p) => `<tr>
      <td data-label="${esc(T("th.outletA", "Outlet A"))}"><button type="button" class="link" data-jump-outlet="${esc(p.a)}">${esc(p.a)}</button></td>
      <td data-label="${esc(T("th.outletB", "Outlet B"))}"><button type="button" class="link" data-jump-outlet="${esc(p.b)}">${esc(p.b)}</button></td>
      <td data-label="${esc(T("th.overlap", "Overlap %"))}" class="num"><b>${p.overlap_pct != null ? `${p.overlap_pct.toFixed(1)}%` : "–"}</b></td>
      <td data-label="${esc(T("th.shared", "Shared"))}" class="num">${p.shared}</td>
    </tr>`).join("") : `<tr><td colspan="4" class="muted">${esc(T("ana.noOverlapsYet", "No multi-outlet overlaps yet."))}</td></tr>`;
    oBody.querySelectorAll("[data-jump-outlet]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const outl = btn.dataset.jumpOutlet;
        selectedOutlet = outl;
        switchTab("outlets");
        if (loaded.outlets) selectOutlet(outl);
      });
    });
  }
}

async function loadOverview() {
  const days = ovDaysEl ? ovDaysEl.value : "30";
  const lang = typeof I18n !== "undefined" ? I18n.getMode() : "";
  const langQs = lang && lang !== "mix" ? `&lang=${encodeURIComponent(lang)}` : "";
  const data = await api("GET", `/api/analytics/overview?days=${days}${langQs}`);
  if (!data) {
    showLoadError(document.getElementById("ov-kpis"), "overview", loadOverview);
    return;
  }
  loaded.overview = true;
  ovData = data;
  const t = data.totals || {};
  const kpiEl = document.getElementById("ov-kpis");
  if (kpiEl) {
    kpiEl.innerHTML = [
      [T("th.stories", "Stories"), fmtInt(t.stories ?? 0), `${fmtInt(t.breaking_stories ?? 0)} ${T("story.breaking", "Breaking").toLowerCase()}`],
      [T("th.articles", "Articles"), fmtInt(t.articles ?? 0), `${fmtInt(t.outlets ?? 0)} ${T("story.outlets", "outlets")}`],
      [T("ana.kpi.multiOutlet", "Multi-outlet"), `${t.multi_outlet_pct ?? 0}%`, `${fmtInt(t.multi_outlet_stories ?? 0)} ${T("ana.kpi.corroborated", "corroborated")}`],
      [T("ana.kpi.avgQuality", "Avg Quality"), `${t.avg_quality ?? 0}/10`, T("ana.kpi.corpusMean", "corpus mean")],
      [T("ana.kpi.dedupSkip", "Dedup / Skip"), `${t.dedup_saved_pct ?? 0}%`, T("ana.kpi.savedBeforeLlm", "saved before LLM")],
    ].map(([lbl, val, sub]) => `<div class="stat-card">
      <div class="stat-label">${esc(lbl)}</div>
      <div class="stat-value">${esc(val)}</div>
      <div class="stat-sub">${esc(sub)}</div>
    </div>`).join("");
  }
  renderDualBarChart(document.getElementById("ov-volume-chart"), data.volume_series, "stories", "articles", T("th.stories", "Stories").toLowerCase(), T("th.articles", "Articles").toLowerCase());
  renderQualitySpeedScatter(data.quality_speed);
  renderOverviewTables();
  if (activeTab === "overview") {
    statusEl.textContent = `${t.stories ?? 0} stories · ${t.articles ?? 0} articles (${days}d)`;
  }
}

ovDaysEl?.addEventListener("change", loadOverview);
bindTableSort("ov-stories-table", ovSort.stories, renderOverviewTables);
bindTableSort("ov-tags-table", ovSort.tags, renderOverviewTables);
bindTableSort("ov-overlap-table", ovSort.overlap, renderOverviewTables);

// ==================== 4. Visitors (Admin only) ====================
const visDaysEl = document.getElementById("vis-days");
let visData = null;
const visSort = {
  users: { col: "total", dir: -1 },
  events: { col: "count", dir: -1 },
  pages: { col: "views", dir: -1 },
  stories: { col: "total", dir: -1 },
};

function renderVisitorTables() {
  if (!visData) return;
  const uBody = document.getElementById("vis-users-body");
  if (uBody) {
    const rows = sortArr(visData.by_visitor || [], visSort.users.col, visSort.users.dir);
    uBody.innerHTML = rows.length ? rows.map((r) => {
      const badge = r.kind === "admin"
        ? ' <span class="exp-badge">admin</span>'
        : (r.kind === "user" ? ' <span class="exp-badge">user</span>' : "");
      const ipBadge = r.network_label
        ? ` <span class="net-badge net-${esc(r.network_type || "public")}" title="${esc([r.country_code, r.asn, r.as_name].filter(Boolean).join(" · "))}">${esc(r.network_label)}</span>`
        : "";
      const ipCell = r.ip_prefix ? `<code>${esc(r.ip_prefix)}</code>${ipBadge}` : '<span class="muted">–</span>';
      const clientCell = r.client_info ? esc(r.client_info) : '<span class="muted">–</span>';
      const isAnon = r.kind !== "admin" && r.kind !== "user" && (!r.visitor || r.visitor === r.ip_prefix);
      const liveDot = r.is_live ? '<span class="live-dot" title="Active in the last 5 minutes"></span> ' : "";
      const visitorCell = isAnon ? `${liveDot}<span class="muted">${esc(T("ana.anonymous", "Anonymous"))}</span>` : `${liveDot}${esc(r.visitor)}${badge}`;
      return `<tr>
        <td data-label="${esc(T("th.userSubnet", "User / Subnet"))}">${visitorCell}</td>
        <td data-label="${esc(T("th.ipPrefix", "IP Prefix"))}">${ipCell}</td>
        <td data-label="${esc(T("th.deviceBrowser", "Device / Browser"))}" class="muted nowrap">${clientCell}</td>
        <td data-label="${esc(T("th.days", "Days"))}" class="num">${r.days_active}</td>
        <td data-label="${esc(T("th.sessions", "Sessions"))}" class="num">${r.sessions}</td>
        <td data-label="${esc(T("th.views", "Views"))}" class="num">${r.page_views}</td>
        <td data-label="${esc(T("th.interactions", "Interactions"))}" class="num">${r.interactions}</td>
        <td data-label="${esc(T("th.total", "Total"))}" class="num"><b>${r.total}</b></td>
        <td data-label="${esc(T("th.lastSeen", "Last seen"))}" class="muted nowrap">${esc(timeAgo(r.last_seen))}</td>
      </tr>`;
    }).join("") : `<tr><td colspan="9" class="muted">${esc(T("ana.noVisitors", "No visitors recorded in this window."))}</td></tr>`;
  }
  const eBody = document.getElementById("vis-events-body");
  if (eBody) {
    const rows = sortArr(visData.by_event_type || [], visSort.events.col, visSort.events.dir);
    eBody.innerHTML = rows.length ? rows.map((r) => `<tr>
      <td data-label="${esc(T("th.event", "Event"))}"><code>${esc(r.event_type)}</code></td><td data-label="${esc(T("th.count", "Count"))}" class="num"><b>${r.count}</b></td><td data-label="${esc(T("th.sessions", "Sessions"))}" class="num">${r.sessions}</td>
    </tr>`).join("") : `<tr><td colspan="3" class="muted">${esc(T("ana.noVisEvents", "No visitor events recorded yet."))}</td></tr>`;
  }
  const pBody = document.getElementById("vis-pages-body");
  if (pBody) {
    const rows = sortArr(visData.top_pages || [], visSort.pages.col, visSort.pages.dir);
    pBody.innerHTML = rows.length ? rows.map((r) => `<tr>
      <td><code>${esc(r.page)}</code></td><td class="num"><b>${r.views}</b></td><td class="num">${r.sessions}</td>
    </tr>`).join("") : `<tr><td colspan="3" class="muted">${esc(T("ana.noPageViews", "No page views yet."))}</td></tr>`;
  }
  const sBody = document.getElementById("vis-stories-body");
  if (sBody) {
    const rows = sortArr(visData.top_stories || [], visSort.stories.col, visSort.stories.dir);
    sBody.innerHTML = rows.length ? rows.map((r) => `<tr>
      <td><a href="/s/${Number(r.story_id)}">${esc(r.headline)}</a></td>
      <td class="num">${r.expands}</td><td class="num">${r.clicks}</td>
      <td class="num">${r.chats}</td><td class="num">${r.shares}</td>
      <td class="num"><b>${r.total}</b></td>
    </tr>`).join("") : `<tr><td colspan="6" class="muted">${esc(T("ana.noStoryInter", "No story interactions yet."))}</td></tr>`;
  }
}

async function loadVisitors() {
  const days = visDaysEl ? visDaysEl.value : "30";
  const data = await api("GET", `/api/admin/visitors?days=${encodeURIComponent(days)}`);
  if (!data) {
    showLoadError(document.getElementById("vis-kpis"), "visitor analytics", loadVisitors);
    return;
  }
  loaded.visitors = true;
  visData = data;
  const t = data.totals || {};
  const live = data.live || {};
  const liveCount = live.active_visitors ?? 0;
  const sseTabs = live.sse_tabs ?? 0;
  const liveOn = liveCount > 0 || sseTabs > 0;
  const kpiEl = document.getElementById("vis-kpis");
  if (kpiEl) {
    kpiEl.innerHTML = [
      [
        T("ana.kpi.liveNow", "Live Now"),
        `${liveOn ? '<span class="live-dot"></span>' : ""}${fmtInt(liveCount)}`,
        `(${live.window_minutes || 5}m) · ${fmtInt(sseTabs)} live ${sseTabs === 1 ? "Tab" : "Tabs"}`,
        true,
      ],
      [T("ana.kpi.uniqueVisitors", "Unique Visitors"), fmtInt(t.unique_visitors ?? 0), `${fmtInt(t.unique_sessions ?? 0)} ${T("th.sessions", "Sessions")}`, false],
      [T("ana.kpi.signedInShare", "Signed-in Share"), `${t.signed_in_pct ?? 0}%`, `${fmtInt(t.signed_in_sessions ?? 0)} ${T("ana.kpi.signedInSessions", "signed-in sessions")}`, false],
      [T("ana.kpi.pageViews", "Page Views"), fmtInt(t.page_views ?? 0), `${days}d`, false],
      [T("ana.kpi.interactions", "Interactions"), fmtInt(t.interactions ?? 0), `${fmtInt(t.total_events ?? 0)} ${T("ana.kpi.totalEvents", "total events")}`, false],
    ].map(([lbl, val, sub, isHtml]) => `<div class="stat-card">
      <div class="stat-label">${esc(lbl)}</div>
      <div class="stat-value">${isHtml ? val : esc(val)}</div>
      <div class="stat-sub">${esc(sub)}</div>
    </div>`).join("");
  }
  const rawDaily = data.daily_series || [];
  const firstActive = rawDaily.findIndex((d) => (d.page_views || 0) > 0 || (d.interactions || 0) > 0);
  const trimmedDaily = firstActive > 0
    ? rawDaily.slice(Math.min(firstActive, Math.max(0, rawDaily.length - 7)))
    : rawDaily;
  renderDualBarChart(document.getElementById("vis-daily-chart"), trimmedDaily, "page_views", "interactions", "views", "interactions");
  const hrEl = document.getElementById("vis-hourly-chart");
  if (hrEl) {
    const hrsUtc = data.hourly_utc || [];
    const tzOff = Math.round(-new Date().getTimezoneOffset() / 60);
    const hrs = hrsUtc.length === 24
      ? hrsUtc.map((_, localH) => hrsUtc[((localH - tzOff) % 24 + 24) % 24] || 0)
      : hrsUtc;
    const maxH = Math.max(1, ...hrs);
    const W = 540, H = 190, PL = 34, PR = 10, PT = 14, PB = 26;
    const plotW = W - PL - PR, plotH = H - PT - PB;
    const step = plotW / Math.max(1, hrs.length);
    const bw = Math.max(4, step * 0.68);
    const grid = [0, maxH / 2, maxH].map((v) => {
      const y = PT + plotH - (v / maxH) * plotH;
      return `<line x1="${PL}" y1="${y.toFixed(1)}" x2="${W - PR}" y2="${y.toFixed(1)}" class="chart-grid" />
        <text x="${PL - 6}" y="${(y + 3).toFixed(1)}" text-anchor="end" class="chart-axis-lbl">${esc(fmtCompactNum(v))}</text>`;
    }).join("");
    const bars = hrs.map((c, h) => {
      const bh = c > 0 ? Math.max(2, (c / maxH) * plotH) : 0;
      const x = PL + h * step + (step - bw) / 2;
      return `<g class="chart-bar-grp">
        <title>${String(h).padStart(2, "0")}:00 local — ${c} events</title>
        <rect x="${(PL + h * step).toFixed(1)}" y="${PT}" width="${step.toFixed(1)}" height="${plotH}" class="chart-bar-hit" />
        ${bh > 0 ? `<rect x="${x.toFixed(1)}" y="${(PT + plotH - bh).toFixed(1)}" width="${bw.toFixed(1)}" height="${bh.toFixed(1)}" rx="1.5" class="chart-bar bar-a" />` : ""}
      </g>`;
    }).join("");
    hrEl.innerHTML = `<svg viewBox="0 0 ${W} ${H}" class="mini-bars-svg" role="img" aria-label="Hourly activity (local time)">
      ${grid}
      ${bars}
      <line x1="${PL}" y1="${PT + plotH}" x2="${W - PR}" y2="${PT + plotH}" class="chart-baseline" />
      <text x="${PL}" y="${H - 6}" text-anchor="start" class="chart-axis-lbl">00:00</text>
      <text x="${(PL + plotW / 2).toFixed(1)}" y="${H - 6}" text-anchor="middle" class="chart-axis-lbl">12:00</text>
      <text x="${W - PR}" y="${H - 6}" text-anchor="end" class="chart-axis-lbl">23:00</text>
    </svg>`;
  }
  renderVisitorTables();
  if (activeTab === "visitors") {
    statusEl.textContent = `${t.unique_visitors ?? 0} visitors · ${t.unique_sessions ?? 0} sessions · ${t.page_views ?? 0} views (${days}d)`;
  }
}

visDaysEl?.addEventListener("change", loadVisitors);
document.getElementById("vis-prune-btn")?.addEventListener("click", async (e) => {
  const btn = e.currentTarget;
  if (!window.confirm(T("ana.pruneConfirm", "Delete visitor events older than 30 days? This cannot be undone."))) return;
  btn.disabled = true;
  try {
    const res = await api("DELETE", "/api/admin/visitors?older_than_days=30");
    if (res) {
      Auth.toast(`Pruned ${res.deleted}.`);
      loadVisitors();
    }
  } finally {
    btn.disabled = false;
  }
});
bindTableSort("vis-users-table", visSort.users, renderVisitorTables);
bindTableSort("vis-events-table", visSort.events, renderVisitorTables);
bindTableSort("vis-pages-table", visSort.pages, renderVisitorTables);
bindTableSort("vis-stories-table", visSort.stories, renderVisitorTables);

window.addEventListener("nc:langchange", () => {
  if (loaded.overview) loadOverview();
  if (loaded.outlets) {
    const cur = filteredOutlets();
    renderOutletHighlights(cur);
    renderAnalysisChart(cur);
    renderOutletsTable();
    if (selectedOutlet) selectOutlet(selectedOutlet);
  }
  if (loaded.usage) loadUsage();
  if (loaded.articles) renderArticles();
  if (loaded.visitors) loadVisitors();
});

(async function boot() {
  await Auth.init();
  const articlesTab = document.getElementById("articles-tab");
  const visitorsTab = document.getElementById("visitors-tab");
  if (Auth.state.authenticated) {
    if (articlesTab) articlesTab.hidden = false;
    const roleBlock = document.getElementById("role-block");
    const modelBlock = document.getElementById("model-block");
    if (roleBlock) roleBlock.hidden = false;
    if (modelBlock) modelBlock.hidden = false;
  }
  if (Auth.state.user?.is_admin) {
    sampleBtn.hidden = false;
    if (visitorsTab) visitorsTab.hidden = false;
  }
  switchTab(initialTab(), { pushHash: false });
})();
