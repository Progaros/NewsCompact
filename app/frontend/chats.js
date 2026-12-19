/* "Chats" tab (/chats): the signed-in user's story chats — answers in progress and
 * unread ones first, then the rest. State comes from Chat (chat.js: /api/chats sync
 * plus the live answer streams); a row opens the chat popup. */

const listEl = document.getElementById("chat-list");
const statusEl = document.getElementById("chats-status");
const searchEl = document.getElementById("search");
const markAllBtn = document.getElementById("mark-all");
let loaded = false;
let lastRender = 0;
let renderTimer = 0;

// Answer previews are markdown; the list shows them as clean plain text.
function plain(md) {
  return (md || "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}(?:#{1,6}\s+|>\s*|[-*+]\s+)/gm, "")
    .replace(/[`*_~]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function secs(s) {
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
}

const STATE_LABEL = { running: "working", queued: "queued", ready: "new", error: "failed", stopped: "stopped" };

function rowHtml(c) {
  const t = (k, fb) => (typeof I18n !== "undefined" ? I18n.t(k, fb) : fb);
  const p = Chat.progressOf(c.story_id);
  const busy = p.state === "running" || p.state === "queued";
  const progress = busy ? [p.text, p.research, p.secs != null ? secs(p.secs) : ""].filter(Boolean).join(" \u00b7 ") : "";
  const label = STATE_LABEL[p.state];
  const n = Number(c.questions) || 0;
  const qLbl = n === 1 ? t("chats.question", "question") : t("chats.questions", "questions");
  return `<article class="chat-row st-${esc(p.state)}" data-id="${Number(c.story_id)}" tabindex="0">
    <span class="cr-state" aria-hidden="true"></span>
    <div class="cr-main">
      <div class="cr-head">
        <span class="cr-title">${esc(c.headline || Chat.titleOf(c.story_id))}</span>
        ${label ? `<span class="cr-flag">${label}</span>` : ""}
        <a class="cr-story" href="/s/${Number(c.story_id)}" target="_blank" rel="noopener" title="Open the story">\u2197</a>
        <button type="button" class="cr-del" data-del-chat="${Number(c.story_id)}" title="${esc(t("chats.deleteTitle", "Delete chat"))}" aria-label="${esc(t("chats.deleteTitle", "Delete chat"))}">\u00d7</button>
      </div>
      ${c.question ? `<div class="cr-line"><span class="cr-who">${esc(t("chats.you", "You"))}</span>${esc(c.question)}</div>` : ""}
      ${busy
        ? `<div class="cr-line cr-progress"><span class="cr-who">AI</span>${esc(progress)}</div>`
        : c.answer ? `<div class="cr-line cr-answer"><span class="cr-who">AI</span>${esc(plain(c.answer))}</div>` : ""}
      <div class="cr-meta">${n} ${esc(qLbl)} \u00b7 ${esc(timeAgo(c.updated_at))}</div>
    </div>
  </article>`;
}

function render() {
  const t = (k, fb) => (typeof I18n !== "undefined" ? I18n.t(k, fb) : fb);
  lastRender = Date.now();
  const q = searchEl.value.trim().toLowerCase();
  const all = Chat.chatList()
    .filter((c) => !q || [c.headline, c.question, c.answer].some((s) => (s || "").toLowerCase().includes(q)))
    .sort((a, b) => (parseUtc(b.updated_at) || 0) - (parseUtc(a.updated_at) || 0));
  const pending = all.filter((c) => ["running", "queued", "ready", "error", "stopped"].includes(Chat.progressOf(c.story_id).state));
  const rest = all.filter((c) => !pending.includes(c));
  const unread = Chat.chatList().filter((c) => c.unread).length;
  const running = Chat.chatList().filter((c) => Chat.progressOf(c.story_id).state === "running").length;
  markAllBtn.disabled = !unread;
  statusEl.textContent = [
    t("chats.statusCount", "{n} chats").replace("{n}", String(Chat.chatList().length)),
    unread ? t("chats.statusUnread", "{n} unread").replace("{n}", String(unread)) : "",
    running ? t("chats.statusWorking", "{n} working").replace("{n}", String(running)) : "",
  ].filter(Boolean).join(" \u00b7 ");
  if (!loaded) return;
  if (!all.length) {
    listEl.innerHTML = `<div class="empty">${esc(q ? t("chats.noMatches", "No chat matches.") : t("chats.empty", "No chats yet \u2014 ask about a story with \u{1F4AC} Ask."))}</div>`;
    return;
  }
  const focusedId = document.activeElement?.closest?.(".chat-row")?.dataset?.id;
  listEl.innerHTML = (pending.length ? `<h2 class="chats-h">${esc(t("chats.unreadInProgress", "Unread & in progress"))}</h2>${pending.map(rowHtml).join("")}` : "")
    + (rest.length ? `<h2 class="chats-h">${esc(pending.length ? t("chats.earlier", "Earlier") : t("chats.all", "All chats"))}</h2>${rest.map(rowHtml).join("")}` : "");
  if (focusedId) listEl.querySelector(`.chat-row[data-id="${focusedId}"]`)?.focus({ preventScroll: true });
}

// Live updates arrive many times a second while an answer streams; the list redraws at most once a second
// (redrawing under the pointer could swallow a click).
function scheduleRender() {
  clearTimeout(renderTimer);
  renderTimer = setTimeout(render, Math.max(0, 1000 - (Date.now() - lastRender)));
}

async function openRow(e) {
  const delBtn = e.target.closest("[data-del-chat]");
  if (delBtn) {
    e.stopPropagation();
    const t = (k, fb) => (typeof I18n !== "undefined" ? I18n.t(k, fb) : fb);
    const sid = Number(delBtn.dataset.delChat);
    if (!(await confirmModal(t("chats.deleteTitle", "Delete chat"), t("chats.delConfirm", "Remove this conversation history?"), t("pod.delete", "Delete")))) return;
    const res = await fetch(`/api/stories/${sid}/chat`, { method: "DELETE" });
    if (Auth.unauth(res)) return;
    if (res.ok) {
      delBtn.closest(".chat-row")?.remove();
      Auth.toast(t("chats.delToast", "Chat deleted."));
      if (typeof Chat.refresh === "function") Chat.refresh();
    }
    return;
  }
  if (e.target.closest("a")) return;
  const row = e.target.closest(".chat-row");
  if (row) Chat.open(Number(row.dataset.id), row.querySelector(".cr-title")?.textContent);
}

listEl.addEventListener("click", openRow);
listEl.addEventListener("keydown", (e) => { if (e.key === "Enter") openRow(e); });
let searchTimer = 0;
searchEl.addEventListener("input", () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(render, 180);
});
document.addEventListener("visibilitychange", () => { if (!document.hidden && loaded) render(); });
markAllBtn.addEventListener("click", () => {
  for (const c of Chat.chatList()) if (c.unread) Chat.markRead(c.story_id);
});

Chat.onUpdate(() => {
  if (!loaded) { loaded = true; render(); return; }
  scheduleRender();
});

window.addEventListener("nc:langchange", () => {
  if (loaded) render();
});

(async function boot() {
  await Auth.init();
  if (!Auth.state.authenticated) location.href = "/";
})();
