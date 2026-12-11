/* Analytics (/analytics): tabbed view combining
 * 1) Outlets & Bias (/api/outlets)
 * 2) AI Usage (/api/stats)
 * 3) Pipeline & Articles (/api/articles) */

const statusEl = document.getElementById("analytics-status");
const tabsEl = document.getElementById("analytics-tabs");
const panes = [...document.querySelectorAll(".page-pane")];

const VALID_TABS = new Set(["outlets", "usage", "articles", "pipeline3d"]);
const loaded = { outlets: false, usage: false, articles: false, pipeline3d: false };
let activeTab = "outlets";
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
  return "outlets";
}

function switchTab(id, { pushHash = true } = {}) {
  if (!VALID_TABS.has(id) || (id === "articles" && !Auth.state.authenticated)) id = "outlets";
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
  if (id === "outlets" && !loaded.outlets) loadOutlets();
  if (id === "usage" && !loaded.usage) loadUsage();
  if (id === "articles" && !loaded.articles) loadArticles();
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
const compassZoomEl = document.getElementById("compass-zoom");
const compassRelEl = document.getElementById("compass-relative");
const compassLownEl = document.getElementById("compass-lown");
const outletGroupsEl = document.getElementById("outlet-groups");
const detailEl = document.getElementById("outlet-detail");
const outletSearchEl = document.getElementById("outlet-search");
const outletSortEl = document.getElementById("outlet-sort");
const outletsBodyEl = document.getElementById("outlets-body");

let allOutlets = [];
let fleetMedian = { econ: null, soc: null };
let activeGroup = "all";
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
let outletReqSeq = 0;

function resetCompassView() {
  compassView = { k: 1, tx: 0, ty: 0 };
  const btn = document.getElementById("compass-reset");
  if (btn) btn.hidden = true;
}

function renderCompass(outlets) {
  const showLowN = !!compassLownEl?.checked;
  const relative = !!compassRelEl?.checked && fleetMedian.econ != null && fleetMedian.soc != null;
  const autoZoom = compassZoomEl ? compassZoomEl.checked : true;
  const medE = relative ? fleetMedian.econ : 0;
  const medS = relative ? fleetMedian.soc : 0;

  let pts = outlets.filter((o) =>
    o.economic_axis != null && o.social_axis != null
    && (activeGroup !== "all" || o.category_group !== "aggregator")
    && (showLowN || (o.political_n || 0) >= 10 || o.outlet === selectedOutlet)
  );
  // Fallback if no outlet has >=10 political samples yet (e.g. fresh install).
  if (!pts.length && !showLowN) {
    pts = outlets.filter((o) => o.economic_axis != null && o.social_axis != null);
  }

  const NS = "http://www.w3.org/2000/svg";
  const W = 400, H = 330, PAD = 38;
  const cx = W / 2, cy = H / 2;
  const rx = (W - PAD * 2) / 2, ry = (H - PAD * 2) / 2;

  let span = 1.0;
  if (autoZoom && pts.length) {
    const maxAbs = Math.max(
      ...pts.map((o) => Math.max(Math.abs(o.economic_axis - medE), Math.abs(o.social_axis - medS))),
      0.15
    );
    span = Math.min(1.0, Math.max(0.25, Math.ceil((maxAbs * 1.18) * 10) / 10));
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

  // Clip zoomed/panned plot contents neatly inside the compass frame.
  const defs = el("defs");
  const clip = el("clipPath", { id: "compass-clip" });
  clip.appendChild(el("rect", { x: PAD, y: PAD, width: rx * 2, height: ry * 2, rx: 8 }));
  defs.appendChild(clip);
  svg.appendChild(defs);

  svg.appendChild(el("rect", { x: PAD, y: PAD, width: rx * 2, height: ry * 2, class: "compass-bg", rx: 8 }));

  const clipGroup = el("g", { "clip-path": "url(#compass-clip)" });
  const vp = el("g", { class: "compass-vp" });
  clipGroup.appendChild(vp);
  svg.appendChild(clipGroup);

  vp.appendChild(el("line", { x1: PAD - rx * 4, y1: cy, x2: W - PAD + rx * 4, y2: cy, class: "compass-axis" }));
  vp.appendChild(el("line", { x1: cx, y1: PAD - ry * 4, x2: cx, y2: H - PAD + ry * 4, class: "compass-axis" }));

  const spanLbl = span < 1.0 ? `±${span.toFixed(1)}` : "±1";
  const topLbl = relative ? `More conservative (${spanLbl} vs median)` : `Conservative (+${span.toFixed(1)})`;
  const botLbl = relative ? `More progressive (${spanLbl} vs median)` : `Progressive (-${span.toFixed(1)})`;
  const leftLbl = relative ? `Left` : `Left (-${span.toFixed(1)})`;
  const rightLbl = relative ? `Market` : `Market (+${span.toFixed(1)})`;

  svg.appendChild(el("text", { x: cx, y: 20, "text-anchor": "middle", class: "compass-lbl" }, topLbl));
  svg.appendChild(el("text", { x: cx, y: H - 10, "text-anchor": "middle", class: "compass-lbl" }, botLbl));
  svg.appendChild(el("text", { x: PAD, y: cy - 6, "text-anchor": "start", class: "compass-lbl" }, leftLbl));
  svg.appendChild(el("text", { x: W - PAD, y: cy - 6, "text-anchor": "end", class: "compass-lbl" }, rightLbl));

  let suppressClick = false;

  if (!pts.length) {
    svg.appendChild(el("text", { x: cx, y: cy + 4, "text-anchor": "middle", class: "compass-empty" },
      "No political samples yet."));
  } else {
    const ordered = [...pts].sort((a, b) =>
      (b.outlet === selectedOutlet ? 1 : 0) - (a.outlet === selectedOutlet ? 1 : 0)
      || (b.political_n || 0) - (a.political_n || 0)
    );
    const placedBoxes = [];
    const collides = (box) => placedBoxes.some((b) =>
      !(box.x2 < b.x1 || box.x1 > b.x2 || box.y2 < b.y1 || box.y1 > b.y2)
    );

    const items = ordered.map((o) => {
      const dx = (o.economic_axis - medE) / span;
      const dy = (o.social_axis - medS) / span;
      const x = cx + Math.max(-1, Math.min(1, dx)) * rx;
      const y = cy - Math.max(-1, Math.min(1, dy)) * ry;
      const r = Math.min(9.5, 4 + Math.sqrt(o.political_n || 1) * 0.35);
      const short = o.outlet.replace(/\.(de|com|org|net|info|ch|at|co\.uk|fr|biz|io|gov|eu)$/i, "").slice(0, 14);
      const estW = short.length * 5.2 + 4;
      const flipLeft = x + r + 3 + estW > W - PAD + 14;
      const lx = flipLeft ? x - r - 3 : x + r + 3;
      const box = { x1: flipLeft ? lx - estW : lx, x2: flipLeft ? lx : lx + estW, y1: y - 6, y2: y + 5 };
      const showLabel = o.outlet === selectedOutlet || !collides(box);
      if (showLabel) placedBoxes.push(box);
      return { o, x, y, r, short, lx, flipLeft, showLabel };
    });

    for (const it of items.reverse()) {
      const { o, x, y, r, short, lx, flipLeft, showLabel } = it;
      const lowN = (o.political_n || 0) < 10;
      const g = el("g", { class: `compass-pt${o.outlet === selectedOutlet ? " active" : ""}${lowN ? " low-n" : ""}` });
      const relStr = relative ? ` | rel ${fmtAxis(o.economic_axis - medE)} / ${fmtAxis(o.social_axis - medS)}` : "";
      g.appendChild(el("title", {}, `${o.outlet} (n=${o.political_n} political${lowN ? ", low sample" : ""}): econ ${fmtAxis(o.economic_axis)}, social ${fmtAxis(o.social_axis)}${relStr}`));
      g.appendChild(el("circle", { cx: x.toFixed(1), cy: y.toFixed(1), r: r.toFixed(1) }));
      if (showLabel) {
        g.appendChild(el("text", {
          x: lx.toFixed(1),
          y: (y + 3).toFixed(1),
          "text-anchor": flipLeft ? "end" : "start",
          class: "compass-pt-lbl",
        }, short));
      }
      g.addEventListener("click", () => {
        if (!suppressClick) selectOutlet(o.outlet);
      });
      vp.appendChild(g);
    }
  }

  // Interactive zoom (mousewheel + touch pinch) & pan (pointer drag)
  const resetBtn = document.getElementById("compass-reset");
  const clampView = () => {
    compassView.k = Math.max(1, Math.min(8, compassView.k));
    const maxTx = rx * (compassView.k - 1) + rx * 0.4;
    const maxTy = ry * (compassView.k - 1) + ry * 0.4;
    if (compassView.k <= 1.001) {
      compassView.k = 1;
      compassView.tx = 0;
      compassView.ty = 0;
    } else {
      compassView.tx = Math.max(-maxTx, Math.min(maxTx, compassView.tx));
      compassView.ty = Math.max(-maxTy, Math.min(maxTy, compassView.ty));
    }
  };
  const applyTransform = () => {
    clampView();
    const { k, tx, ty } = compassView;
    const x = tx + cx * (1 - k);
    const y = ty + cy * (1 - k);
    vp.setAttribute("transform", `translate(${x.toFixed(2)},${y.toFixed(2)}) scale(${k.toFixed(4)})`);
    if (resetBtn) resetBtn.hidden = k <= 1.001 && Math.abs(tx) < 1 && Math.abs(ty) < 1;
  };
  applyTransform();

  const toSvg = (clientX, clientY) => {
    const rect = svg.getBoundingClientRect();
    if (!rect.width || !rect.height) return { x: cx, y: cy };
    return {
      x: ((clientX - rect.left) / rect.width) * W,
      y: ((clientY - rect.top) / rect.height) * H,
    };
  };

  svg.addEventListener("wheel", (e) => {
    e.preventDefault();
    const p = toSvg(e.clientX, e.clientY);
    const oldK = compassView.k;
    const factor = Math.exp(-e.deltaY * 0.0018);
    const newK = Math.max(1, Math.min(8, oldK * factor));
    const ratio = newK / oldK;
    // Keep cursor position fixed in data coordinates while zooming.
    compassView.tx = (p.x - cx) * (1 - ratio) + compassView.tx * ratio;
    compassView.ty = (p.y - cy) * (1 - ratio) + compassView.ty * ratio;
    compassView.k = newK;
    applyTransform();
  }, { passive: false });

  const pointers = new Map();
  let dragStart = null;
  let pinchStart = null;

  svg.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    try { svg.setPointerCapture(e.pointerId); } catch {}
    if (pointers.size === 1) {
      dragStart = { x: e.clientX, y: e.clientY, tx: compassView.tx, ty: compassView.ty, moved: false };
      pinchStart = null;
    } else if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      pinchStart = {
        dist: Math.hypot(b.x - a.x, b.y - a.y) || 1,
        mid: toSvg((a.x + b.x) / 2, (a.y + b.y) / 2),
        k: compassView.k,
        tx: compassView.tx,
        ty: compassView.ty,
      };
      dragStart = null;
      suppressClick = true;
    }
  });

  svg.addEventListener("pointermove", (e) => {
    if (!pointers.has(e.pointerId)) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 2 && pinchStart) {
      const [a, b] = [...pointers.values()];
      const dist = Math.hypot(b.x - a.x, b.y - a.y) || 1;
      const mid = toSvg((a.x + b.x) / 2, (a.y + b.y) / 2);
      const newK = Math.max(1, Math.min(8, pinchStart.k * (dist / pinchStart.dist)));
      const ratio = newK / pinchStart.k;
      compassView.k = newK;
      compassView.tx = (mid.x - cx) - (pinchStart.mid.x - cx - pinchStart.tx) * ratio;
      compassView.ty = (mid.y - cy) - (pinchStart.mid.y - cy - pinchStart.ty) * ratio;
      applyTransform();
    } else if (pointers.size === 1 && dragStart && compassView.k > 1.001) {
      const dxPx = e.clientX - dragStart.x;
      const dyPx = e.clientY - dragStart.y;
      if (!dragStart.moved && Math.hypot(dxPx, dyPx) > 4) {
        dragStart.moved = true;
        suppressClick = true;
        svg.classList.add("dragging");
      }
      if (dragStart.moved) {
        const rect = svg.getBoundingClientRect();
        const sx = rect.width ? W / rect.width : 1;
        const sy = rect.height ? H / rect.height : 1;
        compassView.tx = dragStart.tx + dxPx * sx;
        compassView.ty = dragStart.ty + dyPx * sy;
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
      if (suppressClick) setTimeout(() => { suppressClick = false; }, 0);
    }
  };
  svg.addEventListener("pointerup", endPointer);
  svg.addEventListener("pointercancel", endPointer);
  svg.addEventListener("dblclick", () => {
    resetCompassView();
    applyTransform();
  });
  if (resetBtn) {
    resetBtn.onclick = () => {
      resetCompassView();
      applyTransform();
    };
  }

  compassBox.replaceChildren(svg);
}

