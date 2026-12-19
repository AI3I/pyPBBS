"use strict";
// pyPBBS public page: one message list on the left, one panel on the right that
// shows your mailbox overview, the message you opened, compose, conference or profile.

const API = "";          // same origin
let   SESSION = null;    // { token, call, privilege }
let   WS      = null;
let   _msgs   = [];      // everything the API returned (filtered client-side)
let   _filter = "all";
let   _currentMsg = null;
let   _node = {};

// ---------------------------------------------------------------------------
// Init
// ---------------------------------------------------------------------------
document.addEventListener("DOMContentLoaded", async () => {
  applyTheme();
  setupFilters();
  loadNodeInfo();
  const saved = localStorage.getItem("pb_session");
  if (saved) {
    try {
      SESSION = JSON.parse(saved);
      showAuthUI();
      await loadMessages();
      connectWS();
      return;
    } catch (_) {
      localStorage.removeItem("pb_session");
    }
  }
  showGuestUI();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && SESSION && document.getElementById("pane-conf").hidden && document.getElementById("pane-overview").hidden) showOverview();
});

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------
async function login() {
  const call = document.getElementById("login-call").value.trim().toUpperCase();
  const pass = document.getElementById("login-pass").value;
  const err  = document.getElementById("login-error");
  err.classList.add("hidden");
  if (!call) { err.textContent = "Enter your callsign."; err.classList.remove("hidden"); return; }
  try {
    const data = await apiFetch("/api/auth/login", {
      method: "POST", body: JSON.stringify({ call, password: pass }), auth: false,
    });
    SESSION = { token: data.token, call: data.call, privilege: data.privilege };
    localStorage.setItem("pb_session", JSON.stringify(SESSION));
    document.getElementById("login-pass").value = "";
    showAuthUI();
    await loadMessages();
    connectWS();
  } catch (e) {
    err.textContent = e.message || "Login failed.";
    err.classList.remove("hidden");
  }
}

async function logout() {
  if (SESSION) {
    try { await apiFetch("/api/auth/logout", { method: "POST" }); } catch (_) {}
  }
  SESSION = null;
  localStorage.removeItem("pb_session");
  if (WS) { WS.onclose = null; WS.close(); WS = null; }
  setWsStatus(false);
  showGuestUI();
}

function showAuthUI() {
  document.body.classList.add("signed-in");
  document.getElementById("guest-main").hidden = true;
  document.getElementById("mail-main").hidden = false;
  const u = document.getElementById("hdr-user");
  u.hidden = false;
  u.textContent = `Signed in as ${SESSION.call}`;
  document.getElementById("profile-btn").hidden = false;
  document.getElementById("logout-btn").hidden = false;
  showOverview();
}

function showGuestUI() {
  document.body.classList.remove("signed-in");
  document.getElementById("guest-main").hidden = false;
  document.getElementById("mail-main").hidden = true;
  document.getElementById("hdr-user").hidden = true;
  document.getElementById("profile-btn").hidden = true;
  document.getElementById("logout-btn").hidden = true;
  showPane("login");
}

// ---------------------------------------------------------------------------
// Right-hand panel
// ---------------------------------------------------------------------------
function showPane(name) {
  document.querySelectorAll("#detail .pane").forEach(p => { p.hidden = p.id !== "pane-" + name; });
  document.getElementById("detail").scrollTop = 0;
}

function showOverview() {
  _currentMsg = null;
  markSelected();
  if (_confRoom) { showPane("conf"); return; }
  showPane("overview");
  renderOverview();
  loadConfRooms();
}

function showCompose(prefill = {}) {
  _currentMsg = null;
  markSelected();
  document.getElementById("compose-type").value = prefill.type || "P";
  document.getElementById("compose-to").value = prefill.to || "";
  document.getElementById("compose-at").value = prefill.at || "";
  document.getElementById("compose-subject").value = prefill.subject || "";
  if (!prefill.keepBody) document.getElementById("compose-body").value = "";
  showPane("compose");
  document.getElementById(prefill.to ? "compose-body" : "compose-to").focus();
}

