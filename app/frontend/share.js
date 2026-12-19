/* Public share page: /s/<story id> (a story) or /p/<token> (a brief or chat answer snapshot). */

const root = document.getElementById("shared");

const _t = (k, fb) => (typeof I18n !== "undefined" ? I18n.t(k, fb) : fb);

function partLabel(k) {
  return _t(`share.part.${k}`, k);
}

function signed(v) { return `${Number(v) > 0 ? "+" : ""}${v}`; }
function urgencyWord(u) {
  return u >= 8 ? _t("share.urgency.critical", "Critical")
    : u >= 6 ? _t("share.urgency.high", "High")
    : u >= 4 ? _t("share.urgency.medium", "Medium")
    : _t("share.urgency.low", "Low");
}

function signedInStatsHtml(d) {
  if (!Auth?.state?.authenticated) return "";
  const r = d.rank || {};
  const m = d.metrics || {};
  const rel = d.relevance || {};
  const outlets = d.outlet_count ?? d.source_count ?? 0;
  const articles = (d.articles || []).length;
  const cards = [];
  if (r.personal_rank != null) {
    cards.push({ slot: "personal", lbl: _t("share.rankForYou", "Rank (For you)"), val: `#${r.personal_rank}`, sub: `${_t("share.of", "of")} ${r.personal_total}` });
  } else if (d._rankPending) {
    cards.push({ slot: "personal", lbl: _t("share.rankForYou", "Rank (For you)"), val: "…", sub: "\u00a0" });
  }
  if (r.default_rank != null) {
    cards.push({ slot: "default", lbl: _t("share.rankEveryone", "Rank (Everyone)"), val: `#${r.default_rank}`, sub: `${_t("share.of", "of")} ${r.default_total}` });
  } else if (d._rankPending) {
    cards.push({ slot: "default", lbl: _t("share.rankEveryone", "Rank (Everyone)"), val: "…", sub: "\u00a0" });
  }
  if (d.display_score != null) {
    cards.push({ slot: "priority", lbl: _t("share.priority", "Priority"), val: `${Math.round(d.display_score)}/100`, sub: r.default_score != null ? `${_t("share.everyone", "Everyone")} ${Math.round(r.default_score)}` : "\u00a0" });
  }
  if (d.quality_score != null) {
    const oLbl = outlets === 1 ? _t("share.outlet", "outlet") : _t("story.outlets", "outlets");
    cards.push({ lbl: _t("story.quality", "Quality"), val: `${Number(d.quality_score).toFixed(1)}/10`, sub: `${outlets} ${oLbl} · ${articles} ${_t("share.artShort", "art.")}` });
  }
  if (m.urgency_level != null) {
    const imp = m.impact_scale ? _t(`share.impact.${m.impact_scale}`, m.impact_scale) : "";
    const st = m.status ? _t(`story.status.${m.status}`, m.status) : "";
    cards.push({ lbl: _t("share.urgency", "Urgency"), val: `${urgencyWord(m.urgency_level)} (${m.urgency_level}/10)`, sub: [imp, st].filter(Boolean).join(" · ") });
  }
  if (rel.age_h != null) {
    cards.push({ lbl: _t("share.freshness", "Freshness"), val: `×${rel.freshness ?? "–"}`, sub: `${rel.age_h}h ${_t("share.ageOld", "old")} · ${_t("share.halfLife", "half-life")} ${rel.half_life_h}h` });
  }
  if (d.read || d.vote) {
    const bits = [];
    if (d.read === "read") bits.push(_t("share.read", "Read"));
    else if (d.read === "updated") bits.push(_t("share.updatedSinceRead", "Updated since read"));
    if (d.vote === "up") bits.push(_t("share.liked", "Liked"));
    else if (d.vote === "down") bits.push(_t("share.disliked", "Disliked"));
    cards.push({ lbl: _t("share.yourState", "Your state"), val: bits.join(" · "), sub: rel.updates_24h ? `${rel.updates_24h} ${_t("share.updates24h", "updates / 24h")}` : "" });
  }
  const rows = rel.parts
    ? Object.entries(rel.parts).map(([k, v]) =>
        `<tr><td>${esc(partLabel(k))}</td><td class="num">${esc(signed(Number(v).toFixed(1)))}</td></tr>`
      ).join("")
    : "";
  const breakdown = rows
    ? `<details class="score-inspector shared-inspector"><summary>${esc(_t("share.scoreBreakdown", "Score breakdown"))} (${esc(_t("share.priority", "Priority"))} <b>${Math.round(d.display_score)}</b>/100)</summary>
        <table>${rows}
          <tr class="sum"><td>${esc(_t("share.value", "Value"))}</td><td class="num">${esc(rel.value)}</td></tr>
          <tr><td>${esc(_t("share.freshness", "Freshness"))}</td><td class="num">×${esc(rel.freshness)}</td></tr>
          <tr class="sum"><td>${esc(_t("share.priority", "Priority"))}</td><td class="num">${esc(d.display_score)}</td></tr>
        </table></details>`
    : "";
  if (!cards.length && !breakdown) return "";
  return `<section class="shared-stats" aria-label="Story stats">
    <div class="shared-stats-grid">${cards.map((c) => `
      <div class="shared-stat"${c.slot ? ` data-rank-slot="${esc(c.slot)}"` : ""}>
        <div class="shared-stat-lbl">${esc(c.lbl)}</div>
        <div class="shared-stat-val">${esc(c.val)}</div>
        ${c.sub ? `<div class="shared-stat-sub">${esc(c.sub)}</div>` : ""}
      </div>`).join("")}</div>
    ${breakdown}
  </section>`;
}

