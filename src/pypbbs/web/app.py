"""pyPBBS web application — HTTP routes, REST API, WebSocket hub.

Mounts at serve-web.  All handlers are async functions that receive an
HTTPRequest and return an HTTPResponse (or None → 404).

Public endpoints (no auth required):
  GET  /                          → index.html (public SPA)
  GET  /sysop                     → sysop.html (sysop console)
  GET  /api/health                → node health JSON
  POST /api/auth/login            → { call, password } → session token
  POST /api/auth/logout           → revoke session
  GET  /ws                        → WebSocket (auth required)

Authenticated endpoints:
  GET  /api/messages              → list messages (query: type, status, since, limit)
  GET  /api/messages/{id}         → read message
  POST /api/messages              → send message
  DELETE /api/messages/{id}       → kill message

System-operator-only endpoints:
  GET  /api/users                    → list users (query: search, privilege)
  POST /api/users                    → create user { call, password, privilege }
  GET  /api/users/{call}             → get user
  POST /api/users/{call}/privilege   → set privilege
  POST /api/users/{call}/password    → reset password { password }
  DELETE /api/users/{call}           → delete user
  POST /api/messages/{id}/hold       → hold message
  POST /api/messages/{id}/release    → release message
  GET  /api/neighbors                → list neighbors (config + runtime stats)
  POST /api/neighbors                → add neighbor
  PUT  /api/neighbors/{call}         → update neighbor config
  DELETE /api/neighbors/{call}       → remove neighbor
  GET  /api/config                   → get editable config
  POST /api/config                   → update config
  GET  /api/wp                       → white pages (query: call)
  GET  /api/stats                    → extended node stats
  GET  /api/sysop/status             → live service and feature state
  POST /api/sysop/control            → change one feature after password check
  GET  /api/sysop/direwolf           → Dire Wolf / KISS view and conflict warnings
  POST /api/sysop/direwolf/apply     → send the saved KISS timing to Dire Wolf now
  GET  /api/sysop/sa818              → SA818 radio module: saved settings, port state
  POST /api/sysop/sa818/query        → ask the radio for firmware and signal level
  POST /api/sysop/sa818/program      → program the radio; saved only if it accepts all
  GET  /api/sysop/upgrade            → software upgrade status and newest release
  POST /api/sysop/upgrade            → queue an upgrade after password check
"""
from __future__ import annotations

import asyncio
import json
import logging
import re
import time
from pathlib import Path
from typing import TYPE_CHECKING

from .. import __version__
from ..auth import verify_password
from ..store.models import (
    Message, MSG_PRIVATE, MSG_BULLETIN, MSG_NTS,
    STATUS_NEW, STATUS_KILLED, STATUS_HELD, PRIV_SYSOP, PRIV_USER,
)
from .server import HTTPRequest, HTTPResponse, WebSocket
from .auth import SessionStore

if TYPE_CHECKING:
    from ..config import AppConfig
    from ..store.store import BBSStore

LOG = logging.getLogger(__name__)

_STATIC_DIR = Path(__file__).parent / "static"