// ---------------------------------------------------------------------------
// WebSocket
// ---------------------------------------------------------------------------
function connectWS() {
  if (!SESSION) return;
  const proto = location.protocol === "https:" ? "wss" : "ws";
  WS = new WebSocket(`${proto}://${location.host}/ws?token=${SESSION.token}`);
  WS.onopen = () => setWsStatus(true);
  WS.onclose = () => { setWsStatus(false); WS = null; if (SESSION) setTimeout(connectWS, 5000); };
  WS.onerror = () => setWsStatus(false);
  WS.onmessage = (e) => {
    try {
      const msg = JSON.parse(e.data);
      if (msg.type === "new_message") {
        toast(`New message #${msg.id} for ${msg.to}`, "info");
        loadMessages();
      }
      if (msg.type === "conference_joined")  confOnJoined(msg.room, msg.welcome);
      if (msg.type === "conference_message") confAppend(msg.text);
      if (msg.type === "conference_left")    confOnLeft();
    } catch (_) {}
  };
}

function setWsStatus(online) {
  document.getElementById("live-pill").classList.toggle("dead", !online);
  document.getElementById("live-label").textContent = online ? "LIVE" : "OFFLINE";
}

// ---------------------------------------------------------------------------
// Node info (header, footer, welcome)
// ---------------------------------------------------------------------------
async function loadNodeInfo() {
  try {
    const h = await (await fetch("/api/health")).json();
    _node = h;
    const set = (id, v) => { document.getElementById(id).textContent = v || ""; };
    set("hdr-node", h.node);
    if (h.branding) set("hdr-brand", h.branding);
    document.title = `${h.node ? h.node + " " : ""}${h.branding || "pyPBBS"}`;
    const ports = h.telnet_ports || [];
    set("chip-telnet", ports.length ? `Telnet ${ports.join(" · ")}` : "Telnet off");
    const rf = document.getElementById("chip-rf");
    rf.hidden = !h.rf_enabled;
    rf.textContent = `RF ${h.node || ""}`.trim();
    set("ft-node", h.node);
    set("ft-qth", h.qth && h.qth !== "Unknown" ? h.qth : "");
    set("ft-grid", h.locator);
    set("ft-version", h.version ? `pyPBBS ${h.version}` : "");

    set("welcome-title", h.welcome_title || "Welcome");
    set("welcome-body", h.welcome_body ||
      `${h.node || "This BBS"} is a packet bulletin board: private mail, bulletins, NTS traffic and live conference. Sign in on the right to read and send mail here.`);
    const host = location.hostname;
    const lines = ports.map(p => `Telnet: <code>${escHtml(host)} ${p}</code>`);
    if (h.rf_enabled) lines.push(`Packet radio: connect to <code>${escHtml(h.node)}</code>`);
    lines.push(`Web: sign in on this page with your BBS callsign and password`);
    document.getElementById("connect-list").innerHTML = lines.map(l => `<li>${l}</li>`).join("");
    if (h.motd && h.motd.trim()) {
      set("motd-text", h.motd); set("ov-motd-text", h.motd);
      document.getElementById("motd-wrap").hidden = false;
      document.getElementById("ov-motd").hidden = false;
    }
  } catch (_) {}
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------
const TYPE_WORD = { P: "private", B: "bulletin", T: "NTS" };

function isMine(m) { return SESSION && m.to_call.toUpperCase() === SESSION.call.toUpperCase(); }

function ago(epoch) {
  if (!epoch) return "";
  const s = Math.max(0, Date.now() / 1000 - epoch);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  if (s < 86400 * 7) return `${Math.floor(s / 86400)} d ago`;
  return new Date(epoch * 1000).toLocaleDateString([], { month: "short", day: "numeric" });
}

async function loadMessages() {
  if (!SESSION) return;
  try {
    _msgs = (await apiFetch("/api/messages?limit=500")).sort((a, b) => b.created_at - a.created_at);
    renderMessages();
    if (!document.getElementById("pane-overview").hidden) renderOverview();
  } catch (e) {
    toast("Failed to load messages: " + e.message, "error");
  }
}

function setupFilters() {
  document.querySelectorAll("#msg-filters .chip").forEach(btn => btn.addEventListener("click", () => {
    _filter = btn.dataset.filter;
    document.querySelectorAll("#msg-filters .chip").forEach(b => b.classList.toggle("active", b === btn));
    renderMessages();
  }));
  document.getElementById("msg-search").addEventListener("input", renderMessages);
}

function filteredMessages() {
  const q = document.getElementById("msg-search").value.trim().toLowerCase();
  return _msgs.filter(m => {
    if (_filter === "mine" && !isMine(m)) return false;
    if (_filter === "new" && m.status !== "N") return false;
    if ((_filter === "B" || _filter === "T") && m.type !== _filter) return false;
    if (q && !`${m.subject} ${m.from_call} ${m.to_call} ${m.at_bbs}`.toLowerCase().includes(q)) return false;
    return true;
  });
}

function renderMessages() {
  const list = document.getElementById("msg-list");
  const msgs = filteredMessages();
  document.getElementById("msg-count").textContent =
    `${msgs.length} of ${_msgs.length} message${_msgs.length === 1 ? "" : "s"}`;
  if (!msgs.length) {
    list.innerHTML = `<div class="feed-empty">${_msgs.length ? "No messages match." : "No messages yet."}</div>`;
    return;
  }
  list.innerHTML = msgs.map(m => {
    const to = m.at_bbs ? `${m.to_call}@${m.at_bbs}` : m.to_call;
    const unread = m.status === "N" ? `<span class="unread-dot" title="Not read yet"></span>` : "";
    return `<div class="feed-row msg-row${m.status === "N" ? " unread" : ""}${isMine(m) ? " mine" : ""}" data-id="${m.id}" tabindex="0" role="button">
      ${typeBadge(m.type)}
      <div class="feed-main">
        <div class="feed-line">${unread}<strong>${escHtml(m.subject || "(no subject)")}</strong></div>
        <div class="feed-comment"><span class="call">${escHtml(m.from_call)}</span> → <span class="call">${escHtml(to)}</span> · ${TYPE_WORD[m.type] || m.type} #${m.id}</div>
      </div>
      <div class="feed-meta"><span title="${escHtml(new Date(m.created_at * 1000).toLocaleString())}">${ago(m.created_at)}</span></div>
    </div>`;
  }).join("");
  list.querySelectorAll(".msg-row").forEach(row => {
    row.onclick = () => readMessage(Number(row.dataset.id));
    row.onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); readMessage(Number(row.dataset.id)); } };
  });
  markSelected();
}