function storyHtml(d) {
  const sources = (d.articles || []).map((a) => {
    const outlet = a.feed || hostname(a.url);
    const discHref = a.discussion_url && safeUrl(a.discussion_url) !== "#" ? safeUrl(a.discussion_url) : "";
    const outletHtml = discHref
      ? `<a class="art-disc" href="${esc(discHref)}" target="_blank" rel="noopener noreferrer">${esc(outlet)} \u2197</a>`
      : esc(outlet);
    const authorPart = a.author ? ` · ${esc(a.author)}` : "";
    return `<li class="article">
      <a href="${esc(safeUrl(a.url))}" target="_blank" rel="noopener noreferrer">${esc(a.title)}</a>
      <div class="src">${outletHtml}${authorPart}${a.published_date ? ` · ${esc(timeAgo(a.published_date))}` : ""}</div>
    </li>`;
  }).join("");
  const related = (d.related || []).map((r) =>
    `<li><a href="/s/${Number(r.id)}">${esc(r.headline)}</a></li>`).join("");
  const outlets = d.outlet_count ?? d.source_count;
  const srcWord = outlets === 1 ? _t("story.source", "source") : _t("story.sources", "sources");
  return `<div class="shared-kicker">${esc(_t("share.story", "Story"))} · ${esc(timeAgo(d.news_at || d.updated_at))}</div>
    <h2 class="headline">${esc(d.headline)}</h2>
    <p class="summary">${esc(d.summary)}</p>
    <div class="tags">${(d.tags || []).map((t) => `<span class="tag">#${esc(t)}</span>`).join("")}</div>
    ${signedInStatsHtml(d)}
    ${related ? `<div class="related"><span class="muted">${esc(_t("story.related", "Related stories"))}</span><ul>${related}</ul></div>` : ""}
    <div class="shared-label">${outlets} ${esc(srcWord)}</div>
    <ol class="article-list">${sources}</ol>`;
}

function snapshotHtml(d) {
  const by = `${esc(_t("share.shared", "Shared"))} · ${esc(fmtUtc(d.created_at))}`;
  if (d.kind === "brief") {
    return `<div class="shared-kicker">${esc(_t("feed.headsUp", "Quick Heads Up"))}${d.view === "personal" ? ` (${esc(_t("share.personal", "personal"))})` : ""}</div>
      <p class="summary shared-brief">${esc(d.text)}</p>
      <div class="shared-by">${by}</div>`;
  }
  return `<div class="shared-kicker">${esc(_t("share.storyChat", "Story chat"))} · <a href="/s/${Number(d.story_id)}">${esc(d.headline)}</a></div>
    ${d.question ? `<div class="chat-msg user shared-q"><span class="chat-body">${esc(d.question)}</span></div>` : ""}
    <div class="chat-body shared-a">${Chat.mdToHtml(d.answer)}</div>
    <div class="shared-by">${by}</div>`;
}

function makeTitle(kind, d) {
  if (kind === "s") {
    const n = d.outlet_count ?? d.source_count ?? 0;
    const s = n ? ` (${n} ${n === 1 ? _t("story.source", "source") : _t("story.sources", "sources")})` : "";
    return `${d.headline}${s} — NewsCompact`;
  }
  if (d.kind === "brief") {
    const dt = (d.generated_at || d.created_at || "").slice(0, 10);
    const snip = (d.text || "").replace(/\s+/g, " ").trim().slice(0, 68);
    return `${_t("feed.headsUp", "Quick Heads Up")}${dt ? ` (${dt})` : ""}${snip ? `: ${snip}` : ""} — NewsCompact`;
  }
  const q = (d.question || "").replace(/\s+/g, " ").trim().slice(0, 60);
  return `Q&A · ${d.headline || _t("share.story", "Story")}${q ? `: ${q}` : ""} — NewsCompact`;
}

(async function boot() {
  if (typeof Auth !== "undefined") await Auth.init();
  const [, kind, key] = location.pathname.split("/");
  const signedIn = typeof Auth !== "undefined" && Auth.state.authenticated;
  let cachedRank = null;

  function applyRank(rank) {
    const r = rank || {};
    const pEl = root.querySelector('[data-rank-slot="personal"]');
    if (pEl) {
      if (r.personal_rank != null) {
        pEl.querySelector(".shared-stat-val").textContent = `#${r.personal_rank}`;
        pEl.querySelector(".shared-stat-sub").textContent = `${_t("share.of", "of")} ${r.personal_total}`;
      } else {
        pEl.remove();
      }
    }
    const dEl = root.querySelector('[data-rank-slot="default"]');
    if (dEl) {
      if (r.default_rank != null) {
        dEl.querySelector(".shared-stat-val").textContent = `#${r.default_rank}`;
        dEl.querySelector(".shared-stat-sub").textContent = `${_t("share.of", "of")} ${r.default_total}`;
      } else {
        dEl.remove();
      }
    }
    const prEl = root.querySelector('[data-rank-slot="priority"] .shared-stat-sub');
    if (prEl && r.default_score != null) {
      prEl.textContent = `${_t("share.everyone", "Everyone")} ${Math.round(r.default_score)}`;
    }
  }

  async function loadRank() {
    if (kind !== "s" || !signedIn) return;
    if (cachedRank !== null) { applyRank(cachedRank); return; }
    try {
      const res = await fetch(`/api/stories/${encodeURIComponent(key)}/rank`);
      if (!res.ok) { applyRank({}); return; }
      const body = await res.json();
      cachedRank = body.rank || {};
      applyRank(cachedRank);
    } catch {
      applyRank({});
    }
  }

  async function load() {
    let url;
    if (kind === "s") {
      const p = new URLSearchParams({ view: signedIn ? "personal" : "default" });
      if (typeof I18n !== "undefined") {
        const mode = I18n.getMode();
        if (mode && mode !== "mix") p.set("lang", mode);
      }
      url = `/api/stories/${encodeURIComponent(key)}?${p}`;
    } else {
      url = `/api/share/${encodeURIComponent(key)}`;
    }
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error(res.status === 404 ? _t("share.notFound", "This link doesn't exist (anymore).") : `Error ${res.status}`);
      const d = await res.json();
      if (kind === "s" && signedIn) {
        if (cachedRank !== null) d.rank = cachedRank;
        else d._rankPending = true;
      }
      root.innerHTML = kind === "s" ? storyHtml(d) : snapshotHtml(d);
      document.title = makeTitle(kind, d);
      if (kind === "s" && signedIn && cachedRank === null) loadRank();
    } catch (err) {
      root.innerHTML = `<div class="empty">${esc(err.message)}</div>`;
    }
  }
  await load();
  window.addEventListener("nc:langchange", () => { load(); });
})();