function renderOutletsTable() {
  const q = outletSearchEl.value.trim().toLowerCase();
  const sort = outletSortEl.value;
  const rows = filteredOutlets().filter((o) =>
    !q || o.outlet.toLowerCase().includes(q)
      || (o.feeds || []).some((f) => f.toLowerCase().includes(q))
      || (o.top_tags || []).some((t) => t.toLowerCase().includes(q))
  );
  rows.sort((a, b) => {
    if (sort === "quality") return (b.avg_quality ?? -1) - (a.avg_quality ?? -1);
    if (sort === "first") return (b.first_pct ?? -1) - (a.first_pct ?? -1);
    if (sort === "analyzed") return (b.analyzed || 0) - (a.analyzed || 0);
    if (sort === "clickbait") return (b.clickbait_pct ?? -1) - (a.clickbait_pct ?? -1) || (b.avg_clickbait ?? -1) - (a.avg_clickbait ?? -1);
    if (sort === "non_factual") return (b.non_factual_pct ?? -1) - (a.non_factual_pct ?? -1);
    if (sort === "econ_left") return (a.economic_axis ?? 99) - (b.economic_axis ?? 99);
    if (sort === "econ_right") return (b.economic_axis ?? -99) - (a.economic_axis ?? -99);
    return (b.articles || 0) - (a.articles || 0);
  });
  if (!rows.length) {
    outletsBodyEl.innerHTML = '<tr><td colspan="10" class="muted">No outlets match.</td></tr>';
    return;
  }
  outletsBodyEl.innerHTML = rows.map((o) => {
    const lowN = (o.political_n || 0) < 10;
    const fav = (o.favored || []).slice(0, 2).map((e) => `<span class="ent-pos">+${esc(e.name)}</span>`).join(" ");
    const crit = (o.criticized || []).slice(0, 2).map((e) => `<span class="ent-neg">-${esc(e.name)}</span>`).join(" ");
    const compass = o.economic_axis != null
      ? `<span class="${lowN ? "muted" : ""}">${fmtAxis(o.economic_axis)} / ${fmtAxis(o.social_axis)} <span class="muted">(n=${o.political_n})</span></span>`
      : '<span class="muted">–</span>';
    const cbCell = o.clickbait_pct != null
      ? `<span title="Mean ${o.avg_clickbait}/10">${o.clickbait_pct}%</span>`
      : '<span class="muted">–</span>';
    const nfCell = o.non_factual_pct != null ? `${o.non_factual_pct}%` : '<span class="muted">–</span>';
    const warn = o.paywall_warning
      ? ' <span class="paywall-badge" title="Low full-text extraction (<25%) — likely paywalled or feed-only; bias samples may be unrepresentative">⚠</span>'
      : "";
    return `<tr class="outlet-row${o.outlet === selectedOutlet ? " selected" : ""}" data-outlet="${esc(o.outlet)}">
      <td><b>${esc(o.outlet)}</b>${warn}${o.feeds.length > 1 ? ` <span class="muted">(${o.feeds.length} feeds)</span>` : ""}</td>
      <td class="num">${o.articles}</td>
      <td class="num${o.paywall_warning ? " ent-neg" : ""}">${o.fulltext_pct}%</td>
      <td class="num">${o.avg_quality != null ? o.avg_quality.toFixed(1) : "–"}</td>
      <td class="num" title="${o.median_lag_min != null ? `Median lag ${fmtLag(o.median_lag_min)}` : ""}">${o.first_pct != null ? `${o.first_pct}%` : "–"}</td>
      <td class="num">${o.analyzed}</td>
      <td class="num">${cbCell}</td>
      <td class="num">${nfCell}</td>
      <td class="nowrap">${compass}</td>
      <td class="${(o.analyzed || 0) < 10 ? "muted" : ""}">${fav} ${crit}</td>
    </tr>`;
  }).join("");
  outletsBodyEl.querySelectorAll("tr[data-outlet]").forEach((tr) => {
    tr.addEventListener("click", () => selectOutlet(tr.dataset.outlet));
  });
}

