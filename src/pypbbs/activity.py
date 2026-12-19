"""Process-wide activity: stations heard (RF and Telnet), live sessions, uptime."""
from __future__ import annotations

import time
from collections import OrderedDict
from datetime import datetime, timezone

_HEARD_MAX = 200


class Activity:
    def __init__(self) -> None:
        self.started = time.time()
        # (callsign, via) -> [last heard (UTC), count]; most recent last.
        # via is "RF<port>" for radio frames or "Telnet" for Telnet logins.
        self._heard: OrderedDict[tuple[str, str], list] = OrderedDict()
        self._sessions: dict[int, tuple[str, str]] = {}   # id -> (callsign, channel)

    # --- heard list ---
    def note(self, call: str, via: str) -> None:
        key = (call.upper(), via)
        entry = self._heard.pop(key, None)
        self._heard[key] = [datetime.now(timezone.utc), (entry[1] + 1) if entry else 1]
        while len(self._heard) > _HEARD_MAX:
            self._heard.popitem(last=False)

    def heard_stations(self) -> list[tuple[datetime, str, str]]:
        """(last_heard_utc, callsign, via), most recently heard last."""
        return [(v[0], call, via) for (call, via), v in self._heard.items()]

    def heard_count(self, call: str, via: str) -> int:
        entry = self._heard.get((call.upper(), via))
        return entry[1] if entry else 0

    def rf_frames(self) -> int:
        return sum(v[1] for (_, via), v in self._heard.items() if via.startswith("RF"))

    # --- sessions ---
    def session_started(self, key: int, call: str, channel: str) -> None:
        self._sessions[key] = (call.upper(), channel)

    def session_ended(self, key: int) -> None:
        self._sessions.pop(key, None)

    def sessions(self) -> list[tuple[str, str]]:
        return list(self._sessions.values())

    def uptime(self) -> float:
        return time.time() - self.started


ACTIVITY = Activity()