function markSelected() {
  document.querySelectorAll(".msg-row").forEach(r =>
    r.classList.toggle("selected", !!_currentMsg && Number(r.dataset.id) === _currentMsg.id));
}

function ovBlock(label, value, sub, title) {
  return `<div class="ov-block" title="${escHtml(title || [label, value, sub].filter(Boolean).join(" · "))}">
    <span class="ov-label">${escHtml(label)}</span><span class="ov-value">${escHtml(String(value))}</span>
    <span class="ov-sub">${escHtml(sub || "")}</span></div>`;
}

function renderOverview() {
  const mine = _msgs.filter(m => m.type === "P" && isMine(m));
  const newMine = mine.filter(m => m.status === "N");
  const bulls = _msgs.filter(m => m.type === "B");
  const nts = _msgs.filter(m => m.type === "T");
  const sent = _msgs.filter(m => SESSION && m.from_call.toUpperCase() === SESSION.call.toUpperCase());
  const newest = _msgs[0];
  const newestMine = newMine[0];
  document.getElementById("ov-grid").innerHTML = [
    ovBlock("New for you", newMine.length, newestMine ? `latest from ${newestMine.from_call}` : "nothing unread"),
    ovBlock("Your mail", mine.length, "private messages to you"),
    ovBlock("You sent", sent.length, "messages from you"),
    ovBlock("Bulletins", bulls.length, `${bulls.filter(m => m.status === "N").length} unread`),
    ovBlock("NTS traffic", nts.length, `${nts.filter(m => m.status === "N").length} not yet delivered`),
    ovBlock("Newest", newest ? ago(newest.created_at) : "–", newest ? `${newest.from_call}: ${newest.subject}` : "no messages"),
  ].join("");
}

