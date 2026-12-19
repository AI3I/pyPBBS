"""AX.25 frame router — demultiplexes frames to connections and sessions.

The router sits between the KISS TNC link and the application layer:

    KissLink ──► AX25Router ──► AX25Connection(s) ──► BBSSession(s)

Responsibilities:
  - Accept raw AX.25 frames from the KISS link, tagged with their KISS port
  - Match frames to existing connections by remote callsign
  - Accept incoming SABM frames to create new server-mode connections
  - Spawn a BBSSession task for each new connected station
  - Route outbound frames back to the KISS link on the correct port
  - Send UI beacons and local-originated UI frames on demand
  - Maintain a heard-station log for sysop visibility

Multi-port KISS (Dire Wolf multi-channel)
-----------------------------------------
Each received frame carries a KISS *port* (0–5) that identifies which
radio channel it arrived on.  The router records the port for each remote
callsign and wraps ``send_frame_cb`` to inject the same port for all
outgoing frames to that station.  This ensures that, for example, a
station connecting via the HF channel (port 1) receives replies on the
HF channel rather than VHF (port 0).
"""
from __future__ import annotations

import asyncio
import logging
from collections import deque
from datetime import datetime, timezone
from typing import Callable, Awaitable, TYPE_CHECKING

from .frame import AX25Address, AX25Frame, FrameType
from .connection import AX25Connection, ConnState, T1_DEFAULT
from .stream import AX25Reader, AX25Writer, AX25Meta
from ..access_policy import CHANNEL_AX25
from ..activity import ACTIVITY, Activity

if TYPE_CHECKING:
    from ..config import AppConfig
    from ..store.store import BBSStore
    from ..strings import StringCatalog
    from ..transport.conference import ConferenceHubManager

LOG = logging.getLogger(__name__)

# Type alias: send_cb(frame, kiss_port)
SendFrameCb = Callable[[AX25Frame, int], Awaitable[None]]

# Maximum entries in the heard-station deque
_HEARD_MAX = 200


