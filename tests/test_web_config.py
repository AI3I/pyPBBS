"""Console node settings: validation and persistence."""
from __future__ import annotations

import pytest

from pypbbs.config import load_config, save_config
from pypbbs.web.app import _validate_config_body


def test_validation_accepts_good_settings():
    ch = _validate_config_body({
        "node": {"node_call": "ai3i-1", "qth": "Rosston", "ax25_auto_login": False,
                 "rf_sysop_challenge_len": 6},
        "radio": {"transport": "kiss_tcp", "paclen": 128, "maxframe": 4,
                  "connect_banner_delay": 2.5},
        "beacon": {"enabled": True, "interval_seconds": 1800, "path": "WIDE1-1"},
        "rf_sysop_passphrases": {"ai3i": "The rain in Spain falls mainly on the plain."},
    })
    f = {(s, k): v for s, k, v in ch["fields"]}
    assert f[("node", "node_call")] == "AI3I-1"
    assert f[("kiss", "connect_banner_delay")] == 2.5
    assert f[("node", "ax25_auto_login")] is False
    assert "AI3I" in ch["passphrases"]


@pytest.mark.parametrize("body", [
    {"radio": {"maxframe": 9}},
    {"radio": {"transport": "carrier-pigeon"}},
    {"node": {"node_call": "NOT A CALL"}},
    {"beacon": {"interval_seconds": 5}},
    {"rf_sysop_passphrases": {"AI3I": "too short"}},
])
def test_validation_rejects_bad_settings(body):
    with pytest.raises(ValueError):
        _validate_config_body(body)


def test_save_round_trip(tmp_path):
    src = tmp_path / "pypbbs.toml"
    src.write_text('[node]\nnode_call = "AI3I-1"\n[kiss]\ntransport = "kiss_tcp"\n')
    cfg = load_config(str(src))
    object.__setattr__(cfg.kiss, "maxframe", 3)
    object.__setattr__(cfg.kiss, "connect_banner_delay", 2.5)
    object.__setattr__(cfg.beacon, "path", "WIDE1-1")
    object.__setattr__(cfg.node, "ax25_auto_login", False)
    object.__setattr__(cfg.node, "rf_sysop_passphrases", {"AI3I": "x" * 20})
    save_config(cfg, str(src))
    again = load_config(str(src))
    assert again.kiss.maxframe == 3 and again.kiss.connect_banner_delay == 2.5
    assert again.beacon.path == "WIDE1-1" and again.node.ax25_auto_login is False
    assert again.node.rf_sysop_passphrases == {"AI3I": "x" * 20}


def test_multiline_console_text_survives_save(tmp_path):
    base = tmp_path / "pypbbs.toml"
    base.write_text('[node]\nnode_call = "AI3I-1"\n')
    cfg = load_config(str(base))
    cfg.node.welcome_body = 'First line\nSecond "line"'
    cfg.node.motd = "Hello\tworld"
    save_config(cfg, str(base))
    again = load_config(str(base))
    assert again.node.welcome_body == cfg.node.welcome_body
    assert again.node.motd == cfg.node.motd