async function readMessage(id) {
  try {
    const msg = await apiFetch(`/api/messages/${id}`);
    _currentMsg = msg;
    document.getElementById("read-type").innerHTML = typeBadge(msg.type);
    document.getElementById("read-subject").textContent = msg.subject || "(no subject)";
    const to = msg.at_bbs ? `${msg.to_call} @ ${msg.at_bbs}` : msg.to_call;
    document.getElementById("read-line").innerHTML =
      `From <span class="call">${escHtml(msg.from_call)}</span> to <span class="call">${escHtml(to)}</span> · ${escHtml(new Date(msg.created_at * 1000).toLocaleString())}`;
    document.getElementById("read-body").textContent = msg.body || "";
    const f = [
      ["Message", `${TYPE_WORD[msg.type] || msg.type} #${msg.id}`],
      ["BID", msg.bid],
      ["Size", `${msg.size} bytes`],
      ["Route", msg.forward_path],
      ["Read by", msg.read_by ? `${msg.read_by}${msg.read_at ? " · " + new Date(msg.read_at * 1000).toLocaleString() : ""}` : ""],
      ["Expires", msg.expires_at ? new Date(msg.expires_at * 1000).toLocaleDateString() : ""],
    ].filter(([, v]) => v);
    document.getElementById("read-fields").innerHTML = f.map(([k, v]) => `<dt>${k}</dt><dd>${escHtml(v)}</dd>`).join("");
    const canKill = msg.from_call === SESSION.call || msg.to_call === SESSION.call || SESSION.privilege === "sysop";
    document.getElementById("read-kill-btn").hidden = !canKill;
    showPane("read");
    const m = _msgs.find(x => x.id === id);
    if (m && m.status === "N" && msg.type === "P" && isMine(msg)) { m.status = "Y"; renderMessages(); }
    markSelected();
  } catch (e) {
    toast("Failed to read message: " + e.message, "error");
  }
}

async function killCurrentMsg() {
  if (!_currentMsg) return;
  const id = _currentMsg.id;
  if (!confirm(`Kill message #${id}? It will be removed from the BBS.`)) return;
  try {
    await apiFetch(`/api/messages/${id}`, { method: "DELETE" });
    toast(`Message #${id} killed.`, "success");
    _msgs = _msgs.filter(m => m.id !== id);
    renderMessages();
    showOverview();
  } catch (e) {
    toast("Kill failed: " + e.message, "error");
  }
}

function replyToMsg() {
  if (!_currentMsg) return;
  const m = _currentMsg;
  const s = (m.subject || "").trim();
  const quoted = (m.body || "").split("\n").map(l => "> " + l).join("\n");
  document.getElementById("compose-body").value = `\n\n${m.from_call} wrote:\n${quoted}`;
  showCompose({ type: "P", to: m.from_call, subject: /^re:/i.test(s) ? s : `Re: ${s}`, keepBody: true });
  const body = document.getElementById("compose-body");
  body.setSelectionRange(0, 0);
}

async function sendMessage() {
  const to      = document.getElementById("compose-to").value.trim().toUpperCase();
  const at_bbs  = document.getElementById("compose-at").value.trim().toUpperCase();
  const subject = document.getElementById("compose-subject").value.trim();
  const body    = document.getElementById("compose-body").value;
  const type    = document.getElementById("compose-type").value;
  if (!to || !subject) { toast("To and Subject are required.", "error"); return; }
  try {
    const r = await apiFetch("/api/messages", {
      method: "POST", body: JSON.stringify({ to, at_bbs, subject, body, type }),
    });
    toast(`Message #${r.id} sent.`, "success");
    document.getElementById("compose-body").value = "";
    await loadMessages();
    showOverview();
  } catch (e) {
    toast("Send failed: " + e.message, "error");
  }
}