class WebApp:
    """Request router and WebSocket hub for the pyPBBS web interface."""

    def __init__(self, cfg: AppConfig, store: BBSStore, conference_hub=None) -> None:
        self._cfg         = cfg
        self._store       = store
        self._conf_hub    = conference_hub
        self._sessions    = SessionStore()
        self._ws_clients: set[WebSocket] = set()
        self._ws_lock     = asyncio.Lock()

    def start(self) -> None:
        self._sessions.start()

    def stop(self) -> None:
        self._sessions.stop()

    # ------------------------------------------------------------------
    # Main request dispatcher
    # ------------------------------------------------------------------

    async def handle_request(self, req: HTTPRequest) -> HTTPResponse | None:
        p = req.path.rstrip("/") or "/"
        m = req.method

        # --- Auth ---
        if m == "POST" and p == "/api/auth/login":
            return await self._login(req)
        if m == "POST" and p == "/api/auth/logout":
            return await self._logout(req)

        # --- Public ---
        if m == "GET" and p == "/api/health":
            return await self._health(req)

        # --- Root / sysop SPA redirects ---
        if m == "GET" and p in ("/", "/index.html"):
            if not self._latest_config().public_web.enabled:
                return HTTPResponse.not_found()
            return self._static("index.html")
        if m == "GET" and p in ("/sysop", "/sysop/"):
            return self._static("sysop.html")

        # --- Auth-required ---
        sess = await self._sessions.get_from_request(req)

        # Messages
        if m == "GET" and p == "/api/messages":
            return await self._list_messages(req, sess)
        if m == "POST" and p == "/api/messages":
            return await self._send_message(req, sess)
        msg_m = re.fullmatch(r"/api/messages/(\d+)", p)
        if msg_m:
            msg_id = int(msg_m.group(1))
            if m == "GET":
                return await self._read_message(req, sess, msg_id)
            if m == "PUT":
                return await self._edit_message(req, sess, msg_id)
            if m == "DELETE":
                return await self._kill_message(req, sess, msg_id)
        hold_m = re.fullmatch(r"/api/messages/(\d+)/(hold|release)", p)
        if hold_m and m == "POST":
            return await self._hold_release(req, sess, int(hold_m.group(1)), hold_m.group(2))

        # Users (sysop)
        if m == "GET" and p == "/api/users":
            return await self._list_users(req, sess)
        if m == "POST" and p == "/api/users":
            return await self._create_user(req, sess)
        user_m = re.fullmatch(r"/api/users/([A-Z0-9\-]+)", p)
        if user_m:
            call = user_m.group(1)
            if m == "GET":
                return await self._get_user(req, sess, call)
            if m == "DELETE":
                return await self._delete_user(req, sess, call)
        priv_m = re.fullmatch(r"/api/users/([A-Z0-9\-]+)/privilege", p)
        if priv_m and m == "POST":
            return await self._set_privilege(req, sess, priv_m.group(1))
        pw_m = re.fullmatch(r"/api/users/([A-Z0-9\-]+)/password", p)
        if pw_m and m == "POST":
            return await self._reset_password(req, sess, pw_m.group(1))

        # Neighbors
        if m == "GET" and p == "/api/neighbors":
            return await self._list_neighbors(req, sess)
        if m == "POST" and p == "/api/neighbors":
            return await self._add_neighbor(req, sess)
        nbr_m = re.fullmatch(r"/api/neighbors/([A-Za-z0-9\-]+)", p)
        if nbr_m:
            ncall = nbr_m.group(1).upper()
            if m == "PUT":
                return await self._update_neighbor(req, sess, ncall)
            if m == "DELETE":
                return await self._delete_neighbor(req, sess, ncall)
        nbr_connect_m = re.fullmatch(r"/api/neighbors/([A-Za-z0-9\-]+)/connect", p)
        if nbr_connect_m and m == "POST":
            return await self._connect_neighbor(req, sess, nbr_connect_m.group(1).upper())

        # Config, wp, stats
        if m == "GET" and p == "/api/wp":
            return await self._wp_lookup(req, sess)
        if m == "GET" and p == "/api/stats":
            return await self._stats(req, sess)
        if m == "GET" and p == "/api/config":
            return await self._get_config(req, sess)
        if m == "POST" and p == "/api/config":
            return await self._set_config(req, sess)
        if m == "GET" and p == "/api/sysop/direwolf":
            return await self._direwolf(req, sess)
        if m == "POST" and p == "/api/sysop/direwolf/apply":
            return await self._direwolf_apply(req, sess)
        if p.startswith("/api/sysop/sa818"):
            return await self._sa818(req, sess, m, p)
        if m == "GET" and p == "/api/sysop/upgrade":
            return await self._upgrade_status(req, sess)
        if m == "POST" and p == "/api/sysop/upgrade":
            return await self._queue_upgrade(req, sess)
        if m == "GET" and p == "/api/sysop/status":
            return await self._sysop_status(req, sess)
        if m == "POST" and p == "/api/sysop/control":
            return await self._sysop_control(req, sess)
        if m == "GET" and p == "/api/conference":
            return await self._conference_status(req, sess)

        return None

    # ------------------------------------------------------------------
    # WebSocket hub
    # ------------------------------------------------------------------

    async def handle_ws(self, ws: WebSocket, req: HTTPRequest) -> None:
        sess = await self._sessions.get_from_request(req)
        if sess is None:
            await ws.send_json({"type": "error", "message": "Unauthorized"})
            await ws.close(1008)
            return

        async with self._ws_lock:
            self._ws_clients.add(ws)

        conf_room: str | None        = None
        conf_key:  str | None        = None
        drain_task: asyncio.Task | None = None

        async def _drain(queue: asyncio.Queue) -> None:
            while True:
                text = await queue.get()
                text = text.rstrip("\r\n")
                await ws.send_json({"type": "conference_message", "text": text})

        async def _leave_conf() -> None:
            nonlocal conf_room, conf_key, drain_task
            if conf_room and conf_key and self._conf_hub:
                await self._conf_hub.leave_room_ws(conf_room, conf_key)
            if drain_task:
                drain_task.cancel()
                try:
                    await drain_task
                except asyncio.CancelledError:
                    pass
            conf_room  = None
            conf_key   = None
            drain_task = None

        async def _join_conf(room_name: str) -> None:
            nonlocal conf_room, conf_key, drain_task
            if not self._conf_hub:
                return
            key, queue, welcome = await self._conf_hub.enter_room_ws(room_name, sess.call)
            conf_room  = room_name
            conf_key   = key
            drain_task = asyncio.create_task(_drain(queue))
            await ws.send_json({"type": "conference_joined",
                                "room": room_name, "welcome": welcome})

        try:
            await ws.send_json({
                "type": "hello",
                "call": sess.call,
                "node": self._cfg.node.node_call,
                "version": __version__,
            })
            while not ws.closed:
                result = await ws.recv()
                if result is None:
                    break
                try:
                    data = json.loads(result[1].decode())
                except Exception:
                    continue
                t = data.get("type")
                if t == "ping":
                    await ws.send_json({"type": "pong"})
                elif t == "conference_join" and self._conf_hub:
                    if conf_room:
                        await _leave_conf()
                    room = data.get("room") or self._conf_hub.DEFAULT_ROOM
                    await _join_conf(room)
                elif t == "conference_message" and conf_room and conf_key and self._conf_hub:
                    text = str(data.get("text", "")).strip()
                    if text:
                        async def _reply(s: str) -> None:
                            for line in s.replace("\r", "").split("\n"):
                                if line.strip():
                                    await ws.send_json({"type": "conference_message", "text": line})
                        switch = await self._conf_hub.handle_ws_input(conf_room, conf_key, text, _reply)
                        if switch:
                            await _leave_conf()
                            await _join_conf(switch)
                elif t == "conference_leave":
                    await _leave_conf()
                    await ws.send_json({"type": "conference_left"})
        finally:
            await _leave_conf()
            async with self._ws_lock:
                self._ws_clients.discard(ws)

    async def broadcast(self, event: dict) -> None:
        """Broadcast a JSON event to all connected WebSocket clients."""
        if not self._ws_clients:
            return
        dead = set()
        async with self._ws_lock:
            clients = set(self._ws_clients)
        for ws in clients:
            try:
                await ws.send_json(event)
            except Exception:
                dead.add(ws)
        if dead:
            async with self._ws_lock:
                self._ws_clients -= dead

    # ------------------------------------------------------------------
    # Auth endpoints
    # ------------------------------------------------------------------

    async def _login(self, req: HTTPRequest) -> HTTPResponse:
        try:
            body = json.loads(req.body)
            call     = str(body.get("call", "")).strip().upper()
            password = str(body.get("password", ""))
        except (json.JSONDecodeError, AttributeError):
            return HTTPResponse.bad_request("Invalid JSON")

        if not call:
            return HTTPResponse.bad_request("call required")

        user = await self._store.get_user(call)
        if user is None:
            return HTTPResponse(
                status=401,
                headers={"content-type": "application/json"},
                body=json.dumps({"error": "Invalid credentials"}).encode(),
            )

        if not user.password_hash or not verify_password(password, user.password_hash):
            return HTTPResponse(
                status=401,
                headers={"content-type": "application/json"},
                body=json.dumps({"error": "Invalid credentials"}).encode(),
            )

        sess = await self._sessions.create(call, user.privilege)
        resp = HTTPResponse.json({
            "token": sess.token,
            "call":  sess.call,
            "privilege": sess.privilege,
            "expires_at": int(sess.expires_at),
        })
        # Also set cookie for browser-based access
        resp.headers["set-cookie"] = (
            f"pb_session={sess.token}; Path=/; HttpOnly; SameSite=Strict; "
            f"Max-Age={int(sess.expires_at - time.time())}"
        )
        LOG.info("web: login %s from %s", call, req.peer)
        return resp

    async def _logout(self, req: HTTPRequest) -> HTTPResponse:
        token = req.bearer_token() or req.cookie("pb_session")
        if token:
            await self._sessions.revoke(token)
        resp = HTTPResponse.json({"ok": True})
        resp.headers["set-cookie"] = "pb_session=; Path=/; Max-Age=0"
        return resp

    # ------------------------------------------------------------------
    # Public endpoints
    # ------------------------------------------------------------------

    async def public_guard(self, req: HTTPRequest) -> HTTPResponse | None:
        """Rules for the public listener (public_web.port).

        The SysOp console and its API live on web.port. Behind nginx /sysop
        never reaches this listener; opened directly, /sysop sends the
        browser to the console's port. The public page itself follows the
        PUBLIC ON/OFF switch live, without a restart.
        """
        p = req.path.rstrip("/") or "/"
        if p in ("/sysop", "/admin", "/sysop.html", "/sysop.js") or p.startswith("/sysop/"):
            host = req.header("host").rsplit(":", 1)[0] or "localhost"
            return HTTPResponse.redirect(f"http://{host}:{self._cfg.web.port}/")
        if p.startswith("/api/sysop/") or p == "/api/sysop":
            return HTTPResponse.not_found()
        if p in ("/", "/index.html", "/app.js") and not self._latest_config().public_web.enabled:
            return HTTPResponse.not_found("The public web page is turned off on this node.")
        return None

    async def _health(self, req: HTTPRequest) -> HTTPResponse:
        cfg = self._cfg
        return HTTPResponse.json({
            "ok":        True,
            "node":      cfg.node.node_call,
            "qth":       cfg.node.qth,
            "locator":   cfg.node.node_locator,
            "telnet_ports": [cfg.telnet.port, *cfg.telnet.ports] if getattr(cfg, "telnet", None) else [],
            "rf_enabled": getattr(getattr(cfg, "kiss", None), "transport", "disabled") not in ("", "disabled"),
            "motd":      cfg.node.motd,
            "branding":  cfg.node.branding_name,
            "welcome_title": cfg.node.welcome_title,
            "welcome_body":  cfg.node.welcome_body,
            "version":   __version__,
            "uptime":    int(time.time()),
            "sysop_port": cfg.web.port,
            "public_port": cfg.public_web.port if self._latest_config().public_web.enabled else None,
        })

    def _static(self, filename: str) -> HTTPResponse:
        path = _STATIC_DIR / filename
        if not path.exists():
            return HTTPResponse.not_found()
        import mimetypes
        mime, _ = mimetypes.guess_type(filename)
        return HTTPResponse(
            headers={"content-type": mime or "text/html"},
            body=path.read_bytes(),
        )

    # ------------------------------------------------------------------
    # Message endpoints
    # ------------------------------------------------------------------

    async def _list_messages(self, req: HTTPRequest, sess) -> HTTPResponse:
        if sess is None:
            return HTTPResponse.forbidden()
        qp     = req.query_params
        limit  = min(int(qp.get("limit", "100")), 500)
        since  = int(qp.get("since", "0"))
        mtype  = qp.get("type")   # P / B / T
        status = qp.get("status")
        to     = qp.get("to", "").upper() or None
        search = qp.get("search") or None

        msgs = await self._store.list_messages(
            msg_type=mtype,
            status=status,
            since_id=since,
            to_call=to,
            search=search,
            visible_to=None if sess.is_sysop else sess.call,
            limit=limit,
            reverse=True,
        )
        return HTTPResponse.json([_msg_summary(m) for m in msgs])

    async def _read_message(self, req: HTTPRequest, sess, msg_id: int) -> HTTPResponse:
        if sess is None:
            return HTTPResponse.forbidden()
        msg = await self._store.get_message(msg_id)
        if msg is None:
            return HTTPResponse.not_found()
        if msg.status == STATUS_KILLED and not (sess and sess.is_sysop):
            return HTTPResponse.not_found()
        # Private mail access control
        if msg.msg_type == MSG_PRIVATE and not sess.is_sysop:
            if sess.call not in (msg.to_call, msg.from_call):
                return HTTPResponse.forbidden()
        if msg.msg_type == MSG_PRIVATE and msg.status == STATUS_NEW:
            await self._store.mark_read(msg_id, sess.call)
        detail = _msg_detail(msg)
        if sess.is_sysop:
            detail["route_preview"] = await self._route_preview(msg)
        return HTTPResponse.json(detail)

    async def _route_preview(self, msg: Message) -> dict:
        """Explain the current forwarding choice without changing message state."""
        from ..forward.routes import matching_neighbors

        cfg = self._latest_config()
        address = msg.at_bbs or (msg.to_call if msg.msg_type in (MSG_BULLETIN, MSG_NTS) else "")
        matches = matching_neighbors(
            msg, cfg.forward.neighbors, node_call=cfg.node.node_call,
        )
        routes = []
        for neighbor in matches:
            delivered = msg.id in await self._store.delivered_message_ids(neighbor.call)
            routes.append({"call": neighbor.call, "delivered": delivered})

        if msg.status == "H":
            reason = "Held for SysOp review; forwarding paused."
        elif msg.status == STATUS_KILLED:
            reason = "Killed messages are not forwarded."
        elif not cfg.forward.enabled:
            reason = "Forwarding is disabled."
        elif not address:
            reason = "No @BBS address; private mail remains local."
        elif not routes:
            reason = "No enabled neighbor matches this address and path."
        elif all(route["delivered"] for route in routes):
            reason = "Already delivered to every matching neighbor."
        else:
            reason = "Queued for the matching neighbor(s)."
        return {"address": address, "reason": reason, "neighbors": routes}

    async def _send_message(self, req: HTTPRequest, sess) -> HTTPResponse:
        if sess is None:
            return HTTPResponse.forbidden()
        try:
            body = json.loads(req.body)
        except json.JSONDecodeError:
            return HTTPResponse.bad_request("Invalid JSON")

        to_call  = str(body.get("to", "")).strip().upper()
        at_bbs   = str(body.get("at_bbs", "")).strip().upper()
        subject  = str(body.get("subject", "")).strip()
        text     = str(body.get("body", ""))
        msg_type = str(body.get("type", MSG_PRIVATE)).upper()

        if not to_call or not subject:
            return HTTPResponse.bad_request("to and subject required")
        if msg_type not in (MSG_PRIVATE, MSG_BULLETIN, MSG_NTS):
            msg_type = MSG_PRIVATE

        max_bytes = self._cfg.rate_limit.max_message_body_bytes
        if len(text.encode()) > max_bytes:
            return HTTPResponse.bad_request(f"Body exceeds {max_bytes} bytes")

        msg = Message(
            msg_type=msg_type,
            from_call=sess.call,
            to_call=to_call,
            at_bbs=at_bbs,
            subject=subject,
            body=text,
        )
        msg_id = await self._store.insert_message(msg)
        await self.broadcast({"type": "new_message", "id": msg_id, "to": to_call})
        LOG.info("web: %s sent message %d to %s", sess.call, msg_id, to_call)
        return HTTPResponse.json({"id": msg_id}, status=201)

    async def _edit_message(self, req: HTTPRequest, sess, msg_id: int) -> HTTPResponse:
        if sess is None or not sess.is_sysop:
            return HTTPResponse.forbidden()
        msg = await self._store.get_message(msg_id)
        if msg is None:
            return HTTPResponse.not_found()
        try:
            body = json.loads(req.body)
        except json.JSONDecodeError:
            return HTTPResponse.bad_request("Invalid JSON")
        subject = str(body.get("subject", msg.subject)).strip()
        text    = str(body.get("body",    msg.body))
        if not subject:
            return HTTPResponse.bad_request("subject required")
        from datetime import datetime, timezone
        ok = await self._store.update_message(
            msg_id,
            subject=subject,
            body=text,
            edited_by=sess.call,
            edited_at=datetime.now(timezone.utc),
        )
        if not ok:
            return HTTPResponse.not_found()
        LOG.info("web: sysop %s edited message %d", sess.call, msg_id)
        updated = await self._store.get_message(msg_id)
        return HTTPResponse.json(_msg_detail(updated))

    async def _kill_message(self, req: HTTPRequest, sess, msg_id: int) -> HTTPResponse:
        if sess is None:
            return HTTPResponse.forbidden()
        msg = await self._store.get_message(msg_id)
        if msg is None:
            return HTTPResponse.not_found()
        if not sess.is_sysop and sess.call not in (msg.from_call, msg.to_call):
            return HTTPResponse.forbidden()
        await self._store.kill_message(msg_id)
        return HTTPResponse.json({"ok": True})

    async def _hold_release(
        self, req: HTTPRequest, sess, msg_id: int, action: str
    ) -> HTTPResponse:
        if sess is None or not sess.is_sysop:
            return HTTPResponse.forbidden()
        if action == "hold":
            ok = await self._store.hold_message(msg_id)
        else:
            ok = await self._store.release_message(msg_id)
        if not ok:
            return HTTPResponse.json(
                {"error": f"Message #{msg_id} cannot be changed by {action} in its current status"},
                status=409,
            )
        return HTTPResponse.json({"ok": True})

    # ------------------------------------------------------------------
    # User endpoints (sysop)
    # ------------------------------------------------------------------

    async def _list_users(self, req: HTTPRequest, sess) -> HTTPResponse:
        if sess is None or not sess.is_sysop:
            return HTTPResponse.forbidden()
        qp     = req.query_params
        search = qp.get("search")
        priv   = qp.get("privilege")
        limit  = min(int(qp.get("limit", "200")), 1000)
        users  = await self._store.list_users(search=search, privilege=priv, limit=limit)
        return HTTPResponse.json([_user_summary(u) for u in users])

    async def _get_user(self, req: HTTPRequest, sess, call: str) -> HTTPResponse:
        if sess is None:
            return HTTPResponse.forbidden()
        if not sess.is_sysop and sess.call != call.upper():
            return HTTPResponse.forbidden()
        user = await self._store.get_user(call)
        if user is None:
            return HTTPResponse.not_found()
        return HTTPResponse.json(_user_detail(user))

    async def _delete_user(self, req: HTTPRequest, sess, call: str) -> HTTPResponse:
        if sess is None or not sess.is_sysop:
            return HTTPResponse.forbidden()
        ok = await self._store.delete_user(call)
        if ok:
            await self._sessions.revoke_call(call)
        return HTTPResponse.json({"ok": ok})

    async def _set_privilege(self, req: HTTPRequest, sess, call: str) -> HTTPResponse:
        if sess is None or not sess.is_sysop:
            return HTTPResponse.forbidden()
        try:
            body = json.loads(req.body)
            priv = str(body.get("privilege", "")).strip()
        except (json.JSONDecodeError, AttributeError):
            return HTTPResponse.bad_request()
        if priv not in ("", PRIV_USER, PRIV_SYSOP):
            return HTTPResponse.bad_request("Invalid privilege level")
        ok = await self._store.set_privilege(call.upper(), priv)
        if ok:
            await self._sessions.revoke_call(call)
        return HTTPResponse.json({"ok": ok})

    async def _create_user(self, req: HTTPRequest, sess) -> HTTPResponse:
        if sess is None or not sess.is_sysop:
            return HTTPResponse.forbidden()
        try:
            body = json.loads(req.body)
            call     = str(body.get("call", "")).strip().upper()
            password = str(body.get("password", ""))
            privilege = str(body.get("privilege", PRIV_USER)).strip()
        except (json.JSONDecodeError, AttributeError):
            return HTTPResponse.bad_request("Invalid JSON")

        from ..auth import hash_password, is_valid_call
        if not call or not is_valid_call(call):
            return HTTPResponse.bad_request("Invalid callsign")
        if len(password) < 6:
            return HTTPResponse.bad_request("Password must be at least 6 characters")
        if privilege not in ("", PRIV_USER, PRIV_SYSOP):
            privilege = PRIV_USER

        existing = await self._store.get_user(call)
        if existing is not None:
            return HTTPResponse(
                status=409,
                headers={"content-type": "application/json"},
                body=json.dumps({"error": f"User {call} already exists"}).encode(),
            )

        from ..store.models import User as UserModel
        user = UserModel(call=call, privilege=privilege,
                         password_hash=hash_password(password))
        await self._store.upsert_user(user)
        LOG.info("web: sysop %s created user %s (priv=%s)", sess.call, call, privilege)
        return HTTPResponse.json({"call": call}, status=201)

    async def _reset_password(self, req: HTTPRequest, sess, call: str) -> HTTPResponse:
        if sess is None or not sess.is_sysop:
            return HTTPResponse.forbidden()
        try:
            body = json.loads(req.body)
            password = str(body.get("password", ""))
        except (json.JSONDecodeError, AttributeError):
            return HTTPResponse.bad_request("Invalid JSON")

        if len(password) < 6:
            return HTTPResponse.bad_request("Password must be at least 6 characters")

        user = await self._store.get_user(call.upper())
        if user is None:
            return HTTPResponse.not_found()

        from ..auth import hash_password
        user.password_hash = hash_password(password)
        await self._store.upsert_user(user)
        await self._sessions.revoke_call(call)
        LOG.info("web: sysop %s reset password for %s", sess.call, call)
        return HTTPResponse.json({"ok": True})

    # ------------------------------------------------------------------
    # Neighbor / config / wp / stats
    # ------------------------------------------------------------------

    async def _list_neighbors(self, req: HTTPRequest, sess) -> HTTPResponse:
        if sess is None or not sess.is_sysop:
            return HTTPResponse.forbidden()
        cfg_current = self._latest_config()
        stats_list = await self._store.list_neighbors()
        stats_map  = {n.call: n for n in stats_list}
        errors = await self._store.forward_errors()
        pending = await self._store.pending_delivery_counts(
            cfg_current.forward.neighbors, cfg_current.node.node_call,
        )
        result = []
        for cfg in cfg_current.forward.neighbors:
            st = stats_map.get(cfg.call)
            result.append({
                # Config fields
                "call":       cfg.call,
                "address":    cfg.address,
                "login_user": cfg.login_user,
                "has_login_password": bool(cfg.login_password),
                "inbound_host": cfg.inbound_host,
                "protocol":   cfg.protocol,
                "schedule":   cfg.schedule,
                "schedule_timezone": cfg.schedule_timezone,
                "reverse_poll_hours": cfg.reverse_poll_hours,
                "categories": cfg.categories,
                "bin_mode":   cfg.bin_mode,
                "enabled":    cfg.enabled,
                # Runtime stats
                "session_active":  st.session_active  if st else False,
                "msgs_sent":       st.msgs_sent        if st else 0,
                "msgs_received":   st.msgs_received    if st else 0,
                "last_connect_at": int(st.last_connect_at.timestamp()) if st and st.last_connect_at else None,
                "last_success_at": int(st.last_success_at.timestamp()) if st and st.last_success_at else None,
                "last_error": errors.get(cfg.call.upper(), ""),
                "pending": pending.get(cfg.call.upper(), 0),
            })
        return HTTPResponse.json(result)

    def _latest_config(self):
        from ..config import load_config
        try:
            return load_config(self._cfg.source_path)
        except FileNotFoundError:
            return self._cfg

    async def _change_config(self, change):
        from ..config import update_config
        cfg = await asyncio.to_thread(update_config, self._cfg.source_path, change)
        self._cfg = cfg
        return cfg

    async def _add_neighbor(self, req: HTTPRequest, sess) -> HTTPResponse:
        if sess is None or not sess.is_sysop:
            return HTTPResponse.forbidden()
        try:
            body = json.loads(req.body)
        except json.JSONDecodeError:
            return HTTPResponse.bad_request("Invalid JSON")
        call = str(body.get("call", "")).strip().upper()
        if not call:
            return HTTPResponse.bad_request("call required")
        if "schedule" in body:
            from ..forward.cron import valid as valid_schedule
            if not valid_schedule(str(body["schedule"])):
                return HTTPResponse.bad_request("Invalid five-field forward schedule")
        if "schedule_timezone" in body:
            from ..forward.cron import valid_timezone
            if not valid_timezone(str(body["schedule_timezone"])):
                return HTTPResponse.bad_request("Invalid schedule timezone")
        if "reverse_poll_hours" in body:
            try:
                poll_hours = int(body["reverse_poll_hours"])
            except (TypeError, ValueError):
                return HTTPResponse.bad_request("Invalid reverse poll interval")
            if not 0 <= poll_hours <= 168:
                return HTTPResponse.bad_request("Reverse poll interval must be 0 to 168 hours")
        from ..config import ForwardNeighborConfig
        n = ForwardNeighborConfig()
        object.__setattr__(n, "call", call)
        for field in ("address", "inbound_host", "protocol", "schedule", "schedule_timezone", "login_user", "login_password"):
            if field in body:
                object.__setattr__(n, field, str(body[field]))
        if "categories" in body:
            object.__setattr__(n, "categories", [str(x).upper() for x in body["categories"]])
        if "bin_mode" in body:
            object.__setattr__(n, "bin_mode", bool(body["bin_mode"]))
        if "enabled" in body:
            object.__setattr__(n, "enabled", bool(body["enabled"]))
        if "reverse_poll_hours" in body:
            object.__setattr__(n, "reverse_poll_hours", poll_hours)
        def add(cfg):
            if any(existing.call == call for existing in cfg.forward.neighbors):
                raise ValueError(f"Neighbor {call} already exists")
            cfg.forward.neighbors.append(n)
        try:
            await self._change_config(add)
        except ValueError as exc:
            return HTTPResponse.json({"error": str(exc)}, status=409)
        from .. import sysop_control
        asyncio.create_task(sysop_control.restart_core_later())
        LOG.info("web: %s added neighbor %s", sess.call, call)
        return HTTPResponse.json({"call": call}, status=201)

    async def _update_neighbor(self, req: HTTPRequest, sess, call: str) -> HTTPResponse:
        if sess is None or not sess.is_sysop:
            return HTTPResponse.forbidden()
        try:
            body = json.loads(req.body)
        except json.JSONDecodeError:
            return HTTPResponse.bad_request("Invalid JSON")
        if "schedule" in body:
            from ..forward.cron import valid as valid_schedule
            if not valid_schedule(str(body["schedule"])):
                return HTTPResponse.bad_request("Invalid five-field forward schedule")
        if "schedule_timezone" in body:
            from ..forward.cron import valid_timezone
            if not valid_timezone(str(body["schedule_timezone"])):
                return HTTPResponse.bad_request("Invalid schedule timezone")
        if "reverse_poll_hours" in body:
            try:
                poll_hours = int(body["reverse_poll_hours"])
            except (TypeError, ValueError):
                return HTTPResponse.bad_request("Invalid reverse poll interval")
            if not 0 <= poll_hours <= 168:
                return HTTPResponse.bad_request("Reverse poll interval must be 0 to 168 hours")
        def update(cfg):
            n = next((x for x in cfg.forward.neighbors if x.call == call), None)
            if n is None:
                raise ValueError("neighbor not found")
            for field in ("address", "inbound_host", "protocol", "schedule", "schedule_timezone", "login_user"):
                if field in body:
                    object.__setattr__(n, field, str(body[field]))
            if body.get("login_password"):
                object.__setattr__(n, "login_password", str(body["login_password"]))
            if body.get("clear_login_password") is True:
                object.__setattr__(n, "login_password", "")
            if "categories" in body:
                object.__setattr__(n, "categories", [str(x).upper() for x in body["categories"]])
            if "bin_mode" in body:
                object.__setattr__(n, "bin_mode", bool(body["bin_mode"]))
            if "enabled" in body:
                object.__setattr__(n, "enabled", bool(body["enabled"]))
            if "reverse_poll_hours" in body:
                object.__setattr__(n, "reverse_poll_hours", poll_hours)
        try:
            await self._change_config(update)
        except ValueError:
            return HTTPResponse.not_found()
        from .. import sysop_control
        asyncio.create_task(sysop_control.restart_core_later())
        LOG.info("web: %s updated neighbor %s", sess.call, call)
        return HTTPResponse.json({"ok": True})

    async def _delete_neighbor(self, req: HTTPRequest, sess, call: str) -> HTTPResponse:
        if sess is None or not sess.is_sysop:
            return HTTPResponse.forbidden()
        def delete(cfg):
            before = cfg.forward.neighbors
            after = [n for n in before if n.call != call]
            if len(after) == len(before):
                raise ValueError("neighbor not found")
            cfg.forward.neighbors = after
        try:
            await self._change_config(delete)
        except ValueError:
            return HTTPResponse.not_found()
        from .. import sysop_control
        asyncio.create_task(sysop_control.restart_core_later())
        LOG.info("web: %s deleted neighbor %s", sess.call, call)
        return HTTPResponse.json({"ok": True})

    async def _connect_neighbor(self, req: HTTPRequest, sess, call: str) -> HTTPResponse:
        if sess is None or not sess.is_sysop:
            return HTTPResponse.forbidden()
        current = self._latest_config()
        neighbor = next(
            (n for n in current.forward.neighbors if n.call == call and n.enabled),
            None,
        )
        if neighbor is None:
            return HTTPResponse.not_found()
        from ..forward.session import ForwardSession, _RF_CALL
        LOG.info("web: %s triggered immediate forward session with %s", sess.call, call)
        try:
            if _RF_CALL.fullmatch(neighbor.address.upper()):
                from ..forward.control import request_connect
                sent, received = await request_connect(current, call)
            else:
                session = ForwardSession(current, self._store, neighbor)
                sent, received = await session.run_outgoing()
                await self._store.record_forward_result(call, sent=sent, received=received)
        except Exception as exc:
            await self._store.record_forward_result(call, error=str(exc))
            LOG.warning("web: immediate forward to %s failed: %s", call, exc)
            return HTTPResponse.json({"ok": False, "error": str(exc)}, status=502)
        return HTTPResponse.json({"ok": True, "sent": sent, "received": received})

    async def _wp_lookup(self, req: HTTPRequest, sess) -> HTTPResponse:
        if sess is None:
            return HTTPResponse.forbidden()
        call = req.query_params.get("call", "").strip().upper()
        if not call:
            count = await self._store.count_wp_entries()
            return HTTPResponse.json({"count": count})
        entry = await self._store.get_wp_entry(call)
        if entry is None:
            return HTTPResponse.not_found(f"No WP entry for {call}")
        return HTTPResponse.json({
            "call":      entry.call,
            "home_bbs":  entry.home_bbs,
            "name":      entry.name,
            "source_bbs": entry.source_bbs,
            "updated_at": int(entry.updated_at.timestamp()),
        })

    async def _stats(self, req: HTTPRequest, sess) -> HTTPResponse:
        if sess is None:
            return HTTPResponse.forbidden()
        total   = await self._store.count_messages()
        new_p   = await self._store.count_messages(msg_type=MSG_PRIVATE,  status=STATUS_NEW)
        new_b   = await self._store.count_messages(msg_type=MSG_BULLETIN, status=STATUS_NEW)
        new_t   = await self._store.count_messages(msg_type=MSG_NTS,      status=STATUS_NEW)
        held    = await self._store.count_messages(status=STATUS_HELD)
        users   = len(await self._store.list_users())
        wp      = await self._store.count_wp_entries()
        cfg     = self._latest_config()

        # Recent messages (newest 10)
        recent_msgs = await self._store.list_messages(limit=20, reverse=True)
        recent_msgs_out = [_msg_summary(m) for m in reversed(recent_msgs)]

        # Recent logins (last 10 users by last_login_at)
        all_users = await self._store.list_users(limit=200)
        logged_in = [u for u in all_users if u.last_login_at]
        logged_in.sort(key=lambda u: u.last_login_at, reverse=True)
        recent_logins = [
            {
                "call":       u.call,
                "last_login": int(u.last_login_at.timestamp()),
                "peer":       u.last_login_peer,
            }
            for u in logged_in[:20]
        ]

        # Neighbor status from configured neighbors merged with runtime state
        nbr_cfg  = cfg.forward.neighbors
        nbr_rt   = {n.call: n for n in await self._store.list_neighbors()}
        fwd_errors = await self._store.forward_errors()
        neighbors_out = []
        for nc in nbr_cfg:
            rt = nbr_rt.get(nc.call)
            neighbors_out.append({
                "call":           nc.call,
                "enabled":        nc.enabled,
                "last_connect":   int(rt.last_connect_at.timestamp()) if rt and rt.last_connect_at else None,
                "msgs_sent":      rt.msgs_sent     if rt else 0,
                "msgs_received":  rt.msgs_received if rt else 0,
                "last_success":   int(rt.last_success_at.timestamp()) if rt and rt.last_success_at else None,
                "active":         bool(rt.session_active) if rt else False,
                "last_error":     fwd_errors.get(nc.call, ""),
            })

        return HTTPResponse.json({
            "node":          cfg.node.node_call,
            "qth":           cfg.node.qth,
            "version":       __version__,
            "messages":      {"total": total, "new_private": new_p,
                              "new_bulletin": new_b, "new_nts": new_t, "held": held},
            "users":         users,
            "wp_entries":    wp,
            "recent_messages": recent_msgs_out,
            "recent_logins":   recent_logins,
            "neighbors":       neighbors_out,
        })

    async def _conference_status(self, req: HTTPRequest, sess) -> HTTPResponse:
        if sess is None:
            return HTTPResponse.forbidden()
        if self._conf_hub is None:
            return HTTPResponse.json({"available": False, "rooms": {}})
        snapshot = self._conf_hub.rooms_snapshot()
        rooms_out = {name: {"members": members, "count": len(members)}
                     for name, members in snapshot.items()}
        return HTTPResponse.json({"available": True, "rooms": rooms_out})

    async def _sysop_status(self, req: HTTPRequest, sess) -> HTTPResponse:
        if sess is None or not sess.is_sysop:
            return HTTPResponse.forbidden()
        from .. import sysop_control
        cfg = self._latest_config()
        core, web = await asyncio.gather(
            sysop_control.core_running(), sysop_control.web_status(),
        )
        return HTTPResponse.json({
            "core_running": core,
            "web": web,
            "public": cfg.public_web.enabled,
            "forward": cfg.forward.enabled,
            "beacon": cfg.beacon.enabled,
            "pactor": cfg.pactor.enabled,
            "radio": cfg.kiss.transport,
            "forward_errors": await self._store.forward_errors(),
        })

    async def _direwolf(self, req: HTTPRequest, sess) -> HTTPResponse:
        if sess is None or not sess.is_sysop:
            return HTTPResponse.forbidden()
        from ..direwolf import direwolf_report, probe_kiss
        cfg = self._latest_config()
        k = cfg.kiss
        if k.transport == "kiss_tcp":
            reach = await probe_kiss(k.tcp_host or "127.0.0.1", k.tcp_port)
        else:
            reach = {"ok": False, "off": True}
        return HTTPResponse.json(direwolf_report(
            kiss_cfg=k, host=k.tcp_host or "127.0.0.1", port=k.tcp_port, conf_path=k.direwolf_conf,
            node_call=cfg.node.node_call, reachable=reach,
            app_beacons=cfg.beacon.enabled, app_name="pyPBBS",
        ))

    async def _sa818(self, req: HTTPRequest, sess, m: str, p: str) -> HTTPResponse:
        """SA818 radio module page: saved settings, read the radio, program it."""
        if sess is None or not sess.is_sysop:
            return HTTPResponse.forbidden()
        from .. import sa818
        if m == "GET" and p == "/api/sysop/sa818":
            return HTTPResponse.json(await asyncio.to_thread(sa818.report))
        if m == "POST" and p == "/api/sysop/sa818/query":
            return HTTPResponse.json(await asyncio.to_thread(sa818.console_query))
        if m == "POST" and p == "/api/sysop/sa818/program":
            try:
                body = json.loads(req.body or b"{}")
            except ValueError:
                body = None
            if not isinstance(body, dict):
                return HTTPResponse.bad_request("Bad request.")
            result = await asyncio.to_thread(sa818.console_program, body)
            if result.get("ok"):
                c = result["config"]
                LOG.info("SA818 programmed by %s: rx %s tx %s tones %s/%s squelch %s %s",
                         sess.call, c["RX"], c["TX"], c["TX_TONE"], c["RX_TONE"], c["SQUELCH"], c["BW"])
            return HTTPResponse.json(result)
        return HTTPResponse.not_found()

    async def _direwolf_apply(self, req: HTTPRequest, sess) -> HTTPResponse:
        if sess is None or not sess.is_sysop:
            return HTTPResponse.forbidden()
        from ..direwolf import apply_kiss_params
        k = self._latest_config().kiss
        if k.transport != "kiss_tcp":
            return HTTPResponse.json({"ok": False, "error": "The radio transport is not KISS over TCP."})
        return HTTPResponse.json(await apply_kiss_params(k.tcp_host or "127.0.0.1", k.tcp_port, k, k.default_port))

    def _upgrade_paths(self):
        from ..upgrade_manager import repo_root_from_config, source_repo_root, upgrade_paths
        root = repo_root_from_config(getattr(self._cfg, "source_path", None))
        return upgrade_paths(root), source_repo_root(root)

    async def _upgrade_status(self, req: HTTPRequest, sess) -> HTTPResponse:
        if sess is None or not sess.is_sysop:
            return HTTPResponse.forbidden()
        from ..upgrade_manager import detect_upgrade_availability, read_upgrade_status
        paths, source = self._upgrade_paths()
        # git ls-remote reaches GitHub: keep it off the event loop.
        availability = await asyncio.to_thread(detect_upgrade_availability, source, __version__)
        return HTTPResponse.json({
            "status": read_upgrade_status(paths.status_path),
            "availability": availability,
            "source_repo_root": str(source),
            "log_path": str(paths.log_path),
            "service_unit": "pypbbs-upgrade.service",
            "watch_unit": "pypbbs-upgrade.path",
        })

    async def _queue_upgrade(self, req: HTTPRequest, sess) -> HTTPResponse:
        if sess is None or not sess.is_sysop:
            return HTTPResponse.forbidden()
        from ..upgrade_manager import queue_upgrade_request, read_upgrade_status
        try:
            body = json.loads(req.body or b"{}")
        except (json.JSONDecodeError, UnicodeDecodeError):
            return HTTPResponse.bad_request("Invalid JSON")
        user = await self._store.get_user(sess.call)
        if user is None or user.privilege != PRIV_SYSOP or not user.password_hash or not verify_password(str(body.get("password", "")), user.password_hash):
            LOG.warning("web: upgrade reauthentication failed for %s", sess.call)
            return HTTPResponse.bad_request("Current password is incorrect")
        paths, source = self._upgrade_paths()
        if read_upgrade_status(paths.status_path).get("state") == "running":
            return HTTPResponse.json({"error": "An upgrade is already running"}, status=409)
        request = queue_upgrade_request(
            paths.request_path, requested_by=sess.call,
            current_version=__version__, source_repo_root=str(source),
        )
        LOG.warning("web: %s queued a software upgrade from %s", sess.call, __version__)
        return HTTPResponse.json({"ok": True, "queued": True, "request": request})

    async def _sysop_control(self, req: HTTPRequest, sess) -> HTTPResponse:
        if sess is None or not sess.is_sysop:
            return HTTPResponse.forbidden()
        try:
            body = json.loads(req.body)
        except (json.JSONDecodeError, UnicodeDecodeError):
            return HTTPResponse.bad_request("Invalid JSON")
        feature = str(body.get("feature", "")).upper()
        action = str(body.get("action", "")).upper()
        password = str(body.get("password", ""))
        if feature not in ("PUBLIC", "FORWARD", "BEACON", "PACTOR", "RADIO"):
            return HTTPResponse.bad_request("Unknown feature")
        if action not in (("OFF", "KISS_SERIAL", "KISS_TCP") if feature == "RADIO" else ("ON", "OFF")):
            return HTTPResponse.bad_request("Unknown action")
        user = await self._store.get_user(sess.call)
        if user is None or user.privilege != PRIV_SYSOP or not user.password_hash or not verify_password(password, user.password_hash):
            LOG.warning("web: SYSOP control reauthentication failed for %s", sess.call)
            return HTTPResponse.bad_request("Current password is incorrect")

        before = self._latest_config()
        old = (before.kiss.transport if feature == "RADIO" else {
            "PUBLIC": before.public_web.enabled,
            "FORWARD": before.forward.enabled,
            "BEACON": before.beacon.enabled,
            "PACTOR": before.pactor.enabled,
        }[feature])

        def change(cfg):
            enabled = action == "ON"
            if feature == "PUBLIC":
                cfg.public_web.enabled = enabled
            elif feature == "FORWARD":
                cfg.forward.enabled = enabled
            elif feature == "BEACON":
                cfg.beacon.enabled = enabled
            elif feature == "PACTOR":
                if enabled and not cfg.pactor.device:
                    raise ValueError("Configure the PACTOR device first")
                cfg.pactor.enabled = enabled
            elif feature == "RADIO":
                if action == "KISS_SERIAL" and not cfg.kiss.device:
                    raise ValueError("Configure the serial KISS device first")
                if action == "KISS_TCP" and not cfg.kiss.tcp_host:
                    raise ValueError("Configure the KISS TCP host first")
                cfg.kiss.transport = "disabled" if action == "OFF" else action.lower()

        try:
            await self._change_config(change)
        except ValueError as exc:
            return HTTPResponse.bad_request(str(exc))
        from .. import sysop_control
        restart = feature != "PUBLIC"
        if restart:
            asyncio.create_task(sysop_control.restart_core_later())
        LOG.info("web: SYSOP %s changed %s from %s to %s", sess.call, feature, old, action)
        return HTTPResponse.json({"ok": True, "core_restarting": restart})

    async def _get_config(self, req: HTTPRequest, sess) -> HTTPResponse:
        if sess is None or not sess.is_sysop:
            return HTTPResponse.forbidden()
        current = self._latest_config()
        n, k, b = current.node, current.kiss, current.beacon
        return HTTPResponse.json({
            "node": {
                "node_call": n.node_call, "node_alias": n.node_alias,
                "owner_name": n.owner_name, "qth": n.qth, "node_locator": n.node_locator,
                "branding_name": n.branding_name, "support_contact": n.support_contact,
                "website_url": n.website_url, "motd": n.motd,
                "welcome_title": n.welcome_title, "welcome_body": n.welcome_body,
                "login_tip": n.login_tip,
                "ax25_auto_login": n.ax25_auto_login,
                "rf_sysop_challenge_len": n.rf_sysop_challenge_len,
                "require_password": n.require_password,
            },
            # Passphrases are never sent back: only which callsigns have one.
            "rf_sysop_calls": sorted(n.rf_sysop_passphrases),
            "radio": {
                "transport": k.transport, "tcp_host": k.tcp_host, "tcp_port": k.tcp_port,
                "device": k.device, "baud": k.baud, "paclen": k.paclen,
                "maxframe": k.maxframe, "connect_banner_delay": k.connect_banner_delay,
                "txdelay_ms": k.txdelay_ms, "txtail_ms": k.txtail_ms, "persist": k.persist,
                "slottime_ms": k.slottime_ms, "direwolf_conf": k.direwolf_conf,
            },
            "beacon": {
                "enabled": b.enabled, "text": b.text,
                "interval_seconds": b.interval_seconds, "path": b.path,
            },
        })

    async def _set_config(self, req: HTTPRequest, sess) -> HTTPResponse:
        if sess is None or not sess.is_sysop:
            return HTTPResponse.forbidden()
        try:
            body = json.loads(req.body)
            if not isinstance(body, dict):
                raise ValueError
        except (json.JSONDecodeError, ValueError):
            return HTTPResponse.bad_request()
        try:
            changes = _validate_config_body(body)
        except ValueError as exc:
            return HTTPResponse.bad_request(str(exc))

        def edit(cfg):
            for section, field_name, value in changes["fields"]:
                object.__setattr__(getattr(cfg, section), field_name, value)
            phrases = dict(cfg.node.rf_sysop_passphrases)
            for call, phrase in changes["passphrases"].items():
                if phrase:
                    phrases[call] = phrase
                else:
                    phrases.pop(call, None)
            object.__setattr__(cfg.node, "rf_sysop_passphrases", phrases)

        await self._change_config(edit)
        from .. import sysop_control
        asyncio.create_task(sysop_control.restart_core_later())
        LOG.info("web: %s updated node settings (%s)", sess.call,
                 ", ".join(sorted({f"{s}.{f}" for s, f, _ in changes["fields"]}
                                  | {f"rf_sysop[{c}]" for c in changes["passphrases"]})) or "no changes")
        return HTTPResponse.json({"ok": True})


