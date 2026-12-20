"use strict";
// pyPBBS system operator console

// "/sysop" behind nginx, "" when the console is opened on its own port.
const API = window.location.pathname.startsWith("/sysop") ? "/sysop" : "";
let SESSION = null;
let WS      = null;
let _msgs   = [];
let _cfg    = {};
let _currentMsgId = null;

// ---------------------------------------------------------------------------
// Init
// ---------------------------------------------------------------------------
document.addEventListener("DOMContentLoaded", async () => {
  applyTheme();
  applyTooltips();
  fetch(API + "/api/health").then(r => r.json()).then(h => { _version = h.version || ""; updateStatusLine(); }).catch(() => {});
  const saved = localStorage.getItem("pb_sysop_session");
  if (saved) {
    try {
      SESSION = JSON.parse(saved);
      if (SESSION.privilege !== "sysop") { SESSION = null; throw new Error(); }
      showAuthUI();
      await loadDashboard();
      showView("dashboard");
      connectWS();
      return;
    } catch (_) {
      localStorage.removeItem("pb_sysop_session");
    }
  }
});

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------
async function login() {
  const call   = document.getElementById("login-call").value.trim().toUpperCase();
  const pass   = document.getElementById("login-pass").value;
  const errEl  = document.getElementById("login-error");
  const statEl = document.getElementById("login-status");
  errEl.classList.add("hidden");
  if (!call) { errEl.textContent = "Enter callsign."; errEl.classList.remove("hidden"); return; }
  statEl.textContent = "Signing in…";
  try {
    const data = await apiFetch("/api/auth/login", {
      method: "POST", body: JSON.stringify({ call, password: pass }), auth: false,
    });
    if (data.privilege !== "sysop") throw new Error("System Operator privilege required.");
    SESSION = { token: data.token, call: data.call, privilege: data.privilege };
    localStorage.setItem("pb_sysop_session", JSON.stringify(SESSION));
    statEl.textContent = "Awaiting System Operator login.";
    showAuthUI();
    await loadDashboard();
    showView("dashboard");
    connectWS();
  } catch (e) {
    statEl.textContent = "Awaiting System Operator login.";
    errEl.textContent = e.message || "Login failed.";
    errEl.classList.remove("hidden");
  }
}

function logout() {
  if (SESSION) apiFetch("/api/auth/logout", { method: "POST" }).catch(() => {});
  SESSION = null;
  localStorage.removeItem("pb_sysop_session");
  if (WS) { WS.close(); WS = null; }
  document.getElementById("nav-links").style.display = "none";
  document.getElementById("reload-btn").style.display = "none";
  document.getElementById("logout-btn").style.display = "none";
  updateStatusLine();
  if (_sidebarTimer) { clearInterval(_sidebarTimer); _sidebarTimer = null; }
  showView("login");
}

function showAuthUI() {
  document.getElementById("nav-links").style.display = "";
  refreshSidebar();
  if (!_sidebarTimer) _sidebarTimer = setInterval(refreshSidebar, 30000);
  document.getElementById("reload-btn").style.display = "";
  document.getElementById("logout-btn").style.display = "";
  updateStatusLine();
}

// ---------------------------------------------------------------------------
// WebSocket
// ---------------------------------------------------------------------------
function connectWS() {
  if (!SESSION) return;
  const proto = location.protocol === "https:" ? "wss" : "ws";
  WS = new WebSocket(`${proto}://${location.host}${API}/ws?token=${SESSION.token}`);
  WS.onopen  = () => setWsStatus(true);
  WS.onclose = () => { setWsStatus(false); WS = null; setTimeout(connectWS, 5000); };
  WS.onmessage = (e) => {
    try {
      const msg = JSON.parse(e.data);
      if (msg.type === "new_message") {
        toast(`New message #${msg.id} → ${msg.to}`, "info");
        if (document.getElementById("view-messages").classList.contains("active")) loadMessages();
        if (document.getElementById("view-dashboard").classList.contains("active")) loadDashboard();
      }
      if (msg.type === "conference_update") {
        if (document.getElementById("view-conference").classList.contains("active")) loadConference();
      }
    } catch (_) {}
  };
}

function setWsStatus(on) {
  _wsOn = on;
  updateStatusLine();
}

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------
function showView(name) {
  document.querySelectorAll(".view").forEach(v => v.classList.remove("active"));
  document.querySelectorAll(".sidebar-nav button").forEach(b => b.classList.remove("active"));
  document.getElementById("view-" + name).classList.add("active");
  const nb = document.getElementById("nav-" + name);
  if (nb) nb.classList.add("active");
  const loaders = {
    dashboard: loadDashboard, messages: loadMessages,
    users: loadUsers, neighbors: loadNeighbors, services: loadServices, config: loadConfig,
    conference: loadConference, sa818: loadSa818,
  };
  if (loaders[name]) loaders[name]();
}

// ---------------------------------------------------------------------------
// Sidebar
// ---------------------------------------------------------------------------
let _sidebarTimer = null;
let _wsOn = false;
let _version = "";

function updateStatusLine() {
  const el = document.getElementById("who");
  if (!SESSION) {
    el.textContent = "Awaiting System Operator login.";
    el.classList.remove("warn");
    return;
  }
  el.textContent = `Signed in as ${SESSION.call} · live updates ${_wsOn ? "on" : "reconnecting"}${_version ? ` · v${_version}` : ""}`;
  el.classList.toggle("warn", !_wsOn);
}

function refreshConsole() {
  refreshSidebar();
  const active = document.querySelector(".view.active");
  if (active) showView(active.id.replace("view-", ""));
}

function renderSidebarStats(s) {
  const m = s.messages || {};
  document.getElementById("sidebar-node-call").textContent = s.node || "-";
  document.getElementById("side-msgs").textContent = m.total ?? "-";
  document.getElementById("side-new").textContent = (m.new_private || 0) + (m.new_bulletin || 0) + (m.new_nts || 0);
  document.getElementById("side-users").textContent = s.users ?? "-";
  document.getElementById("side-nbrs").textContent = (s.neighbors || []).length;
  document.getElementById("side-version").textContent = s.version ? `pyPBBS ${s.version}` : "-";
  _version = s.version || _version;
  updateStatusLine();
}

async function refreshSidebar() {
  if (!SESSION) return;
  try { renderSidebarStats(await apiFetch("/api/stats")); } catch (_) {}
}

// ---------------------------------------------------------------------------
// Dashboard
// ---------------------------------------------------------------------------
// ---- Dashboard -----------------------------------------------------------
// One activity feed (messages + logins) on the left; on the right, only what the
// sidebar does not already show: what needs attention, waiting traffic by type,
// service state and forwarding partner health.
let _dashFilter = "all";
let _dashItems = [];

function ago(epoch) {
  if (!epoch) return "never";
  const s = Math.max(0, Date.now() / 1000 - epoch);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  if (s < 86400 * 7) return `${Math.floor(s / 86400)} d ago`;
  return new Date(epoch * 1000).toLocaleDateString("en-US", {month: "short", day: "numeric"});
}

function fullTime(epoch) {
  return epoch ? new Date(epoch * 1000).toLocaleString() : "";
}

function peerLabel(peer) {
  if (!peer) return "";
  return /^[\d.:\[\]a-f]+$/i.test(peer) && /[.:]/.test(peer) ? `telnet from ${peer}` : `RF as ${peer}`;
}

const TYPE_WORD = {P: "private", B: "bulletin", T: "NTS"};

function dashOpenMessages(type, status) {
  document.getElementById("msg-type").value = type || "";
  document.getElementById("msg-status").value = status || (type ? "N" : "");
  showView("messages");
}

function setText(id, value) {
  const node = document.getElementById(id);
  if (node) node.textContent = value;
}

