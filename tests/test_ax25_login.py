"""AX.25 sessions log in as the link's source callsign (ax25_auto_login)."""
from __future__ import annotations

from unittest.mock import AsyncMock, MagicMock

import pytest

from pypbbs.ax25.stream import AX25Meta
from pypbbs.session.session import BBSSession


def _session(cfg, store, strings, meta):
    s = BBSSession(MagicMock(), MagicMock(), meta, cfg, store, strings)
    s.send = AsyncMock()
    return s


async def test_ax25_logs_in_as_link_callsign_without_prompts(cfg, store, strings):
    s = _session(cfg, store, strings, AX25Meta("AI3I-7"))
    s._readline = AsyncMock(side_effect=AssertionError("must not prompt on RF"))
    assert await s._authenticate()
    assert s._user.call == "AI3I"            # SSID stripped: one mailbox per station
    assert not s.password_authenticated      # sysop commands stay locked
    assert (await store.get_user("AI3I")) is not None


async def test_ax25_auto_login_can_be_disabled(cfg, store, strings):
    object.__setattr__(cfg.node, "ax25_auto_login", False)
    s = _session(cfg, store, strings, AX25Meta("AI3I"))
    s._readline = AsyncMock(return_value="B")   # answer the callsign prompt with B
    assert not await s._authenticate()
    s._readline.assert_awaited()


async def test_telnet_still_prompts(cfg, store, strings):
    meta = MagicMock(); meta.peer = "127.0.0.1"; meta.channel = "telnet"
    s = _session(cfg, store, strings, meta)
    s._readline = AsyncMock(return_value="B")
    assert not await s._authenticate()
    s._readline.assert_awaited()