// ---------------------------------------------------------------------------
// White Pages (inline in the overview)
// ---------------------------------------------------------------------------
async function wpLookup() {
  const call = document.getElementById("wp-search").value.trim().toUpperCase();
  const div = document.getElementById("wp-result");
  if (!call) { div.textContent = ""; return; }
  try {
    const r = await apiFetch(`/api/wp?call=${encodeURIComponent(call)}`);
    const updated = r.updated_at ? new Date(r.updated_at * 1000).toLocaleDateString() : "";
    div.innerHTML = `<span class="call">${escHtml(r.call)}</span>${r.name ? " · " + escHtml(r.name) : ""}
      ${r.home_bbs ? ` · home BBS <span class="call">${escHtml(r.home_bbs)}</span>` : ""}
      <div class="ov-sub">${[r.source_bbs ? "learned from " + escHtml(r.source_bbs) : "", updated ? "updated " + updated : ""].filter(Boolean).join(" · ")}</div>
      <button class="detail-back wp-write">Write to ${escHtml(r.call)} →</button>`;
    div.querySelector(".wp-write").onclick = () => showCompose({ to: r.call, at: r.home_bbs || "" });
  } catch (e) {
    div.innerHTML = `<span class="dim">${escHtml(e.message === "HTTP 404" ? `${call} is not in the White Pages.` : e.message)}</span>`;
  }
}

