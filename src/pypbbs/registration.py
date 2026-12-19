"""One-time registration codes: prove a callsign on RF, then set a Telnet password.

An RF session has already identified the station by its AX.25 source address, so the
REG command there issues a short single-use code. Entering that code at a Telnet login
lets the station choose its password over Telnet, so the password never crosses RF.
The same path resets a forgotten password.
"""
from __future__ import annotations

import hashlib
import hmac
import secrets
import time

CODE_TTL = 600          # seconds a code stays valid
MAX_TRIES = 3           # wrong entries before the code is discarded
_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"   # no 0/O, 1/I
_PREF = "reg_code"


def _digest(code: str) -> str:
    return hashlib.sha256(code.strip().upper().encode()).hexdigest()


async def issue(store, call: str) -> str:
    """Create (replacing any earlier one) and return a new code for *call*."""
    code = "".join(secrets.choice(_ALPHABET) for _ in range(6))
    await store.set_user_pref(call.upper(), _PREF, f"{_digest(code)}:{int(time.time()) + CODE_TTL}:0")
    return code


async def pending(store, call: str) -> bool:
    """True if *call* has an unexpired code waiting."""
    raw = await store.get_user_pref(call.upper(), _PREF)
    if not raw:
        return False
    try:
        _, expires, _ = raw.split(":")
        if int(expires) >= time.time():
            return True
    except ValueError:
        pass
    await store.delete_user_pref(call.upper(), _PREF)
    return False


async def redeem(store, call: str, code: str) -> bool:
    """Check *code*; on success it is consumed. Wrong codes count toward MAX_TRIES."""
    call = call.upper()
    if not await pending(store, call):
        return False
    digest, expires, tries = (await store.get_user_pref(call, _PREF)).split(":")
    if hmac.compare_digest(digest, _digest(code)):
        await store.delete_user_pref(call, _PREF)
        return True
    tries = int(tries) + 1
    if tries >= MAX_TRIES:
        await store.delete_user_pref(call, _PREF)
    else:
        await store.set_user_pref(call, _PREF, f"{digest}:{expires}:{tries}")
    return False