_TEXT_FIELDS = {
    "node": ("owner_name", "qth", "node_locator", "branding_name", "support_contact",
             "website_url", "motd", "welcome_title", "welcome_body", "login_tip"),
    "beacon": ("text", "path"),
    "kiss": ("tcp_host", "device", "direwolf_conf"),
}
_INT_FIELDS = {   # section -> field -> (min, max)
    "node": {"rf_sysop_challenge_len": (3, 12)},
    "kiss": {"tcp_port": (1, 65535), "baud": (1200, 115200), "paclen": (32, 256),
             "maxframe": (1, 7), "txdelay_ms": (0, 2550), "txtail_ms": (0, 2550),
             "persist": (0, 255), "slottime_ms": (0, 2550)},
    "beacon": {"interval_seconds": (60, 86400)},
}
_TRANSPORTS = ("disabled", "kiss_tcp", "kiss_serial", "afsk")


def _validate_config_body(body: dict) -> dict:
    """Turn a console POST into (section, field, value) changes; ValueError on bad input."""
    from ..auth import is_valid_call
    fields: list[tuple[str, str, object]] = []
    node = body.get("node") or {}
    radio = body.get("radio") or {}
    beacon = body.get("beacon") or {}
    sources = {"node": node, "kiss": radio, "beacon": beacon}

    for section, names in _TEXT_FIELDS.items():
        for name in names:
            if name in sources[section]:
                fields.append((section, name, str(sources[section][name])[:2000]))
    for section, limits in _INT_FIELDS.items():
        for name, (lo, hi) in limits.items():
            if name in sources[section]:
                try:
                    value = int(sources[section][name])
                except (TypeError, ValueError):
                    raise ValueError(f"{name} must be a whole number")
                if not lo <= value <= hi:
                    raise ValueError(f"{name} must be between {lo} and {hi}")
                fields.append((section, name, value))
    for name in ("node_call", "node_alias"):
        if name in node:
            value = str(node[name]).strip().upper()
            if name == "node_call" and not is_valid_call(value.split("-")[0]):
                raise ValueError("Node callsign is not a valid callsign")
            if not value or len(value) > 9:
                raise ValueError(f"{name} must be 1-9 characters")
            fields.append(("node", name, value))
    if "ax25_auto_login" in node:
        fields.append(("node", "ax25_auto_login", bool(node["ax25_auto_login"])))
    if "transport" in radio:
        if radio["transport"] not in _TRANSPORTS:
            raise ValueError("Unknown radio transport")
        fields.append(("kiss", "transport", radio["transport"]))
    if "connect_banner_delay" in radio:
        try:
            delay = float(radio["connect_banner_delay"])
        except (TypeError, ValueError):
            raise ValueError("connect_banner_delay must be a number")
        if not 0 <= delay <= 15:
            raise ValueError("connect_banner_delay must be between 0 and 15 seconds")
        fields.append(("kiss", "connect_banner_delay", delay))
    if "enabled" in beacon:
        fields.append(("beacon", "enabled", bool(beacon["enabled"])))

    passphrases: dict[str, str] = {}
    for call, phrase in (body.get("rf_sysop_passphrases") or {}).items():
        call = str(call).strip().upper()
        if not is_valid_call(call):
            raise ValueError(f"{call or '(blank)'} is not a valid callsign")
        phrase = str(phrase or "")
        if phrase and len([c for c in phrase if not c.isspace()]) < 18:
            raise ValueError("RF SysOp passphrases need at least 18 non-space characters")
        passphrases[call] = phrase
    return {"fields": fields, "passphrases": passphrases}