function toneBarHtml(tones, total) {
  if (!total) return '<span class="muted">no samples yet</span>';
  const order = ["factual", "opinionated", "emotional", "alarmist"];
  const segs = order.filter((k) => tones[k] > 0).map((k) => {
    const pct = Math.round((100 * tones[k]) / total);
    return `<span class="tone-seg tone-${k}" style="width:${pct}%" title="${k}: ${tones[k]} (${pct}%)"></span>`;
  }).join("");
  const labels = order.filter((k) => tones[k] > 0)
    .map((k) => `${k} ${Math.round((100 * tones[k]) / total)}%`).join(" · ");
  return `<div class="tone-bar">${segs}</div><span class="muted">${esc(labels)}</span>`;
}

async function selectOutlet(outlet) {
  const reqId = ++outletReqSeq;
  selectedOutlet = outlet;
  const u = new URL(location.href);
  u.searchParams.set("outlet", outlet);
  u.hash = "#outlets";
  history.replaceState(null, "", u);
  renderCompass(filteredOutlets());
  renderOutletsTable();

  detailEl.innerHTML = '<div class="muted">Loading outlet details…</div>';
  const data = await api("GET", `/api/outlets/${encodeURIComponent(outlet)}?days=${outletDaysEl.value}`);
  if (reqId !== outletReqSeq) return;
  if (!data) {
    detailEl.innerHTML = '<div class="muted">Outlet details unavailable.</div>';
    return;
  }
  const s = data.summary;
  const favHtml = (s.favored || []).length
    ? s.favored.map((e) => `<span class="weight-chip" title="${e.count} favored vs ${e.against || 0} criticized (${Math.round((e.share || 1) * 100)}%)"><span class="w-tag ent-pos">${esc(e.name)}</span><span class="muted">+${e.count}${e.against ? `/-${e.against}` : ""}</span></span>`).join("")
    : '<span class="muted">None (no clear net lean)</span>';
  const critHtml = (s.criticized || []).length
    ? s.criticized.map((e) => `<span class="weight-chip" title="${e.count} criticized vs ${e.against || 0} favored (${Math.round((e.share || 1) * 100)}%)"><span class="w-tag ent-neg">${esc(e.name)}</span><span class="muted">-${e.count}${e.against ? `/+${e.against}` : ""}</span></span>`).join("")
    : '<span class="muted">None (no clear net lean)</span>';
  const tagsHtml = (s.top_tags || []).length
    ? s.top_tags.map((t) => `<a class="tag" href="/?tag=${encodeURIComponent(t)}">#${esc(t)}</a>`).join(" ")
    : '<span class="muted">–</span>';
  const fd = s.framing_delta;
  const framingHtml = fd
    ? `<div class="outlet-sub"><b>Same-story framing delta</b> <span class="muted">(vs peers on ${fd.n} shared stories):</span> `
      + `${fd.econ != null ? `econ <b>${fmtAxis(fd.econ)}</b> · ` : ""}`
      + `${fd.soc != null ? `soc <b>${fmtAxis(fd.soc)}</b> · ` : ""}`
      + `${fd.clickbait != null ? `clickbait <b>${fd.clickbait > 0 ? "+" : ""}${fd.clickbait}</b>` : ""}</div>`
    : "";
  const spreadStr = (s.econ_std != null || s.soc_std != null)
    ? `${s.econ_std != null ? s.econ_std.toFixed(2) : "–"} / ${s.soc_std != null ? s.soc_std.toFixed(2) : "–"}`
    : "–";
  const warnBanner = s.paywall_warning
    ? `<div class="outlet-warn">⚠ Only <b>${s.fulltext_pct}%</b> full-text extracted — likely paywalled or feed-only. Bias samples may only reflect non-paywalled snippets.${Auth.state.user?.is_admin ? ' <a href="/feeds">Check feeds →</a>' : ""}</div>`
    : "";
  const similarHtml = (data.similar_outlets || []).length
    ? `<div class="outlet-sub"><b>Most similar coverage:</b> ${data.similar_outlets.map((x) =>
        `<button type="button" class="pill similar-chip" data-jump-outlet="${esc(x.outlet)}">${esc(x.outlet)} <span class="muted">${x.overlap_pct}% (${x.shared})</span></button>`
      ).join(" ")}</div>`
    : "";

  const renderBlindList = (list) => (list || []).length
    ? `<ul class="pod-stories">${list.map((b) =>
        `<li><a href="/s/${Number(b.id)}" target="_blank" rel="noopener">${esc(b.headline)}</a> <span class="muted">(${b.outlets} other outlets)</span></li>`
      ).join("")}</ul>`
    : '<div class="muted">No major blind spots in this window.</div>';

  const hasPeerBlinds = !!data.blind_spots_peer_group;
  const feedsHtml = (data.feeds || []).length
    ? `<details class="pod-transcript"><summary>Feeds health (${data.feeds.length})</summary>
        <ul class="feed-health-list">${data.feeds.map((f) => {
          const ft = f.fulltext_pct != null ? `${f.fulltext_pct}% full-text` : "no articles";
          const bad = f.last_error || (f.articles >= 5 && f.fulltext_pct < 25);
          return `<li class="${bad ? "ent-neg" : ""}"><b>${esc(f.title)}</b> <span class="muted">(${f.articles} art · ${ft}${f.last_error ? ` · error: ${esc(f.last_error.slice(0, 60))}` : ""})</span></li>`;
        }).join("")}</ul></details>`
    : "";

  const samplesHtml = (data.samples || []).length
    ? `<details class="pod-transcript"><summary>Analyzed articles (${data.samples.length})</summary>
        <div class="outlet-samples">${data.samples.map((a) => `
          <div class="outlet-sample">
            <div><a href="${esc(safeUrl(a.url))}" target="_blank" rel="noopener">${esc(a.title)}</a></div>
            <div class="muted">
              ${esc(a.tone)} · clickbait ${a.clickbait}/10
              ${a.political ? `· econ ${fmtAxis(a.economic_axis)} · soc ${fmtAxis(a.social_axis)}` : "· non-political"}
              ${a.favored.length ? `· <span class="ent-pos">+${esc(a.favored.join(", "))}</span>` : ""}
              ${a.criticized.length ? `· <span class="ent-neg">-${esc(a.criticized.join(", "))}</span>` : ""}
            </div>
          </div>`).join("")}</div></details>`
    : "";

  detailEl.innerHTML = `
    <div class="outlet-detail-head">
      <h3>${esc(s.outlet)} <span class="exp-badge">${esc(s.category_group || "news")}</span></h3>
      <span class="muted">${s.articles} articles · ${s.stories} stories · ${s.analyzed} LLM samples</span>
    </div>
    ${warnBanner}
    <div class="outlet-kpis">
      <div><span class="muted">Quality</span><b>${s.avg_quality != null ? `${s.avg_quality.toFixed(1)}/10` : "–"}</b></div>
      <div><span class="muted">Full-text</span><b>${s.fulltext_pct}%</b></div>
      <div><span class="muted">First / Lag</span><b>${s.first_pct != null ? `${s.first_pct}%` : "–"} <span class="muted">${fmtLag(s.median_lag_min)}</span></b></div>
      <div><span class="muted">Exclusive</span><b>${s.exclusive_pct != null ? `${s.exclusive_pct}%` : "–"}</b></div>
      <div><span class="muted">Clickbait ≥4</span><b title="Mean ${s.avg_clickbait ?? "–"}/10">${s.clickbait_pct != null ? `${s.clickbait_pct}%` : "–"}</b></div>
      <div><span class="muted">Spread (σ)</span><b title="Compass std dev (econ / soc): low = uniform, high = diverse viewpoints">${spreadStr}</b></div>
    </div>
    <div class="outlet-sub"><b>Tone:</b> ${toneBarHtml(s.tones || {}, s.analyzed || 0)}</div>
    ${framingHtml}
    <div class="outlet-sub"><b>Top topics:</b> ${tagsHtml}</div>
    ${similarHtml}
    <div class="entity-grid">
      <div><div class="podcast-label">Net favored</div><div class="weight-chips">${favHtml}</div></div>
      <div><div class="podcast-label">Net criticized</div><div class="weight-chips">${critHtml}</div></div>
    </div>
    <details class="pod-transcript">
      <summary>Blind spots — major stories not covered (${(data.blind_spots || []).length}${hasPeerBlinds ? ` · ${esc(data.blind_spots_peer_group)} peers` : ""})</summary>
      ${hasPeerBlinds ? `<div class="blind-toggle"><button type="button" class="pill active" data-blind-mode="peers">${esc(data.blind_spots_peer_group)} peers (${(data.blind_spots || []).length})</button><button type="button" class="pill" data-blind-mode="all">All outlets (${(data.blind_spots_all || []).length})</button></div>` : ""}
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
}

async function loadOutlets() {
  const data = await api("GET", `/api/outlets?days=${outletDaysEl.value}`);
  if (!data) return;
  loaded.outlets = true;
  allOutlets = data.outlets || [];
  fleetMedian = data.fleet_median || { econ: null, soc: null };
  const b = data.budget || {};
  const pct = ((b.share || 0) * 100).toFixed(1);
  const capPart = b.max_share > 0 ? ` / ${(b.max_share * 100).toFixed(0)}% cap` : "";
  budgetEl.textContent = `LLM share (7d): ${pct}%${capPart} · ${b.total_analyzed || 0} samples`;
  if (activeTab === "outlets") statusEl.textContent = `${allOutlets.length} outlets · ${data.days}d`;
  renderCompass(filteredOutlets());
  renderOutletsTable();
  if (selectedOutlet && allOutlets.some((o) => o.outlet === selectedOutlet)) {
    selectOutlet(selectedOutlet);
  }
}

outletGroupsEl?.querySelectorAll("[data-group]").forEach((btn) => {
  btn.addEventListener("click", () => {
    activeGroup = btn.dataset.group;
    outletGroupsEl.querySelectorAll("[data-group]").forEach((b) => b.classList.toggle("active", b === btn));
    renderCompass(filteredOutlets());
    renderOutletsTable();
  });
});
[compassZoomEl, compassRelEl, compassLownEl].forEach((cb) => {
  cb?.addEventListener("change", () => renderCompass(filteredOutlets()));
});
outletDaysEl.addEventListener("change", loadOutlets);
outletSearchEl.addEventListener("input", renderOutletsTable);
outletSortEl.addEventListener("change", renderOutletsTable);
sampleBtn.addEventListener("click", async () => {
  sampleBtn.disabled = true;
  sampleBtn.textContent = "Sampling…";
  const res = await api("POST", "/api/outlets/sample?count=5");
  sampleBtn.disabled = false;
  sampleBtn.textContent = "Sample 5 articles";
  if (res) {
    Auth.toast(`Analyzed ${res.analyzed} article(s).`);
    loadOutlets();
  }
});

// ==================== 2. AI Usage ====================
const usageDaysEl = document.getElementById("usage-days");
const ROLE_LABEL = {
  harness: "Article quality",
  verify: "Event verification",
  story: "Story generation",
  chat: "Chat answers",
  brief: "News briefs",
  podcast: "Podcasts",
  analysis: "Media analysis",
  embedding: "Embeddings",
};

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

  document.getElementById("llm-label").textContent = `LLM tokens (${days}d)`;
  document.getElementById("embed-label").textContent = `Embedding tokens (${days}d)`;
  document.getElementById("llm-total").textContent = fmtTok(llmIn + llmOut);
  document.getElementById("llm-sub").textContent =
    `${fmtTok(llmIn)} in · ${fmtTok(llmOut)} out · ${Number(llm.calls || 0).toLocaleString()} calls`;
  document.getElementById("embed-total").textContent = fmtTok(embTok);
  document.getElementById("embed-sub").textContent = `${Number(emb.calls || 0).toLocaleString()} embed calls`;
  if (activeTab === "usage") statusEl.textContent = `${days}-day window · ${new Date().toISOString().slice(0, 10)}`;

  // Chart
  const chartEl = document.getElementById("stat-chart");
  const series = data.series || [];
  if (!series.length || series.every((d) => !d.tokens)) {
    chartEl.innerHTML = '<div class="empty">No usage recorded yet.</div>';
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
    roleBody.innerHTML = '<tr><td colspan="6" class="muted">No usage recorded yet.</td></tr>';
  } else {
    const llmGrand = roleRows.filter(([r]) => r !== "embedding")
      .reduce((acc, [, v]) => acc + v.in_tokens + v.out_tokens, 0);
    roleBody.innerHTML = roleRows.map(([role, v]) => {
      const tot = v.in_tokens + v.out_tokens;
      const share = role === "embedding" ? "–" : (llmGrand > 0 ? `${((tot / llmGrand) * 100).toFixed(1)}%` : "0%");
      return `<tr>
        <td>${esc(ROLE_LABEL[role] || role)}</td>
        <td class="num">${Number(v.calls).toLocaleString()}</td>
        <td class="num">${fmtTok(v.in_tokens)}</td>
        <td class="num">${fmtTok(v.out_tokens)}</td>
        <td class="num"><b>${fmtTok(tot)}</b></td>
        <td class="num muted">${share}</td>
      </tr>`;
    }).join("");
  }

  // Models table
  const modelBody = document.getElementById("model-body");
  const models = data.models || [];
  if (!models.length) {
    modelBody.innerHTML = '<tr><td colspan="4" class="muted">No usage recorded yet.</td></tr>';
  } else {
    modelBody.innerHTML = models.map((m) => {
      const rNames = (m.roles || []).map((r) => ROLE_LABEL[r] || r).join(", ");
      const tot = (m.in_tokens || 0) + (m.out_tokens || 0);
      return `<tr>
        <td><b>${esc(m.model)}</b></td>
        <td class="muted">${esc(rNames)}</td>
        <td class="num">${Number(m.calls || 0).toLocaleString()}</td>
        <td class="num"><b>${fmtTok(tot)}</b></td>
      </tr>`;
    }).join("");
  }
}

async function loadUsage() {
  const data = await api("GET", `/api/stats?days=${usageDaysEl.value}`);
  if (!data) return;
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
  table.className = "feeds";
  table.innerHTML = `<thead><tr>
      <th>First seen</th><th>Title</th><th>Source</th><th>Class</th><th>Quality</th><th>Status</th>
      ${ART_COLS.map(([, label, title]) => `<th class="num" title="${esc(title)}">${label}</th>`).join("")}
    </tr></thead>`;
  const body = document.createElement("tbody");
  for (const a of artRows) {
    const t = a.timings || {};
    const tr = document.createElement("tr");
    const statusCls = { dead: "dead", pending: "muted", skipped: "muted", duplicate: "muted" }[a.status] || "";
    const src = [a.feed, a.author, a.published_date ? fmtShort(a.published_date) : null].filter(Boolean).join(" · ") || "–";
    tr.innerHTML = `
      <td class="muted nowrap" title="first seen ${esc(fmtUtc(a.created_at))} · processed ${esc(fmtUtc(a.processed_at))}">${esc(fmtShort(a.created_at))}</td>
      <td><a href="${esc(safeUrl(a.url))}" target="_blank" rel="noopener noreferrer">${esc(a.title)}</a></td>
      <td class="muted">${esc(src)}</td>
      <td>${esc(a.class || "–")}</td>
      <td>${a.quality ?? "–"}</td>
      <td class="${statusCls}">${esc(a.status)}</td>
      ${ART_COLS.map(([key]) => `<td class="num${key === "latency" ? "" : " muted"}">${fmtDuration(t[key])}</td>`).join("")}`;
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
      driftAlertsEl.innerHTML = '<div class="muted">No feed degradation or clustering drift alerts in this window.</div>';
    } else {
      driftAlertsEl.innerHTML = alerts.slice(0, 12).map((a) => {
        const cls = a.severity === "alert" ? "dead" : "muted";
        return `<div class="${cls}"><b>[${esc((a.severity || "").toUpperCase())}]</b> ${esc(a.message || "")}</div>`;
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
  artSortBtn.textContent = `${artOrder} first`;
  loadArticles();
});
artMoreBtn.addEventListener("click", loadMoreArticles);
artStatusEl.addEventListener("change", loadArticles);
let artSearchTimer;
artSearchEl.addEventListener("input", () => {
  clearTimeout(artSearchTimer);
  artSearchTimer = setTimeout(loadArticles, 300);
});

(async function boot() {
  await Auth.init();
  const articlesTab = document.getElementById("articles-tab");
  if (Auth.state.authenticated) {
    if (articlesTab) articlesTab.hidden = false;
    const roleBlock = document.getElementById("role-block");
    const modelBlock = document.getElementById("model-block");
    if (roleBlock) roleBlock.hidden = false;
    if (modelBlock) modelBlock.hidden = false;
  }
  if (Auth.state.user?.is_admin) sampleBtn.hidden = false;
  switchTab(initialTab(), { pushHash: false });
})();