function renderDashFeed() {
  const list = document.getElementById("dash-feed");
  const items = _dashItems.filter(i => _dashFilter === "all" || i.kind === _dashFilter);
  if (!items.length) { list.innerHTML = `<li class="empty-state">Nothing yet.</li>`; return; }
  list.innerHTML = items.map(i => {
    if (i.kind === "login") {
      return `<li class="dash-row login" title="${escHtml(fullTime(i.at))}">
        <span class="dash-ico" aria-hidden="true">→</span>
        <div class="dash-main"><span class="call">${escHtml(i.call)}</span> logged in <span class="dim">${escHtml(peerLabel(i.peer))}</span></div>
        <span class="dash-when">${ago(i.at)}</span></li>`;
    }
    const m = i.msg;
    const to = m.at_bbs ? `${m.to_call}@${m.at_bbs}` : m.to_call;
    const held = m.status === "H" ? ` <span class="badge badge-H">held</span>` : "";
    return `<li class="dash-row msg" onclick="showView('messages');setTimeout(()=>readMessage(${m.id}),300)" title="Open message #${m.id} · ${escHtml(fullTime(i.at))}">
      ${typeBadge(m.type)}
      <div class="dash-main"><span class="subj">${escHtml(m.subject || "(no subject)")}</span>${held}
        <div class="dim"><span class="call">${escHtml(m.from_call)}</span> → <span class="call">${escHtml(to)}</span> · ${TYPE_WORD[m.type] || m.type} #${m.id}</div></div>
      <span class="dash-when">${ago(i.at)}</span></li>`;
  }).join("");
}

async function loadDashboard() {
  if (!SESSION) return;
  try {
    const [s, svc] = await Promise.all([
      apiFetch("/api/stats"),
      apiFetch("/api/sysop/status").catch(() => null),
    ]);
    const m = s.messages;
    renderSidebarStats(s);
    setText("s-new-p", m.new_private);
    setText("s-new-b", m.new_bulletin);
    setText("s-new-t", m.new_nts);
    setText("s-held", m.held || 0);
    setText("dash-total", `${m.total} stored · ${s.wp_entries} white pages`);

    // Feed: messages and logins merged, newest first.
    _dashItems = [
      ...(s.recent_messages || []).map(msg => ({kind: "msg", at: msg.created_at, msg})),
      ...(s.recent_logins || []).map(u => ({kind: "login", at: u.last_login, call: u.call, peer: u.peer})),
    ].sort((a, b) => b.at - a.at).slice(0, 30);
    renderDashFeed();

    // Services
    const svcList = document.getElementById("dash-services");
    if (svc) {
      const on = v => v ? "on" : "off";
      const rows = [
        ["BBS core", svc.core_running ? "running" : "stopped", svc.core_running ? "ok" : "bad"],
        ["Radio", svc.radio === "disabled" ? "off" : svc.radio.replace(/^kiss_/, "KISS ").replace("serial", "serial").replace("tcp", "TCP"), svc.radio === "disabled" ? "off" : "ok"],
        ["Forwarding", on(svc.forward), svc.forward ? "ok" : "off"],
        ["Beacon", on(svc.beacon), svc.beacon ? "ok" : "off"],
        ["Public page", on(svc.public), svc.public ? "ok" : "off"],
        ["PACTOR", on(svc.pactor), svc.pactor ? "ok" : "off"],
      ];
      svcList.innerHTML = rows.map(([n, v, c]) => `<li><span>${n}</span><b class="st-${c}">${escHtml(v)}</b></li>`).join("");
    } else {
      svcList.innerHTML = `<li class="dim">Service state needs a SysOp session.</li>`;
    }

    // Forwarding partners
    const nbrs = s.neighbors || [];
    document.getElementById("dash-nbrs").innerHTML = nbrs.length ? nbrs.map(n => {
      const state = !n.enabled ? ["off", "disabled"] : n.active ? ["ok", "connected"] : n.last_error ? ["bad", "failing"] : ["idle", "idle"];
      const last = n.last_success ? `last good ${ago(n.last_success)}` : n.last_connect ? `tried ${ago(n.last_connect)}` : "never connected";
      return `<li title="${escHtml(n.last_error || "")}"><div><span class="call">${escHtml(n.call)}</span> <b class="st-${state[0]}">${state[1]}</b>
        <div class="dim">${last} · ${n.msgs_sent} sent · ${n.msgs_received} received</div>
        ${n.last_error ? `<div class="err">${escHtml(n.last_error)}</div>` : ""}</div></li>`;
    }).join("") : `<li class="dim">No forwarding partners configured.</li>`;

    // Needs attention: only things a SysOp should act on.
    const attn = [];
    if (svc && !svc.core_running) attn.push(["bad", "The BBS core is stopped. Telnet and RF users cannot connect.", "services"]);
    if (m.held) attn.push(["warn", `${m.held} held message${m.held === 1 ? "" : "s"} waiting for review.`, "held"]);
    if (m.new_nts) attn.push(["warn", `${m.new_nts} NTS message${m.new_nts === 1 ? "" : "s"} not yet delivered.`, "nts"]);
    for (const n of nbrs.filter(n => n.enabled && n.last_error)) attn.push(["bad", `Forwarding to ${n.call} is failing: ${n.last_error}`, "neighbors"]);
    if (svc && svc.forward && nbrs.length && !nbrs.some(n => n.enabled)) attn.push(["warn", "Forwarding is on but every partner is disabled.", "neighbors"]);
    const attnEl = document.getElementById("dash-attention");
    attnEl.innerHTML = attn.length
      ? attn.map(([lvl, text, go]) => `<li class="attn-${lvl}" data-go="${go}">${escHtml(text)}</li>`).join("")
      : `<li class="attn-ok">Nothing needs you right now.</li>`;
    attnEl.querySelectorAll("[data-go]").forEach(li => li.onclick = () => {
      const go = li.dataset.go;
      if (go === "held") dashOpenMessages("", "H");
      else if (go === "nts") dashOpenMessages("T");
      else showView(go);
    });
  } catch (e) { toast("Dashboard load failed: " + e.message, "error"); }
}

document.addEventListener("DOMContentLoaded", () => {
  document.querySelectorAll("#dash-filter .chip").forEach(btn => btn.addEventListener("click", () => {
    _dashFilter = btn.dataset.f;
    document.querySelectorAll("#dash-filter .chip").forEach(b => b.classList.toggle("active", b === btn));
    renderDashFeed();
  }));
});

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------
async function loadMessages() {
  if (!SESSION) return;
  const type   = document.getElementById("msg-type")?.value   || "";
  const status = document.getElementById("msg-status")?.value || "";
  let url = `/api/messages?limit=300`;
  if (type)   url += `&type=${type}`;
  if (status) url += `&status=${status}`;
  try {
    _msgs = await apiFetch(url);
    filterMessages();
  } catch (e) { toast(e.message, "error"); }
}

function showHeldMessages() {
  document.getElementById("msg-status").value = "H";
  loadMessages();
}

function filterMessages() {
  const q = document.getElementById("msg-search").value.toLowerCase();
  renderMessages(q ? _msgs.filter(m =>
    m.subject.toLowerCase().includes(q) || m.from_call.toLowerCase().includes(q) ||
    m.to_call.toLowerCase().includes(q)) : _msgs);
}

function renderMessages(msgs) {
  const tbody = document.getElementById("msg-tbody");
  if (!msgs.length) {
    const held = document.getElementById("msg-status").value === "H";
    const searched = document.getElementById("msg-search").value.trim();
    const empty = searched ? "No matching messages." : held
      ? "No held messages. Use Hold on a new or read message to put it here."
      : "No messages in this view. Choose another status or compose a message.";
    tbody.innerHTML = `<tr><td colspan="9" class="empty-state">${empty}</td></tr>`;
    return;
  }
  tbody.innerHTML = msgs.map(m => {
    const date = new Date(m.created_at*1000).toLocaleDateString("en-US",{month:"short",day:"numeric"});
    const subj = escHtml(m.subject.length>40 ? m.subject.slice(0,40)+"…" : m.subject);
    const heldBtn = m.status === "H"
      ? `<button class="btn btn-success btn-sm" onclick="releaseMsg(${m.id})">Release</button>`
      : ["N", "Y"].includes(m.status)
        ? `<button class="btn btn-ghost btn-sm" onclick="holdMsg(${m.id})">Hold</button>`
        : "";
    const killBtn = m.status === "K" ? "" : `<button class="btn btn-danger btn-sm" onclick="killMsg(${m.id})">Kill</button>`;
    return `<tr onclick="readMessage(${m.id})" style="cursor:pointer">
      <td class="mono">${m.id}</td>
      <td>${typeBadge(m.type)}</td>
      <td>${statusBadge(m.status)}</td>
      <td style="white-space:nowrap" onclick="event.stopPropagation()">
        ${heldBtn} ${killBtn}
      </td>
      <td class="call">${escHtml(m.to_call)}</td>
      <td class="call">${escHtml(m.from_call)}</td>
      <td class="dim">${date}</td>
      <td>${subj}</td>
      <td class="dim mono">${m.size}</td>
    </tr>`;
  }).join("");
}