class AX25Router:
    """Demultiplexes AX.25 frames and manages connection lifecycle."""

    def __init__(
        self,
        cfg: AppConfig,
        store: BBSStore,
        strings: StringCatalog,
        send_frame_cb: SendFrameCb,
        conference_hub: ConferenceHubManager | None = None,
        activity: Activity | None = None,
    ) -> None:
        self._cfg      = cfg
        self._store    = store
        self._strings  = strings
        self._send_cb  = send_frame_cb
        self._conf_hub = conference_hub

        self._local_addr = AX25Address.parse(cfg.node.node_call)
        self._default_port = int(cfg.kiss.default_port)
        # Active connections keyed by remote callsign string
        self._connections: dict[str, AX25Connection] = {}
        self._session_tasks: dict[str, asyncio.Task] = {}
        # KISS port on which each remote was last heard
        self._conn_port: dict[str, int] = {}
        # Heard-station log: (utc_timestamp, callsign, port)
        self._activity = activity if activity is not None else ACTIVITY

    # ------------------------------------------------------------------
    # Called by the KISS link for every received AX.25 frame
    # ------------------------------------------------------------------

    async def handle_frame(self, frame: AX25Frame, port: int = 0) -> None:
        # Record every heard station (even those not addressed to us)
        self._activity.note(str(frame.src).upper(), f"RF{port}")

        # Only process frames addressed to our node
        if not frame.dest.matches(self._local_addr):
            alias = self._cfg.node.node_alias
            if alias and not AX25Address.parse(alias).matches(frame.dest):
                return

        src_key = str(frame.src).upper()
        ft = frame.frame_type

        if ft == FrameType.UI:
            LOG.debug("ax25: UI from %s port=%d info=%r",
                      src_key, port, frame.info[:40])
            return

        if ft == FrameType.SABM:
            await self._handle_sabm(frame, src_key, port)
            return

        conn = self._connections.get(src_key)
        if conn is None:
            # Disconnected mode: answer commands with DM, but never responses (UA, DM,
            # RR res, ...) — answering those is how two stations end up in a loop.
            if not frame.dest.ch or frame.src.ch or ft in (FrameType.UA, FrameType.DM):
                LOG.debug("ax25: ignoring %s response from unknown station %s", ft, src_key)
                return
            LOG.debug("ax25: frame from unknown station %s — sending DM", src_key)
            await self._send_cb(AX25Frame.dm(
                AX25Address(frame.src.callsign, frame.src.ssid),
                AX25Address(self._local_addr.callsign, self._local_addr.ssid),
                final=frame.pf,
            ), port)
            return

        await conn.handle_frame(frame)

    def _t1(self) -> float:
        """T1 for a new link. T1 starts when a frame is handed to the TNC, so allow two
        full-length frames at 1200 bit/s (8 bits per byte) plus TXDELAY and turnaround."""
        return max(T1_DEFAULT, self._cfg.kiss.paclen * 8 / 1200 * 2 + 4.0)

    async def _handle_sabm(
        self,
        frame: AX25Frame,
        src_key: str,
        port: int,
    ) -> None:
        existing = self._connections.get(src_key)

        if existing is not None and existing.state == ConnState.CONNECTED:
            # Duplicate SABM on a live link: the connection re-acknowledges it and keeps
            # the session (one banner, no lost or doubled data).
            await existing.handle_frame(frame)
            return
        if existing is not None:
            existing.abandon()   # stale link from an earlier session: drop it quietly

        # Cancel any lingering task from a previous session with this station
        old_task = self._session_tasks.pop(src_key, None)
        if old_task and not old_task.done():
            old_task.cancel()

        # New connection — record which port this station is on
        self._conn_port[src_key] = port
        local  = AX25Address(self._local_addr.callsign, self._local_addr.ssid)
        remote = AX25Address(frame.src.callsign, frame.src.ssid)

        # Wrap send_cb to pin the KISS port for this connection
        conn_port = port
        async def _port_send(f: AX25Frame) -> None:
            await self._send_cb(f, conn_port)

        conn = AX25Connection(
            local_addr=local,
            remote_addr=remote,
            send_frame_cb=_port_send,
            t1=self._t1(),
            paclen=self._cfg.kiss.paclen,
            maxframe=self._cfg.kiss.maxframe,
        )
        self._connections[src_key] = conn

        await conn.handle_frame(frame)

        task = asyncio.create_task(
            self._run_session(conn, src_key),
            name=f"ax25-{src_key}",
        )
        self._session_tasks[src_key] = task
        task.add_done_callback(lambda t: self._cleanup(src_key, t))
        LOG.info("ax25: new connection from %s port=%d (%d active)",
                 src_key, port, len(self._connections))

    async def _run_session(self, conn: AX25Connection, src_key: str) -> None:
        from ..session.session import BBSSession

        # Let the UA go out on its own before anything else is queued: a long UA+banner
        # transmission outlasts short peer connect timers and provokes repeated SABMs.
        # The pause runs from the most recent SABM, so duplicate SABMs (peer connect
        # timer firing before our UA arrived) push the banner back instead of doubling it.
        delay = self._cfg.kiss.connect_banner_delay
        loop = asyncio.get_running_loop()
        while delay > 0:
            wait = delay - (loop.time() - conn.last_sabm_at)
            if wait <= 0:
                break
            await asyncio.sleep(wait)
        if conn.state != ConnState.CONNECTED:
            return

        meta   = AX25Meta(src_key)
        reader = AX25Reader(conn, meta)
        writer = AX25Writer(conn)

        neighbor = next(
            (n for n in self._cfg.forward.neighbors
             if n.enabled and n.call.upper() == src_key), None,
        )
        if self._cfg.forward.enabled and neighbor is not None:
            from ..forward.session import ForwardSession, _RFReader, _RFWriter
            try:
                sent, received = await ForwardSession(
                    self._cfg, self._store, neighbor,
                ).run_incoming(_RFReader(reader), _RFWriter(writer))
                await self._store.record_forward_result(src_key, sent=sent, received=received)
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                await self._store.record_forward_result(src_key, error=str(exc))
                LOG.exception("ax25: forwarding session failed for %s", src_key)
            return

        router_ref = self
        session = BBSSession(
            reader, writer, meta, self._cfg, self._store, self._strings,
            heard_provider=lambda: router_ref.heard_stations,
            conference_hub=self._conf_hub,
            router=self,
        )
        try:
            await session.run()
        except asyncio.CancelledError:
            pass
        except Exception:
            LOG.exception("ax25: unhandled error in session for %s", src_key)
        finally:
            if conn.state == ConnState.CONNECTED:
                await conn.disconnect()
            # Stay registered until the DISC is answered, so the peer's UA reaches this
            # link (and stops its DISC retries) instead of arriving at an empty router.
            if conn.state == ConnState.AWAITING_RELEASE:
                await conn.wait_released(timeout=self._t1() * 5)

    def _cleanup(self, src_key: str, task: asyncio.Task | None = None) -> None:
        if task is not None and self._session_tasks.get(src_key) is not task:
            return   # a replaced (older) session finishing: leave the current one alone
        self._connections.pop(src_key, None)
        self._session_tasks.pop(src_key, None)
        self._conn_port.pop(src_key, None)
        LOG.info("ax25: session for %s ended", src_key)

    # ------------------------------------------------------------------
    # Outbound UI frame (beacon, etc.)
    # ------------------------------------------------------------------

    async def send_ui(
        self,
        dest: str,
        info: bytes,
        via: list[str] | None = None,
        port: int | None = None,
    ) -> None:
        dest_addr = AX25Address.parse(dest)
        src_addr  = AX25Address(self._local_addr.callsign, self._local_addr.ssid)
        reps      = [AX25Address.parse(v) for v in (via or [])]
        frame = AX25Frame.ui(dest_addr, src_addr, info, repeaters=reps)
        tx_port = self._default_port if port is None else port
        await self._send_cb(frame, tx_port)

    async def connect_outgoing(self, call: str, port: int | None = None) -> AX25Connection:
        """Open an AX.25 connection for an outbound forwarding session."""
        remote = AX25Address.parse(call)
        key = str(remote).upper()
        if key in self._connections:
            raise RuntimeError(f"AX.25 connection already active for {key}")
        tx_port = self._default_port if port is None else port

        async def _port_send(frame: AX25Frame) -> None:
            await self._send_cb(frame, tx_port)

        conn = AX25Connection(
            local_addr=self._local_addr,
            remote_addr=remote,
            send_frame_cb=_port_send,
            t1=self._t1(),
            paclen=self._cfg.kiss.paclen,
            maxframe=self._cfg.kiss.maxframe,
        )
        self._connections[key] = conn
        self._conn_port[key] = tx_port
        try:
            if not await asyncio.wait_for(conn.connect(), timeout=30):
                raise ConnectionError(f"AX.25 connect rejected by {key}")
            return conn
        except BaseException:
            self._cleanup(key)
            raise

    async def close_outgoing(self, conn: AX25Connection) -> None:
        key = str(conn.remote_addr).upper()
        try:
            await conn.disconnect()
            await asyncio.wait_for(conn._disconnected_event.wait(), timeout=10)
        except asyncio.TimeoutError:
            LOG.warning("ax25: disconnect from %s timed out", key)
        finally:
            self._cleanup(key)

    # ------------------------------------------------------------------
    # Status / visibility
    # ------------------------------------------------------------------

    @property
    def active_connections(self) -> list[str]:
        return list(self._connections.keys())

    @property
    def heard_stations(self) -> list[tuple[datetime, str, str]]:
        """Heard stations (RF and Telnet) as (last_heard_utc, callsign, via)."""
        return self._activity.heard_stations()

    def heard_count(self, call: str, via: str) -> int:
        return self._activity.heard_count(call, via)