# ---------------------------------------------------------------------------
# Serialisation helpers
# ---------------------------------------------------------------------------

def _msg_summary(m: Message) -> dict:
    return {
        "id":         m.id,
        "bid":        m.bid,
        "type":       m.msg_type,
        "status":     m.status,
        "from_call":  m.from_call,
        "to_call":    m.to_call,
        "at_bbs":     m.at_bbs,
        "subject":    m.subject,
        "size":       m.size,
        "created_at": int(m.created_at.timestamp()) if m.created_at else 0,
    }

def _msg_detail(m: Message) -> dict:
    d = _msg_summary(m)
    d["body"]         = m.body
    d["forward_path"] = m.forward_path
    d["read_by"]      = m.read_by
    d["read_at"]      = int(m.read_at.timestamp()) if m.read_at else None
    d["expires_at"]   = int(m.expires_at.timestamp()) if m.expires_at else None
    d["edited_by"]    = m.edited_by
    d["edited_at"]    = int(m.edited_at.timestamp()) if m.edited_at else None
    return d

def _user_summary(u) -> dict:
    return {
        "call":         u.call,
        "display_name": u.display_name,
        "privilege":    u.privilege,
        "home_bbs":     u.home_bbs,
        "last_seen":    int(u.last_seen.timestamp()) if u.last_seen else 0,
        "last_login_at": int(u.last_login_at.timestamp()) if u.last_login_at else None,
        "last_login_peer": u.last_login_peer,
    }

def _user_detail(u) -> dict:
    d = _user_summary(u)
    d.update({
        "email":      u.email,
        "address":    u.address,
        "locator":    u.locator,
        "city":       u.city,
        "zip_code":   u.zip_code,
        "msg_base":   u.msg_base,
        "page_length":u.page_length,
        "expert_mode":u.expert_mode,
        "language":   u.language,
        "created_at": int(u.created_at.timestamp()) if u.created_at else 0,
    })
    return d