// ---------------------------------------------------------------------------
// Profile
// ---------------------------------------------------------------------------
async function showProfile() {
  if (!SESSION) return;
  _currentMsg = null; markSelected();
  showPane("profile");
  const dl = document.getElementById("profile-fields");
  dl.innerHTML = `<dt>Loading…</dt><dd></dd>`;
  try {
    const u = await apiFetch(`/api/users/${SESSION.call}`);
    const when = t => t ? new Date(t * 1000).toLocaleString() : "never";
    const rows = [
      ["Callsign", u.call], ["Name", u.display_name], ["Privilege", u.privilege || "user"],
      ["Home BBS", u.home_bbs], ["City", u.city], ["Locator", u.locator],
      ["Last login", `${when(u.last_login_at)}${u.last_login_peer ? " from " + u.last_login_peer : ""}`],
      ["Last seen", when(u.last_seen)],
    ].filter(([, v]) => v);
    dl.innerHTML = rows.map(([k, v]) => `<dt>${k}</dt><dd>${escHtml(v)}</dd>`).join("");
  } catch (e) {
    dl.innerHTML = `<dt>Error</dt><dd>${escHtml(e.message)}</dd>`;
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
async function apiFetch(url, opts = {}) {
  const headers = { "content-type": "application/json" };
  if (opts.auth !== false && SESSION?.token) {
    headers["authorization"] = "Bearer " + SESSION.token;
  }
  const resp = await fetch(API + url, {
    method:  opts.method || "GET",
    headers: { ...headers, ...(opts.headers || {}) },
    body:    opts.body,
  });
  if (resp.status === 401 || resp.status === 403) {
    if (opts.auth !== false) { logout(); }
    const err = await resp.json().catch(() => ({}));
    throw new Error(err.error || `HTTP ${resp.status}`);
  }
  if (!resp.ok) {
    const err = await resp.json().catch(() => ({}));
    throw new Error(err.error || `HTTP ${resp.status}`);
  }
  if (resp.status === 204) return null;
  return resp.json();
}

function typeBadge(t) {
  const labels = { P:"P", B:"B", T:"T" };
  return `<span class="badge badge-${t}">${labels[t]||t}</span>`;
}
function statusBadge(s) {
  return `<span class="badge badge-${s}">${s}</span>`;
}
function escHtml(s) {
  return String(s)
    .replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;")
    .replace(/"/g,"&quot;");
}

let _toastTimer = {};
function toast(msg, type = "info") {
  const area = document.getElementById("toast-area");
  const el   = document.createElement("div");
  el.className = "toast " + (type === "error" ? "error" : type === "success" ? "success" : "");
  el.textContent = msg;
  area.appendChild(el);
  setTimeout(() => el.remove(), 4000);
}

// ---------------------------------------------------------------------------
// Conference (rooms listed in the overview; the chat takes over the panel)
// ---------------------------------------------------------------------------
let _confRoom = null;

async function loadConfRooms() {
  const el = document.getElementById("conf-rooms");
  if (!el || !SESSION) return;
  try {
    const data = await apiFetch("/api/conference");
    if (!data || !data.available) { el.innerHTML = `<span class="dim">Conference is not available on this BBS.</span>`; return; }
    const rooms = Object.entries(data.rooms).sort();
    el.innerHTML = rooms.length
      ? rooms.map(([name, r]) => `<button class="conf-room" data-room="${escHtml(name)}" title="Join ${escHtml(name)}"><strong>${escHtml(name)}</strong> <span class="dim">${r.members.map(escHtml).join(", ")}</span></button>`).join("")
      : `<span class="dim">Nobody is chatting right now. Join CONF to start.</span>`;
    el.querySelectorAll("[data-room]").forEach(b => b.onclick = () => {
      document.getElementById("conf-room").value = b.dataset.room;
      confJoin();
    });
  } catch (_) { el.textContent = ""; }
}

function confJoin() {
  if (!WS || WS.readyState !== WebSocket.OPEN) { toast("Live connection is down; try again in a moment.", "error"); return; }
  const room = document.getElementById("conf-room").value.trim().toUpperCase() || "CONF";
  WS.send(JSON.stringify({ type: "conference_join", room }));
}

function confLeave() {
  if (WS && WS.readyState === WebSocket.OPEN) WS.send(JSON.stringify({ type: "conference_leave" }));
  else confOnLeft();
}

function confSend() {
  const input = document.getElementById("conf-input");
  const text  = input.value.trim();
  if (!text || !WS || WS.readyState !== WebSocket.OPEN) return;
  input.value = "";
  const upper = text.toUpperCase();
  if (upper === "/X" || upper === "/Q" || upper === "/EXIT") { confLeave(); return; }
  if (upper.startsWith("/J ") || upper.startsWith("/JOIN ")) {
    const room = text.split(/\s+/, 2)[1] || "";
    if (room) { confLeave(); setTimeout(() => { document.getElementById("conf-room").value = room; confJoin(); }, 100); }
    return;
  }
  WS.send(JSON.stringify({ type: "conference_message", text }));
}

function confOnJoined(room, welcome) {
  _confRoom = room;
  _currentMsg = null; markSelected();
  document.getElementById("conf-room-label").textContent = `Conference · ${room}`;
  document.getElementById("conf-log").textContent = "";
  showPane("conf");
  if (welcome) confAppend(welcome);
  document.getElementById("conf-input").focus();
}

function confOnLeft() {
  _confRoom = null;
  showOverview();
}

function confAppend(text) {
  const log  = document.getElementById("conf-log");
  const line = document.createElement("div");
  if (text.startsWith("***")) line.className = "conf-sys";
  line.textContent = text;
  log.appendChild(line);
  log.scrollTop = log.scrollHeight;
}

function toggleTheme() {
  const html  = document.documentElement;
  const theme = html.getAttribute("data-theme") === "dark" ? "light" : "dark";
  html.setAttribute("data-theme", theme);
  localStorage.setItem("pb_theme", theme);
}
function applyTheme() {
  const saved = localStorage.getItem("pb_theme");
  if (saved) document.documentElement.setAttribute("data-theme", saved);
}
