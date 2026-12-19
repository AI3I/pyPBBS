from types import SimpleNamespace

from pypbbs.direwolf import (
    describe_params, direwolf_report, kiss_param_frames, kiss_param_values, parse_direwolf_conf,
)

CONF = """
# comment
ADEVICE plughw:CARD=Device,DEV=0
MYCALL AI3I-10
MODEM 1200
PTT RIG 2 127.0.0.1:4532
TXDELAY 120
KISSPORT 8001
DIGIPEAT 0 0 ^WIDE[3-7]-[1-7]$ ^WIDE[12]-[12]$
PBEACON delay=1 every=30 overlay=S symbol="digi" lat=42^37.14N
IGSERVER noam.aprs2.net
IGLOGIN AI3I-10 12345
"""


def kiss(**kw):
    base = dict(txdelay_ms=0, txtail_ms=0, persist=0, slottime_ms=0)
    base.update(kw)
    return SimpleNamespace(**base)


def test_unset_params_send_nothing():
    assert kiss_param_frames(kiss()) == b""
    assert describe_params(kiss()) == ""


def test_params_encode_in_kiss_units():
    cfg = kiss(txdelay_ms=1200, txtail_ms=100, persist=63)
    assert kiss_param_values(cfg) == {"txdelay_ms": 120, "persist": 63, "txtail_ms": 10}
    frames = kiss_param_frames(cfg, port=0)
    assert b"\xc0\x01\x78\xc0" in frames and b"\xc0\x02\x3f\xc0" in frames and b"\xc0\x04\x0a\xc0" in frames
    assert describe_params(cfg) == "TXDELAY 1200 ms, PERSIST 63, TXTAIL 100 ms"


def test_params_clamp_to_one_byte():
    assert kiss_param_values(kiss(txdelay_ms=99999))["txdelay_ms"] == 255


def test_parse_conf_counts_and_values():
    c = parse_direwolf_conf(CONF)
    assert c["MYCALL"] == "AI3I-10" and c["TXDELAY"] == "120" and c["KISSPORT"] == "8001"
    assert c["counts"] == {"DIGIPEAT": 1, "PBEACON": 1}


def test_report_warns_on_conflicts_and_hides_passcode(tmp_path):
    p = tmp_path / "direwolf.conf"
    p.write_text(CONF)
    r = direwolf_report(kiss_cfg=kiss(txdelay_ms=800), host="127.0.0.1", port=8002, conf_path=str(p),
                        node_call="N0CALL-10", reachable={"ok": True},
                        app_beacons=True, app_digipeats=True, app_igate=True)
    text = " ".join(r["warnings"])
    assert "KISSPORT 8001" in text and "MYCALL AI3I-10" in text
    assert "beacon twice" in text and "repeated twice" in text and "IGSERVER" in text
    assert "IGLOGIN" not in r["conf"] and "12345" not in str(r)
    tx = next(t for t in r["timing"] if t["name"] == "TXDELAY")
    assert tx == {"name": "TXDELAY", "unit": "ms", "conf": 1200, "conf_is_default": False, "app": 800, "effective": 800}
    tail = next(t for t in r["timing"] if t["name"] == "TXTAIL")
    assert tail["conf"] == 100 and tail["conf_is_default"] is True


def test_report_missing_conf_and_unreachable(tmp_path):
    r = direwolf_report(kiss_cfg=kiss(), host="127.0.0.1", port=8001, conf_path=str(tmp_path / "gone.conf"),
                        node_call="AI3I-10", reachable={"ok": False, "error": "refused"})
    text = " ".join(r["warnings"])
    assert "Nothing answers" in text and "does not exist" in text


def test_short_txdelay_note(tmp_path):
    p = tmp_path / "d.conf"
    p.write_text("MYCALL AI3I\nPTT GPIO 25\n")
    r = direwolf_report(kiss_cfg=kiss(), host="127.0.0.1", port=8001, conf_path=str(p),
                        node_call="AI3I-1", reachable={"ok": True})
    assert any("TXDELAY is 300 ms" not in n and "TXDELAY" in n for n in r["notes"]) is False
    r = direwolf_report(kiss_cfg=kiss(txdelay_ms=100), host="127.0.0.1", port=8001, conf_path=str(p),
                        node_call="AI3I-1", reachable={"ok": True})
    assert any("TXDELAY is 100 ms" in n for n in r["notes"])


def test_radio_off_is_a_note_not_a_warning():
    r = direwolf_report(kiss_cfg=kiss(), host="127.0.0.1", port=8001, conf_path="",
                        node_call="AI3I-10", reachable={"ok": False, "off": True})
    assert r["warnings"] == [] and any("radio connection is off" in n for n in r["notes"])
