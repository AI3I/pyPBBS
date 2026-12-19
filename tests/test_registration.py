"""RF registration codes and Telnet redemption."""
from __future__ import annotations

import time

from pypbbs import registration
from pypbbs.command.engine import CommandEngine
from pypbbs.store.models import User


async def _user(store, call="AI3I"):
    await store.upsert_user(User(call=call, privilege="user"))


async def test_code_is_single_use(store):
    await _user(store)
    code = await registration.issue(store, "AI3I")
    assert await registration.pending(store, "AI3I")
    assert await registration.redeem(store, "AI3I", code.lower())
    assert not await registration.redeem(store, "AI3I", code), "consumed"


async def test_three_wrong_tries_discard_code(store):
    await _user(store)
    code = await registration.issue(store, "AI3I")
    for _ in range(3):
        assert not await registration.redeem(store, "AI3I", "WRONG1")
    assert not await registration.redeem(store, "AI3I", code)


async def test_expired_code_rejected(store, monkeypatch):
    await _user(store)
    code = await registration.issue(store, "AI3I")
    monkeypatch.setattr(time, "time", lambda: 10**12)
    assert not await registration.pending(store, "AI3I")
    assert not await registration.redeem(store, "AI3I", code)


async def test_codes_are_per_callsign(store):
    await _user(store); await _user(store, "W1XYZ")
    code = await registration.issue(store, "AI3I")
    assert not await registration.redeem(store, "W1XYZ", code)


async def test_reg_command_rf_only(fake_session):
    eng = CommandEngine(fake_session)
    fake_session.clear_output()
    await eng._cmd_register("")
    assert "works on RF" in fake_session.output()
    fake_session.meta.channel = "ax25"
    fake_session.clear_output()
    await eng._cmd_register("")
    assert "Registration code for" in fake_session.output()
    assert await registration.pending(fake_session.store, fake_session.user.call)


async def test_change_password_without_existing_skips_current(fake_session):
    fake_session.user.password_hash = ""
    answers = iter(["newpass1", "newpass1"])

    async def hidden():
        return next(answers)
    fake_session._readline_hidden = hidden
    fake_session.clear_output()
    await CommandEngine(fake_session)._change_password()
    out = fake_session.output()
    assert "No password is set" in out and "Current password" not in out
    assert "changed successfully" in out
