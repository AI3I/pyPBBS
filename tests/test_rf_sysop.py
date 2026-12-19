"""RF sysop challenge (SYS) and the unified sysop gate."""
from __future__ import annotations

import re

import pytest

from pypbbs.command.engine import CommandEngine

PHRASE = "The rain in Spain falls mainly on the plain."


def _rf(session, cfg, calls=("AI3I",)):
    session.meta.channel = "ax25"
    session.password_authenticated = False
    session.rf_sysop = False
    object.__setattr__(cfg.node, "rf_sysop_passphrases", {c: PHRASE for c in calls})
    object.__setattr__(cfg.node, "rf_sysop_challenge_len", 6)


def _positions(out: str) -> list[int]:
    line = [l for l in out.splitlines() if re.fullmatch(r"\s*(\d+\s+){5}\d+\s*", l)][-1]
    return [int(x) for x in line.split()]


async def _challenge(engine, session, answer_fn):
    session.clear_output()

    async def readline():
        return answer_fn(_positions(session.output()))
    session._readline = readline
    await engine._cmd_sys_challenge("")
    return session.output()


async def test_correct_answer_grants_sysop(sysop_session, cfg):
    _rf(sysop_session, cfg)
    eng = CommandEngine(sysop_session)
    assert not eng._is_sysop(), "RF sysop locked until SYS"
    out = await _challenge(eng, sysop_session, lambda pos: " ".join(PHRASE[p - 1] for p in pos))
    assert "granted" in out
    assert eng._is_sysop()


async def test_positions_never_hit_spaces_and_are_distinct(sysop_session, cfg):
    _rf(sysop_session, cfg)
    eng = CommandEngine(sysop_session)
    for _ in range(20):
        sysop_session.password_authenticated = False
        out = await _challenge(eng, sysop_session, lambda pos: "x")
        eng._sys_failures = 0
        pos = _positions(out)
        assert len(set(pos)) == 6
        assert all(not PHRASE[p - 1].isspace() for p in pos)


async def test_wrong_answer_denied_and_locks_after_three(sysop_session, cfg):
    _rf(sysop_session, cfg)
    eng = CommandEngine(sysop_session)
    for _ in range(3):
        out = await _challenge(eng, sysop_session, lambda pos: "wrong!")
        assert "Incorrect" in out
    out = await _challenge(eng, sysop_session, lambda pos: "".join(PHRASE[p - 1] for p in pos))
    assert "locked" in out
    assert not eng._is_sysop()


async def test_call_not_on_list_is_refused(sysop_session, cfg):
    _rf(sysop_session, cfg, calls=("W1OTHER",))
    eng = CommandEngine(sysop_session)
    out = await _challenge(eng, sysop_session, lambda pos: "")
    assert not re.search(r"\d+\s+\d+\s+\d+", out), "no challenge for unlisted calls"
    assert not eng._is_sysop()


async def test_plain_user_with_passphrase_becomes_rf_sysop(fake_session, cfg):
    _rf(fake_session, cfg, calls=(fake_session.user.call,))
    fake_session.rf_sysop = False
    eng = CommandEngine(fake_session)
    assert not eng._is_sysop()
    out = await _challenge(eng, fake_session, lambda pos: "".join(PHRASE[p - 1] for p in pos))
    assert "granted" in out and eng._is_sysop()


async def test_telnet_sysop_unaffected(sysop_session, cfg):
    eng = CommandEngine(sysop_session)          # telnet, password-authenticated
    assert eng._is_sysop()



async def test_each_sysop_uses_own_passphrase(sysop_session, cfg):
    _rf(sysop_session, cfg)
    object.__setattr__(cfg.node, "rf_sysop_passphrases",
                       {"AI3I": PHRASE, "W1OTHER": "Completely different words for another sysop"})
    eng = CommandEngine(sysop_session)
    other = cfg.node.rf_sysop_passphrases["W1OTHER"]
    out = await _challenge(eng, sysop_session, lambda pos: "".join(other[p - 1] for p in pos if p <= len(other)))
    assert not eng._is_sysop(), "another sysop's phrase must not work"


async def test_full_help_hides_sysop_section_from_users(fake_session, sysop_session, cfg):
    fake_session.clear_output()
    await CommandEngine(fake_session)._cmd_help("?")
    out = fake_session.output()
    assert "SH/SR" not in out and "SYSOP  Service" not in out and " SYS " not in out
    assert "?<cmd> detail" in out
    fake_session.clear_output()
    await CommandEngine(fake_session)._cmd_help("SYSOP")
    assert "No detailed help" in fake_session.output()

    sysop_session.clear_output()
    await CommandEngine(sysop_session)._cmd_help("?")
    assert "SH/SR" in sysop_session.output()


async def test_full_help_shows_sys_to_listed_rf_call(sysop_session, cfg):
    _rf(sysop_session, cfg)
    sysop_session.clear_output()
    await CommandEngine(sysop_session)._cmd_help("?")
    out = sysop_session.output()
    assert "SYS    RF sysop challenge" in out and "SH/SR" not in out