async function readMessage(id) {
  try {
    const msg = await apiFetch(`/api/messages/${id}`);
    _currentMsgId = id;
    document.getElementById("read-title").textContent = `Message #${id}`;
    const d = new Date(msg.created_at * 1000).toUTCString();
    let editNote = "";
    if (msg.edited_by) {
      const ed = msg.edited_at ? new Date(msg.edited_at * 1000).toUTCString() : "?";
      editNote = `<br><em style="color:var(--warn)">Edited by ${escHtml(msg.edited_by)} on ${ed}</em>`;
    }
    document.getElementById("read-header").innerHTML =
      `<strong>From   :</strong> ${escHtml(msg.from_call)}<br>` +
      `<strong>To     :</strong> ${escHtml(msg.to_call)}` +
        (msg.at_bbs ? ` @ ${escHtml(msg.at_bbs)}` : "") + `<br>` +
      `<strong>Date   :</strong> ${d}<br>` +
      `<strong>Subject:</strong> ${escHtml(msg.subject)}<br>` +
      `<strong>BID    :</strong> ${escHtml(msg.bid)}&nbsp;&nbsp;` +
      `<strong>Size   :</strong> ${msg.size} bytes&nbsp;&nbsp;` +
      `<strong>Status :</strong> ${escHtml(msg.status)}` +
      editNote;
    const preview = msg.route_preview;
    const routeLines = preview?.neighbors?.map(n => `${n.call}: ${n.delivered ? "delivered" : "pending"}`) || [];
    document.getElementById("read-route").textContent = preview
      ? `Forwarding: ${preview.reason}${routeLines.length ? "\n" + routeLines.join(" · ") : ""}`
      : "";
    document.getElementById("read-body").textContent = msg.body;
    // Pre-populate edit form fields
    document.getElementById("edit-subject").value = msg.subject;
    document.getElementById("edit-body").value = msg.body;
    document.getElementById("msg-edit-form").style.display = "none";
    document.getElementById("msg-read-card").style.display = "";
    document.getElementById("msg-read-card").scrollIntoView({ behavior: "smooth" });
    document.getElementById("read-kill-btn").style.display = msg.status === "K" ? "none" : "";
    const holdBtn = document.getElementById("read-hold-btn");
    holdBtn.style.display = ["N", "Y", "H"].includes(msg.status) ? "" : "none";
    holdBtn.textContent = msg.status === "H" ? "Release" : "Hold";
    holdBtn.dataset.action = msg.status === "H" ? "release" : "hold";
  } catch (e) { toast("Failed to load message: " + e.message, "error"); }
}

function closeMsgRead() {
  document.getElementById("msg-read-card").style.display = "none";
  document.getElementById("msg-edit-form").style.display = "none";
  _currentMsgId = null;
}

function toggleMsgEdit() {
  const form = document.getElementById("msg-edit-form");
  const body = document.getElementById("read-body");
  const visible = form.style.display !== "none";
  form.style.display = visible ? "none" : "";
  body.style.display = visible ? "" : "none";
  if (!visible) document.getElementById("edit-subject").focus();
}

async function saveEditMsg() {
  if (!_currentMsgId) return;
  const subject = document.getElementById("edit-subject").value.trim();
  const body    = document.getElementById("edit-body").value;
  if (!subject) { toast("Subject is required.", "error"); return; }
  try {
    await apiFetch(`/api/messages/${_currentMsgId}`, {
      method: "PUT", body: JSON.stringify({ subject, body }),
    });
    toast("Message updated.", "success");
    await readMessage(_currentMsgId);  // reload to show edit note
    document.getElementById("msg-edit-form").style.display = "none";
    document.getElementById("read-body").style.display = "";
    loadMessages();
  } catch (e) { toast("Edit failed: " + e.message, "error"); }
}

function replyToMsg() {
  const hdr = document.getElementById("read-header").innerText;
  const fromM = hdr.match(/From\s*:\s*(\S+)/);
  const subjM = hdr.match(/Subject\s*:\s*(.+)/);
  if (fromM) document.getElementById("cmp-to").value = fromM[1].trim();
  if (subjM) {
    const s = subjM[1].trim();
    document.getElementById("cmp-subject").value = s.startsWith("Re:") ? s : "Re: " + s;
  }
  document.getElementById("cmp-type").value = "P";
  closeMsgRead();
  document.getElementById("msg-compose-card").style.display = "";
  document.getElementById("cmp-to").focus();
}

async function killCurrentMsg() {
  if (!_currentMsgId || !confirm(`Kill message #${_currentMsgId}?`)) return;
  await killMsg(_currentMsgId);
  closeMsgRead();
}

function toggleMsgCompose() {
  const card = document.getElementById("msg-compose-card");
  const visible = card.style.display !== "none";
  card.style.display = visible ? "none" : "";
  if (!visible) document.getElementById("cmp-to").focus();
}

async function sendMessage() {
  const to      = document.getElementById("cmp-to").value.trim().toUpperCase();
  const at_bbs  = document.getElementById("cmp-at").value.trim().toUpperCase();
  const subject = document.getElementById("cmp-subject").value.trim();
  const body    = document.getElementById("cmp-body").value;
  const type    = document.getElementById("cmp-type").value;
  if (!to || !subject) { toast("To and Subject are required.", "error"); return; }
  try {
    const r = await apiFetch("/api/messages", {
      method: "POST", body: JSON.stringify({ to, at_bbs, subject, body, type }),
    });
    toast(`Message #${r.id} sent.`, "success");
    document.getElementById("cmp-to").value = "";
    document.getElementById("cmp-at").value = "";
    document.getElementById("cmp-subject").value = "";
    document.getElementById("cmp-body").value = "";
    toggleMsgCompose();
    loadMessages();
  } catch (e) { toast("Send failed: " + e.message, "error"); }
}

async function holdMsg(id) {
  try {
    await apiFetch(`/api/messages/${id}/hold`, { method: "POST" });
    toast(`Message #${id} held.`, "success");
    await loadMessages();
    if (_currentMsgId === id) await readMessage(id);
  } catch (e) { toast(e.message, "error"); }
}

async function releaseMsg(id) {
  try {
    await apiFetch(`/api/messages/${id}/release`, { method: "POST" });
    toast(`Message #${id} released.`, "success");
    await loadMessages();
    if (_currentMsgId === id) await readMessage(id);
  } catch (e) { toast(e.message, "error"); }
}

async function toggleCurrentHold() {
  if (!_currentMsgId) return;
  const action = document.getElementById("read-hold-btn").dataset.action;
  if (action === "release") await releaseMsg(_currentMsgId);
  else await holdMsg(_currentMsgId);
}

async function killMsg(id) {
  if (!confirm(`Kill message #${id}?`)) return;
  try {
    await apiFetch(`/api/messages/${id}`, { method: "DELETE" });
    toast(`Message #${id} killed.`, "success");
    _msgs = _msgs.filter(m => m.id !== id);
    renderMessages(_msgs);
  } catch (e) { toast(e.message, "error"); }
}

// ---------------------------------------------------------------------------
// Users
// ---------------------------------------------------------------------------
async function loadUsers() {
  if (!SESSION) return;
  const search = document.getElementById("user-search")?.value || "";
  const priv   = document.getElementById("user-priv")?.value   || "";
  let url = `/api/users?limit=500`;
  if (search) url += `&search=${encodeURIComponent(search)}`;
  if (priv)   url += `&privilege=${encodeURIComponent(priv)}`;
  try {
    const users = await apiFetch(url);
    renderUsers(users);
  } catch (e) { toast(e.message, "error"); }
}

function renderUsers(users) {
  const tbody = document.getElementById("user-tbody");
  if (!users.length) {
    tbody.innerHTML = `<tr><td colspan="7" class="empty-state">No users found.</td></tr>`;
    return;
  }
  tbody.innerHTML = users.map(u => {
    const ll   = u.last_login_at ? new Date(u.last_login_at*1000).toLocaleDateString() : "never";
    const priv = u.privilege || "";
    const call = escHtml(u.call);
    const privSelect = `<select style="width:auto;padding:3px 28px 3px 8px;font-size:var(--text-xs);border-radius:6px"
        onchange="setPrivilege('${call}',this.value)">
      <option value="sysop" ${priv==="sysop"?"selected":""}>System Operator</option>
      <option value="user"  ${priv==="user" ?"selected":""}>User</option>
      <option value=""      ${priv===""     ?"selected":""}>Guest</option>
    </select>`;
    return `<tr>
      <td class="call">${call}</td>
      <td>${escHtml(u.display_name||"—")}</td>
      <td>${privSelect}</td>
      <td class="mono dim">${escHtml(u.home_bbs||"—")}</td>
      <td class="dim">${ll}</td>
      <td class="mono dim">${escHtml(u.last_login_peer||"—")}</td>
      <td style="white-space:nowrap">
        <button class="btn btn-ghost btn-sm" onclick="openResetPw('${call}')">Reset Password</button>
        <button class="btn btn-danger btn-sm" onclick="deleteUser('${call}')">Delete</button>
      </td>
    </tr>`;
  }).join("");
}

function toggleCreateUser() {
  closeResetPw();
  const card = document.getElementById("create-user-card");
  const visible = card.style.display !== "none";
  card.style.display = visible ? "none" : "";
  if (!visible) document.getElementById("new-call").focus();
}

async function createUser() {
  const call = document.getElementById("new-call").value.trim().toUpperCase();
  const pass = document.getElementById("new-pass").value;
  const priv = document.getElementById("new-priv").value;
  if (!call) { toast("Enter a callsign.", "error"); return; }
  if (pass.length < 6) { toast("Password must be at least 6 characters.", "error"); return; }
  try {
    await apiFetch("/api/users", {
      method: "POST", body: JSON.stringify({ call, password: pass, privilege: priv }),
    });
    toast(`User ${call} created.`, "success");
    document.getElementById("new-call").value = "";
    document.getElementById("new-pass").value = "";
    toggleCreateUser();
    loadUsers();
  } catch (e) { toast(e.message, "error"); }
}

async function setPrivilege(call, priv) {
  if (priv === undefined) return;
  try {
    await apiFetch(`/api/users/${call}/privilege`, {
      method: "POST", body: JSON.stringify({ privilege: priv }),
    });
    toast(`${call} privilege → ${priv||"guest"}.`, "success");
    loadUsers();
  } catch (e) { toast(e.message, "error"); }
}

let _resetPwCall = "";

function openResetPw(call) {
  _resetPwCall = call;
  document.getElementById("create-user-card").style.display = "none";
  document.getElementById("reset-pw-call").textContent = call;
  document.getElementById("reset-pw-new").value = "";
  document.getElementById("reset-pw-confirm").value = "";
  const card = document.getElementById("reset-pw-card");
  card.style.display = "";
  card.scrollIntoView({ block: "nearest" });
  document.getElementById("reset-pw-new").focus();
}

function closeResetPw() {
  _resetPwCall = "";
  document.getElementById("reset-pw-new").value = "";
  document.getElementById("reset-pw-confirm").value = "";
  document.getElementById("reset-pw-card").style.display = "none";
}

async function saveResetPw() {
  const call = _resetPwCall;
  const pw = document.getElementById("reset-pw-new").value;
  if (!call) return;
  if (pw.length < 6) { toast("Password must be at least 6 characters.", "error"); return; }
  if (pw !== document.getElementById("reset-pw-confirm").value) { toast("The two passwords do not match.", "error"); return; }
  try {
    await apiFetch(`/api/users/${call}/password`, {
      method: "POST", body: JSON.stringify({ password: pw }),
    });
    toast(`Password for ${call} reset.`, "success");
    closeResetPw();
  } catch (e) { toast(e.message, "error"); }
}

async function deleteUser(call) {
  if (!confirm(`Delete user ${call}? This cannot be undone.`)) return;
  try {
    await apiFetch(`/api/users/${call}`, { method: "DELETE" });
    toast(`User ${call} deleted.`, "success");
    loadUsers();
  } catch (e) { toast(e.message, "error"); }
}

// ---------------------------------------------------------------------------
// Neighbors
// ---------------------------------------------------------------------------
async function loadNeighbors() {
  if (!SESSION) return;
  try {
    const nbrs = await apiFetch("/api/neighbors");
    renderNeighbors(nbrs);
  } catch (e) { toast(e.message, "error"); }
}

function renderNeighbors(nbrs) {
  const tbody = document.getElementById("nbr-tbody");
  if (!nbrs.length) {
    tbody.innerHTML = `<tr><td colspan="10" class="empty-state">No neighbors configured.</td></tr>`;
    return;
  }
  tbody.innerHTML = nbrs.map(n => {
    const lc  = n.last_connect_at ? new Date(n.last_connect_at*1000).toLocaleString() : "—";
    const dot = n.session_active ? "dot-green" : n.enabled ? "dot-gray" : "dot-red";
    const status = n.session_active ? "active" : n.last_error ? "error" : n.enabled ? "idle" : "disabled";
    const cats = Array.isArray(n.categories) ? n.categories.join(" ") : "—";
    const call = escHtml(n.call);
    return `<tr>
      <td class="call">${call}</td>
      <td class="mono dim">${escHtml(n.address||"—")}</td>
      <td class="mono dim">${escHtml(n.protocol||"—")}</td>
      <td class="mono dim" style="font-size:.7rem">${escHtml(n.schedule||"—")}<br>${escHtml(n.schedule_timezone||"UTC")}<br>${n.reverse_poll_hours ? `Empty poll: ${n.reverse_poll_hours}h` : "Pending only"}</td>
      <td class="mono dim">${escHtml(cats)}</td>
      <td><span class="dot ${n.last_error ? 'dot-red' : dot}"></span> ${status}<br><small>${n.pending} pending</small>${n.last_error ? `<br><small title="${escHtml(n.last_error)}">${escHtml(n.last_error)}</small>` : ''}</td>
      <td class="mono">${n.msgs_sent}</td>
      <td class="mono">${n.msgs_received}</td>
      <td class="dim">${lc}</td>
      <td style="white-space:nowrap">
        <button class="btn btn-ghost btn-sm" onclick="editNeighbor(${JSON.stringify(n).replace(/"/g,'&quot;')})">Edit</button>
        <button class="btn btn-ghost btn-sm" onclick="toggleNeighbor('${call}',${!n.enabled})">${n.enabled?'Disable':'Enable'}</button>
        ${n.enabled ? `<button class="btn btn-primary btn-sm" onclick="connectNeighbor('${call}')">Connect${/^[A-Z0-9]{1,6}(?:-(?:[0-9]|1[0-5]))?$/.test((n.address||'').toUpperCase()) ? ' RF' : ''}</button>` : ''}
        <button class="btn btn-danger btn-sm" onclick="deleteNeighbor('${call}')">Delete</button>
      </td>
    </tr>`;
  }).join("");
}

function toggleAddNeighbor() {
  const card = document.getElementById("nbr-form-card");
  const visible = card.style.display !== "none";
  if (visible) {
    card.style.display = "none";
  } else {
    // Reset to add mode
    document.getElementById("nbr-form-title").textContent = "Add Neighbor";
    document.getElementById("nbr-save-btn").textContent = "Add";
    document.getElementById("nbr-editing-call").value = "";
    document.getElementById("nbr-call").value = "";
    document.getElementById("nbr-call").disabled = false;
    document.getElementById("nbr-address").value = "";
    document.getElementById("nbr-login-user").value = "";
    document.getElementById("nbr-login-password").value = "";
    document.getElementById("nbr-protocol").value = "ascii";
    document.getElementById("nbr-inbound-host").value = "";
    document.getElementById("nbr-schedule").value = "0 0,2,4 * * *";
    document.getElementById("nbr-schedule-timezone").value = "America/New_York";
    document.getElementById("nbr-reverse-poll-hours").value = "0";
    document.getElementById("nbr-categories").value = "WW";
    document.getElementById("nbr-binmode").value = "false";
    document.getElementById("nbr-enabled").value = "true";
    card.style.display = "";
    document.getElementById("nbr-call").focus();
  }
}

function editNeighbor(n) {
  document.getElementById("nbr-form-title").textContent = "Edit Neighbor";
  document.getElementById("nbr-save-btn").textContent = "Save";
  document.getElementById("nbr-editing-call").value = n.call;
  document.getElementById("nbr-call").value = n.call;
  document.getElementById("nbr-call").disabled = true;
  document.getElementById("nbr-address").value = n.address || "";
  document.getElementById("nbr-login-user").value = n.login_user || "";
  document.getElementById("nbr-login-password").value = "";
  document.getElementById("nbr-protocol").value = n.protocol || "ascii";
  document.getElementById("nbr-inbound-host").value = n.inbound_host || "";
  document.getElementById("nbr-schedule").value = n.schedule || "0 0,2,4 * * *";
  document.getElementById("nbr-schedule-timezone").value = n.schedule_timezone || "UTC";
  document.getElementById("nbr-reverse-poll-hours").value = String(n.reverse_poll_hours ?? 0);
  document.getElementById("nbr-categories").value = Array.isArray(n.categories) ? n.categories.join(" ") : "";
  document.getElementById("nbr-binmode").value = "false";
  document.getElementById("nbr-enabled").value = n.enabled ? "true" : "false";
  document.getElementById("nbr-form-card").style.display = "";
  document.getElementById("nbr-form-card").scrollIntoView({ behavior: "smooth" });
}

async function saveNeighbor() {
  const editingCall = document.getElementById("nbr-editing-call").value;
  const call      = document.getElementById("nbr-call").value.trim().toUpperCase();
  const address   = document.getElementById("nbr-address").value.trim();
  const login_user = document.getElementById("nbr-login-user").value.trim();
  const login_password = document.getElementById("nbr-login-password").value;
  const inbound_host = document.getElementById("nbr-inbound-host").value.trim();
  const protocol  = document.getElementById("nbr-protocol").value;
  const schedule  = document.getElementById("nbr-schedule").value.trim();
  const schedule_timezone = document.getElementById("nbr-schedule-timezone").value.trim();
  const reverse_poll_hours = Number(document.getElementById("nbr-reverse-poll-hours").value);
  const catStr    = document.getElementById("nbr-categories").value.trim().toUpperCase();
  const categories= catStr ? catStr.split(/\s+/) : ["WW"];
  const bin_mode  = document.getElementById("nbr-binmode").value === "true";
  const enabled   = document.getElementById("nbr-enabled").value === "true";

  if (!call) { toast("Callsign required.", "error"); return; }
  if (!address) { toast("Address required.", "error"); return; }
  if (!schedule_timezone) { toast("Schedule timezone required.", "error"); return; }
  if (!Number.isInteger(reverse_poll_hours) || reverse_poll_hours < 0 || reverse_poll_hours > 168) {
    toast("Reverse poll must be 0 to 168 hours.", "error"); return;
  }

  const body = { address, login_user, inbound_host, protocol, schedule, schedule_timezone, reverse_poll_hours, categories, bin_mode, enabled };
  if (login_password) body.login_password = login_password;

  try {
    if (editingCall) {
      await apiFetch(`/api/neighbors/${editingCall}`, {
        method: "PUT", body: JSON.stringify(body),
      });
      toast(`Neighbor ${editingCall} updated; core restarting.`, "success");
    } else {
      await apiFetch("/api/neighbors", {
        method: "POST", body: JSON.stringify({ call, ...body }),
      });
      toast(`Neighbor ${call} added; core restarting.`, "success");
    }
    toggleAddNeighbor();
    loadNeighbors();
  } catch (e) { toast(e.message, "error"); }
}

async function toggleNeighbor(call, enabled) {
  try {
    await apiFetch(`/api/neighbors/${call}`, {
      method: "PUT", body: JSON.stringify({ enabled }),
    });
    toast(`${call} ${enabled ? "enabled" : "disabled"}; core restarting.`, "success");
    loadNeighbors();
  } catch (e) { toast(e.message, "error"); }
}

async function deleteNeighbor(call) {
  if (!confirm(`Remove neighbor ${call}? This will delete it from the config.`)) return;
  try {
    await apiFetch(`/api/neighbors/${call}`, { method: "DELETE" });
    toast(`Neighbor ${call} removed; core restarting.`, "success");
    loadNeighbors();
  } catch (e) { toast(e.message, "error"); }
}

async function connectNeighbor(call) {
  toast(`Connecting to ${call}…`, "info");
  try {
    const r = await apiFetch(`/api/neighbors/${call}/connect`, { method: "POST" });
    if (r.ok) {
      toast(`${call} — sent ${r.sent}, received ${r.received}.`, "success");
    } else {
      toast(`${call}: ${r.error || "failed"}`, "error");
    }
    loadNeighbors();
  } catch (e) { toast(e.message, "error"); }
}

// ---------------------------------------------------------------------------
// Services
// ---------------------------------------------------------------------------
async function loadServices() {
  if (!SESSION) return;
  try {
    const state = await apiFetch("/api/sysop/status");
    const label = value => value ? "on" : "off";
    const errors = Object.entries(state.forward_errors || {});
    const rows = [
      ["Core service", state.core_running ? "running" : "stopped"],
      ["Web service", state.web],
      ["Public web UI (configured)", label(state.public)],
      ["Forwarding (configured)", label(state.forward)],
      ["RF beacons (configured)", label(state.beacon)],
      ["PACTOR (configured)", label(state.pactor)],
      ["Radio mode (configured)", state.radio],
      ["Forwarding errors", errors.length ? errors.map(([call, error]) => `${call}: ${error}`).join("; ") : "none reported"],
    ];
    document.getElementById("service-status").innerHTML = rows.map(([name, value]) =>
      `<tr><th>${escHtml(name)}</th><td>${escHtml(String(value))}</td></tr>`
    ).join("");
    const radio = document.getElementById("service-radio");
    radio.value = state.radio === "disabled" ? "OFF" : state.radio.toUpperCase();
    loadDirewolf();
    loadUpgrade();
  } catch (e) { toast(e.message, "error"); }
}

// ---- Software upgrade (Services view; root-only worker as in pyCluster) -----
let upgradePoll = null;
async function loadUpgrade(announce = false) {
  const msg = document.getElementById("upgrade-message");
  if (announce) msg.textContent = "Checking GitHub…";
  try {
    const r = await apiFetch("/api/sysop/upgrade");
    const st = r.status || {}, av = r.availability || {};
    const when = e => e ? new Date(e * 1000).toLocaleString() : "–";
    let lead;
    if (st.state === "running") lead = `Upgrading now (requested by ${st.requested_by || "a SysOp"})${st.target_tag ? ` to ${st.target_tag}` : ""}.`;
    else if (st.state === "failed") lead = `The last upgrade failed at ${when(st.finished_at_epoch)}${st.error ? `: ${st.error}` : ""}. Services that were running were restarted; see the log, and the pre-upgrade backup in /root/pypbbs-backups.`;
    else if (av.available) lead = `pyPBBS ${av.available_version} is available.`;
    else if (st.state === "complete") lead = `Upgraded at ${when(st.finished_at_epoch)}. This is the newest release.`;
    else if (av.remote_checked) lead = "This is the newest release.";
    else lead = "Could not check GitHub for releases.";
    const tags = [];
    if (av.latest_remote_tag) tags.push(`newest on GitHub ${av.latest_remote_tag}`);
    if (av.latest_local_tag) tags.push(`newest downloaded ${av.latest_local_tag}`);
    let source = av.source_repo_root || r.source_repo_root || "–";
    if (!av.source_checkout) source += " (not a git checkout; console upgrades are off)";
    else if (!av.source_secure) source += " (must be owned by root and not writable by others)";
    else if (av.source_dirty) source += " (has local changes; clean it before upgrading)";
    const rows = [
      ["Status", lead],
      ["Version", av.available ? `${av.current_version} → ${av.available_version}` : (av.current_version || "–")],
      ["Releases", tags.join(", ") || (av.remote_error ? `Not available: ${av.remote_error}` : "No releases are tagged yet.")],
      ["Source", source],
      ["Log", r.log_path || "–"],
    ];
    document.getElementById("upgrade-status").innerHTML = rows.map(([k, v]) =>
      `<tr><th>${escHtml(k)}</th><td>${escHtml(String(v))}</td></tr>`).join("");
    document.getElementById("upgrade-run").disabled =
      st.state === "running" || !av.source_checkout || !av.source_secure || !!av.source_dirty;
    if (announce) msg.textContent = "";
    clearTimeout(upgradePoll);
    if (st.state === "running") upgradePoll = setTimeout(() => loadUpgrade(), 5000);
  } catch (e) { msg.textContent = e.message; }
}

async function runUpgrade() {
  const input = document.getElementById("service-password");
  const password = input.value;
  if (!password) { toast("Enter your current SysOp password.", "error"); input.focus(); return; }
  if (!confirm("Upgrade pyPBBS now? Current sessions are disconnected and the BBS restarts.")) return;
  try {
    await apiFetch("/api/sysop/upgrade", { method: "POST", body: JSON.stringify({password}) });
    input.value = "";
    toast("Upgrade queued. This console will reconnect when pyPBBS is back.", "success");
    setTimeout(() => loadUpgrade(), 3000);
  } catch (e) { toast(e.message, "error"); }
}

// ---- Dire Wolf (Services view) ---------------------------------------------
async function loadDirewolf() {
  try {
    const r = await apiFetch("/api/sysop/direwolf");
    const items = [...r.warnings.map(w => ["bad", w]), ...r.notes.map(n => ["note", n])];
    if (r.reachable && !r.warnings.length) items.unshift(["ok", `Dire Wolf answers on ${r.host}:${r.port}.`]);
    document.getElementById("dw-warnings").innerHTML =
      items.map(([c, t]) => `<li class="dw-${c}">${escHtml(t)}</li>`).join("");
    const fmt = (v, u) => v === null || v === undefined ? "–" : `${v}${u ? " " + u : ""}`;
    document.getElementById("dw-timing").innerHTML = r.timing.map(t =>
      `<tr><th>${t.name}</th><td>${fmt(t.conf, t.unit)}${t.conf_is_default ? " (default)" : ""}</td>` +
      `<td>${fmt(t.app, t.unit)}</td><td>${fmt(t.effective, t.unit)}</td></tr>`).join("");
    const keys = ["MYCALL", "MODEM", "ADEVICE", "PTT", "KISSPORT", "AGWPORT", "IGSERVER"];
    const rows = keys.filter(k => r.conf[k]).map(k => [k, r.conf[k]]);
    Object.entries(r.conf_counts || {}).forEach(([k, n]) => rows.push([k, `${n} line${n === 1 ? "" : "s"}`]));
    if (rows.length) rows.unshift(["File", r.conf_path]);
    else rows.push(["direwolf.conf", r.conf_error || "not read"]);
    document.getElementById("dw-conf").innerHTML =
      rows.map(([k, v]) => `<dt>${escHtml(k)}</dt><dd>${escHtml(String(v))}</dd>`).join("");
  } catch (e) { document.getElementById("dw-message").textContent = e.message; }
}

async function applyDirewolf() {
  const msg = document.getElementById("dw-message");
  try {
    const r = await apiFetch("/api/sysop/direwolf/apply", { method: "POST", body: "{}" });
    msg.textContent = r.ok ? `Sent to Dire Wolf: ${r.sent}` : r.error;
    loadDirewolf();
  } catch (e) { msg.textContent = e.message; }
}

async function setService(feature, action) {
  const input = document.getElementById("service-password");
  const password = input.value;
  if (!password) { toast("Enter your current SysOp password.", "error"); input.focus(); return; }
  if (feature !== "PUBLIC" && !confirm(`${feature} ${action} will restart the BBS and disconnect active sessions. Continue?`)) return;
  try {
    const result = await apiFetch("/api/sysop/control", {
      method: "POST", body: JSON.stringify({feature, action, password}),
    });
    input.value = "";
    toast(`${feature} ${action} saved${result.core_restarting ? "; core restarting" : ""}.`, "success");
    await loadServices();
  } catch (e) { input.value = ""; toast(e.message, "error"); }
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------
const _CFG_SECTIONS = [
  ["Station", "node", [
    ["node_call",     "Node callsign",          "text"],
    ["node_alias",    "Node alias",             "text"],
    ["owner_name",    "SysOp name",             "text"],
    ["qth",           "QTH (location)",         "text"],
    ["node_locator",  "Grid locator",           "text"],
    ["support_contact","Support contact",       "text"],
    ["website_url",   "Website",                "text"],
  ]],
  ["Greeting", "node", [
    ["branding_name", "Branding name",          "text"],
    ["welcome_title", "Welcome title",          "text"],
    ["welcome_body",  "Welcome text",           "textarea"],
    ["motd",          "Message of the day",     "textarea"],
    ["login_tip",     "Login tip",              "text"],
  ]],
  ["RF access", "node", [
    ["ax25_auto_login",        "RF users log in by callsign (no password prompt)", "checkbox"],
    ["rf_sysop_challenge_len", "SYS challenge length (characters asked)",          "number"],
  ]],
  ["Radio (KISS)", "radio", [
    ["transport",     "Transport",              "select", ["disabled", "kiss_tcp", "kiss_serial", "afsk"]],
    ["tcp_host",      "KISS TCP host",          "text"],
    ["tcp_port",      "KISS TCP port",          "number"],
    ["device",        "Serial device",          "text"],
    ["baud",          "Serial baud",            "number"],
    ["paclen",        "PACLEN (bytes per frame)", "number"],
    ["maxframe",      "MAXFRAME (frames per window, 1-7)", "number"],
    ["connect_banner_delay", "Seconds before welcome on RF connect", "number"],
    ["txdelay_ms",    "TXDELAY (ms, 0 = Dire Wolf's)", "number"],
    ["txtail_ms",     "TXTAIL (ms, 0 = Dire Wolf's)", "number"],
    ["persist",       "PERSIST (1-255, 0 = Dire Wolf's)", "number"],
    ["slottime_ms",   "SLOTTIME (ms, 0 = Dire Wolf's)", "number"],
    ["direwolf_conf", "Dire Wolf config file", "text"],
  ]],
  ["Beacon", "beacon", [
    ["enabled",          "Send beacon",         "checkbox"],
    ["text",             "Beacon text ({node_call}, {version})", "text"],
    ["interval_seconds", "Interval (seconds)",  "number"],
    ["path",             "Digipeater path (e.g. WIDE1-1)", "text"],
  ]],
];


// ---------------------------------------------------------------------------
// Tooltips (same approach as the pyCluster System Operator Console)
// ---------------------------------------------------------------------------
const TIPS_BY_ID = {
  "login-call": "Your callsign. The account must have System Operator privilege.",
  "login-pass": "Your pyPBBS password (the one you use on Telnet), not the RF SYS passphrase.",
  "cmp-type": "P = private mail to one callsign, B = bulletin to a category (e.g. ALL), T = NTS traffic.",
  "cmp-to": "Recipient callsign, or a bulletin category such as ALL.",
  "cmp-at": "Recipient's home BBS for forwarding (e.g. N0BBS.#WPA.PA.USA.NOAM). Leave blank for local delivery.",
  "cmp-subject": "Subject line shown in message lists.",
  "cmp-body": "Message text. Keep lines short for RF users.",
  "edit-subject": "Change this message's subject.",
  "edit-body": "Change this message's text.",
  "read-reply-btn": "Reply to the sender of this message.",
  "read-edit-btn": "Edit the subject or text of this message.",
  "read-hold-btn": "Hold keeps the message from being read or forwarded until released.",
  "read-kill-btn": "Kill (delete) this message.",
  "msg-search": "Filter the list by callsign, subject or text.",
  "msg-type": "Show only private mail, bulletins or NTS traffic.",
  "msg-status": "Show only new, read, held or killed messages.",
  "new-priv": "Privilege for the new account: user, or SysOp (full console access).",
  "user-search": "Filter accounts by callsign or name.",
  "user-priv": "Show only accounts with this privilege.",
  "nbr-call": "The partner BBS's callsign.",
  "nbr-address": "How to reach it: host:port for Telnet, or an AX.25 callsign for RF.",
  "nbr-protocol": "Forwarding protocol the partner speaks.",
  "nbr-login-user": "Login name to send when connecting, if the partner requires one.",
  "nbr-login-password": "Password for that login. Leave blank to keep the saved one.",
  "nbr-inbound-host": "Source IP the partner connects from, for BBSes that don't send their callsign.",
  "nbr-schedule": "When to forward, as a cron expression (minute hour day month weekday).",
  "nbr-schedule-timezone": "Time zone for the schedule, e.g. America/New_York.",
  "nbr-reverse-poll-hours": "Ask the partner for its mail every N hours even if we have nothing to send (0 = off).",
  "nbr-categories": "Bulletin categories to forward to this partner, separated by spaces.",
  "nbr-binmode": "Binary (compressed) forwarding mode, if both ends support it.",
  "nbr-enabled": "Turn forwarding with this partner on or off.",
  "nbr-save-btn": "Save this forwarding partner.",
  "service-password": "Your password again; required for each service change.",
  "service-radio": "Radio mode: which RF transport the BBS uses.",
  "cfg-pp-call": "Callsign whose RF SYS passphrase you want to set or remove.",
  "cfg-pp-phrase": "New passphrase (18+ non-space characters). Over RF, SYS asks for random characters from it, so the whole phrase is never sent. Leave empty to remove.",
};
const TIPS_BY_ACTION = {
  "login()": "Sign in to the System Operator Console.",
  "loadDashboard()": "Reload the dashboard counts and lists.",
  "toggleMsgCompose()": "Open or close the message composer.",
  "showHeldMessages()": "List messages that are held for review.",
  "loadMessages()": "Reload the message list.",
  "sendMessage()": "Post this message.",
  "closeMsgRead()": "Close the message reader.",
  "saveEditMsg()": "Save your changes to this message.",
  "toggleMsgEdit()": "Close the editor without saving.",
  "loadUsers()": "Reload the account list.",
  "toggleCreateUser()": "Open or close the new-account form.",
  "createUser()": "Create this account.",
  "loadNeighbors()": "Reload the forwarding partner list.",
  "toggleAddNeighbor()": "Open or close the forwarding partner form.",
  "loadServices()": "Reload service status.",
  "saveConfig()": "Save these settings and restart the BBS core (connected users are disconnected).",
  "loadConfig()": "Discard unsaved changes and reload the saved settings.",
  "loadConference()": "Reload the conference rooms.",
  "showView('messages')": "Open the full message list.",
  "showView('users')": "Open the full account list.",
};
const SERVICE_TIPS = {
  PUBLIC: "the public web page", FORWARD: "scheduled mail forwarding",
  BEACON: "the RF beacon", PACTOR: "the PACTOR modem link",
};

function applyTooltips(root = document) {
  for (const [id, tip] of Object.entries(TIPS_BY_ID)) {
    const el = root.getElementById ? root.getElementById(id) : document.getElementById(id);
    if (!el || el.title) continue;
    el.title = tip;
    const label = document.querySelector(`label[for="${id}"]`);
    if (label && !label.title) label.title = tip;
  }
  document.querySelectorAll("[onclick]").forEach((el) => {
    if (el.title) return;
    const action = el.getAttribute("onclick");
    if (TIPS_BY_ACTION[action]) { el.title = TIPS_BY_ACTION[action]; return; }
    const m = action.match(/^setService\('(\w+)','(ON|OFF)'\)$/);
    if (m && SERVICE_TIPS[m[1]]) el.title = `Turn ${SERVICE_TIPS[m[1]]} ${m[2] === "ON" ? "on" : "off"}.`;
    else if (action.startsWith("setService('RADIO'")) el.title = "Switch the radio to the selected mode.";
  });
}

const CFG_TIPS = {
  "node.node_call": "This node's callsign with SSID, e.g. AI3I-1. Used on RF and in the prompt.",
  "node.node_alias": "Short alias (up to 6 characters) that RF users can also connect to.",
  "node.owner_name": "System Operator name shown to users.",
  "node.qth": "Location shown to users, e.g. town and state.",
  "node.node_locator": "Maidenhead grid square, e.g. FN00fs.",
  "node.support_contact": "Where users can reach the System Operator (email or callsign).",
  "node.website_url": "Web address shown in the greeting and public page.",
  "node.branding_name": "Name shown in the greeting and on the public page.",
  "node.welcome_title": "First line of the greeting after login.",
  "node.welcome_body": "Text shown after the welcome title.",
  "node.motd": "Message of the day, shown at every login.",
  "node.login_tip": "One-line hint shown after login, e.g. how to get help.",
  "node.ax25_auto_login": "On: RF users are logged in by their callsign with no password prompt (passwords would go over the air in clear text).",
  "node.rf_sysop_challenge_len": "How many random characters of the passphrase SYS asks for over RF.",
  "radio.transport": "How pyPBBS talks to the radio: kiss_tcp for Dire Wolf, kiss_serial for a hardware TNC, afsk for the built-in modem, or disabled.",
  "radio.tcp_host": "Dire Wolf's address, usually 127.0.0.1.",
  "radio.tcp_port": "Dire Wolf's KISS TCP port, usually 8001.",
  "radio.device": "Serial port of a hardware KISS TNC, e.g. /dev/ttyUSB0.",
  "radio.baud": "Serial speed of the hardware TNC.",
  "radio.paclen": "Largest data size per packet. Smaller is more reliable on poor paths; 128-236 is typical at 1200 baud.",
  "radio.maxframe": "Packets sent before waiting for an acknowledgement (1-7). Lower is gentler on busy or weak channels.",
  "radio.txdelay_ms": "How long Dire Wolf keys the radio before sending data, in milliseconds (sent as KISS TXDELAY each time pyPBBS connects). Radios such as the SA818 need several hundred ms before audio passes. 0 uses direwolf.conf.",
  "radio.txtail_ms": "How long the radio stays keyed after the data, in milliseconds (KISS TXTAIL). 0 uses direwolf.conf.",
  "radio.persist": "Chance (1-255, out of 256) of transmitting when the channel is clear, before waiting another slot (KISS PERSIST). Dire Wolf's default is 63. 0 uses direwolf.conf.",
  "radio.slottime_ms": "How long to wait between channel checks when PERSIST says wait, in milliseconds (KISS SLOTTIME). 0 uses direwolf.conf.",
  "radio.direwolf_conf": "Full path to Dire Wolf's config file. pyPBBS only reads it, for the Dire Wolf view on Services and conflict warnings.",
  "radio.connect_banner_delay": "Wait this long after an RF connect before sending the welcome, so the other station can switch to receive.",
  "beacon.enabled": "Periodically send an identification beacon on RF.",
  "beacon.text": "Beacon text. {node_call} and {version} are filled in.",
  "beacon.interval_seconds": "Seconds between beacons (60 or more; 1800 = every 30 minutes).",
  "beacon.path": "Digipeater path for the beacon, e.g. WIDE1-1. Leave blank for none.",
};

function _cfgField(group, [key, label, type, options]) {
  const id = `cfg-${group}-${key}`;
  const val = _cfg[group][key];
  const tip = escHtml(CFG_TIPS[`${group}.${key}`] || "");
  if (type === "checkbox") {
    return `<div class="form-row form-check" title="${tip}"><label class="check"><input type="checkbox" id="${id}" ${val ? "checked" : ""}> ${label}</label></div>`;
  }
  if (type === "textarea") {
    return `<div class="form-row" title="${tip}"><label for="${id}">${label}</label><textarea id="${id}" rows="3">${escHtml(val ?? "")}</textarea></div>`;
  }
  if (type === "select") {
    const opts = options.map(o => `<option ${o === val ? "selected" : ""}>${o}</option>`).join("");
    return `<div class="form-row" title="${tip}"><label for="${id}">${label}</label><select id="${id}">${opts}</select></div>`;
  }
  const step = key === "connect_banner_delay" ? ' step="0.5"' : "";
  return `<div class="form-row" title="${tip}"><label for="${id}">${label}</label><input type="${type}"${step} id="${id}" value="${escHtml(String(val ?? ""))}"></div>`;
}

async function loadConfig() {
  if (!SESSION) return;
  try {
    _cfg = await apiFetch("/api/config");
    const form = document.getElementById("config-form");
    let html = _CFG_SECTIONS.map(([title, group, fields]) =>
      `<fieldset class="cfg-section"><legend>${escHtml(title)}</legend>` +
      fields.map(f => _cfgField(group, f)).join("") + `</fieldset>`
    ).join("");
    document.getElementById("cfg-pp-calls").textContent =
      _cfg.rf_sysop_calls.length ? _cfg.rf_sysop_calls.join(", ") : "none";
    document.getElementById("cfg-pp-call").value = "";
    document.getElementById("cfg-pp-phrase").value = "";
    form.innerHTML = html;
  } catch (e) { toast(e.message, "error"); }
}

async function saveConfig() {
  const body = {};
  for (const [, group, fields] of _CFG_SECTIONS) {
    body[group] = body[group] || {};
    for (const [key, , type] of fields) {
      const el = document.getElementById(`cfg-${group}-${key}`);
      if (!el) continue;
      body[group][key] = type === "checkbox" ? el.checked
                       : type === "number" ? Number(el.value) : el.value;
    }
  }
  const ppCall = document.getElementById("cfg-pp-call").value.trim().toUpperCase();
  if (ppCall) {
    body.rf_sysop_passphrases = { [ppCall]: document.getElementById("cfg-pp-phrase").value };
  }
  if (!confirm("Save settings and restart the BBS core? Connected users will be disconnected.")) return;
  try {
    await apiFetch("/api/config", { method: "POST", body: JSON.stringify(body) });
    toast("Configuration saved; core restarting.", "success");
    setTimeout(loadConfig, 3000);
  } catch (e) { toast(e.message, "error"); }
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------
async function apiFetch(url, opts = {}) {
  const headers = { "content-type": "application/json" };
  if (opts.auth !== false && SESSION?.token) {
    headers["authorization"] = "Bearer " + SESSION.token;
  }
  const resp = await fetch(API + url, {
    method: opts.method || "GET",
    headers: { ...headers, ...(opts.headers || {}) },
    body: opts.body,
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

function typeBadge(t)   { return `<span class="badge badge-${t}">${t}</span>`; }
function statusBadge(s) { return `<span class="badge badge-${s}">${s}</span>`; }

function escHtml(s) {
  return String(s)
    .replace(/&/g,"&amp;").replace(/</g,"&lt;")
    .replace(/>/g,"&gt;").replace(/"/g,"&quot;");
}

function toast(msg, type = "info") {
  const area = document.getElementById("toast-area");
  const el   = document.createElement("div");
  el.className = "toast " + (type==="error"?"error":type==="success"?"success":"");
  el.textContent = msg;
  area.appendChild(el);
  setTimeout(() => el.remove(), 4000);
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

// ---------------------------------------------------------------------------
// Conference monitor
// ---------------------------------------------------------------------------
let _confInterval = null;

async function loadConference() {
  if (!SESSION) return;
  const body = document.getElementById("conference-body");
  const data = await apiFetch("/api/conference");
  if (!data) return;
  if (!data.available) {
    body.innerHTML = '<p class="empty-state">Conference monitor requires co-located serve-core and serve-web processes.</p>';
    return;
  }
  const rooms = data.rooms;
  const names = Object.keys(rooms).sort();
  if (names.length === 0) {
    body.innerHTML = '<p class="empty-state">No active conference rooms.</p>';
    return;
  }
  let html = '<table class="data-table"><thead><tr><th>Room</th><th>Participants</th><th>Count</th></tr></thead><tbody>';
  for (const name of names) {
    const r = rooms[name];
    html += `<tr><td>${esc(name)}</td><td>${r.members.map(esc).join(", ")}</td><td>${r.count}</td></tr>`;
  }
  html += "</tbody></table>";
  body.innerHTML = html;
}

// Auto-refresh conference view every 10s when active
setInterval(() => {
  if (document.getElementById("view-conference")?.classList.contains("active")) {
    loadConference();
  }
}, 10000);

// Public page link: "/" behind nginx; directly, the public listener's port.
(async () => {
  if (API) return;
  try {
    const health = await (await fetch("/api/health")).json();
    const link = document.getElementById("public-link");
    if (health.public_port) link.href = `${location.protocol}//${location.hostname}:${health.public_port}/`;
    else link.classList.add("hidden");
  } catch (e) { /* keep "/" */ }
})();

// ---- SA818 radio module ------------------------------------------------------
const SA818_FIELDS = {RX: "sa818-rx", TX: "sa818-tx", TX_TONE: "sa818-tx-tone", RX_TONE: "sa818-rx-tone",
  SQUELCH: "sa818-squelch", BW: "sa818-bw", VOLUME: "sa818-volume", EMPHASIS: "sa818-emphasis",
  HIGHPASS: "sa818-highpass", LOWPASS: "sa818-lowpass", PORT: "sa818-port"};
let _sa818Tones = false;

function sa818Fill(c) {
  Object.entries(SA818_FIELDS).forEach(([k, id]) => {
    const el = document.getElementById(id);
    let v = c[k] || "";
    if ((k === "RX" || k === "TX") && v) v = String(Number(v));
    if (el.tagName === "SELECT" && v && ![...el.options].some(o => o.value === v)) el.append(new Option(v, v));
    el.value = v;
  });
}

function sa818Log(rows) {
  const pre = document.getElementById("sa818-log");
  pre.textContent = (rows || []).map(r => `${r.command} -> ${r.reply || "(no reply)"}${r.ok ? "" : "   <-- refused"}`).join("\n");
  pre.classList.toggle("hidden", !pre.textContent);
}

async function loadSa818() {
  const msg = document.getElementById("sa818-message");
  try {
    const r = await apiFetch("/api/sysop/sa818");
    if (!_sa818Tones) {
      for (const id of ["sa818-tx-tone", "sa818-rx-tone"]) {
        const sel = document.getElementById(id);
        sel.replaceChildren(new Option("None", "none"));
        const ct = document.createElement("optgroup"); ct.label = "CTCSS (Hz)";
        r.ctcss.forEach(t => ct.append(new Option(t, t)));
        const dcs = document.createElement("optgroup"); dcs.label = "DCS";
        r.dcs.forEach(d => { dcs.append(new Option(`${d}N`, `${d}N`)); dcs.append(new Option(`${d}I (inverted)`, `${d}I`)); });
        sel.append(ct, dcs);
      }
      _sa818Tones = true;
    }
    document.getElementById("sa818-conf").textContent = r.conf_path;
    sa818Fill(r.config);
    const notes = [];
    if (!r.port_present) notes.push(["bad", `No serial port at ${r.port}. Is the radio board plugged in?`]);
    else if (!r.port_usable) notes.push(["bad", `${r.port} is there, but this service may not open it (needs the dialout group).`]);
    if (!r.conf_exists) notes.push(["note", `${r.conf_path} does not exist yet; programming the radio creates it if this service may write there.`]);
    else if (!r.conf_writable) notes.push(["note", `${r.conf_path} is read-only for this service: the radio can be programmed, but settings will not be saved. Re-run the installer to fix.`]);
    document.getElementById("sa818-warnings").innerHTML = notes.map(([c, t]) => `<li class="dw-${c}">${escHtml(t)}</li>`).join("");
    msg.textContent = "";
    sa818Log([]);
  } catch (e) { msg.textContent = e.message; }
}

async function querySa818() {
  const msg = document.getElementById("sa818-message");
  msg.textContent = "Asking the radio…";
  try {
    const r = await apiFetch("/api/sysop/sa818/query", { method: "POST", body: "{}" });
    const rows = r.ok
      ? [["Radio", r.answers ? "answers" : `no answer (${r.connect || "silent"})`], ["Firmware", r.version || "-"],
         ["Signal now", r.rssi === null ? (r.rssi_raw || "-") : `RSSI ${r.rssi}`]]
      : [["Radio", r.error]];
    document.getElementById("sa818-radio").innerHTML = rows.map(([k, v]) => `<dt>${escHtml(k)}</dt><dd>${escHtml(String(v))}</dd>`).join("");
    msg.textContent = "";
  } catch (e) { msg.textContent = e.message; }
}

async function programSa818() {
  const msg = document.getElementById("sa818-message");
  const body = {};
  Object.entries(SA818_FIELDS).forEach(([k, id]) => { body[k] = document.getElementById(id).value.trim(); });
  if (!confirm(`Program the radio: receive ${body.RX} MHz, transmit ${body.TX} MHz, tones ${body.TX_TONE}/${body.RX_TONE}? A wrong frequency takes this BBS off its channel.`)) return;
  msg.textContent = "Programming…";
  try {
    const r = await apiFetch("/api/sysop/sa818/program", { method: "POST", body: JSON.stringify(body) });
    sa818Log(r.log);
    if (r.config) sa818Fill(r.config);
    msg.textContent = r.ok ? (r.saved ? "The radio took the settings and they are saved." : r.error) : r.error;
    toast(r.ok ? "SA818 programmed" : "SA818 not changed", r.ok ? "success" : "error");
  } catch (e) { msg.textContent = e.message; }
}
