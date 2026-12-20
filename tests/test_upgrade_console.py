"""Console upgrade routes and the deploy pieces behind them (pyCluster design)."""
from __future__ import annotations

import json
from pathlib import Path

import pytest

from pypbbs import upgrade_manager
from pypbbs.auth import hash_password
from pypbbs.config import load_config
from pypbbs.store.models import PRIV_SYSOP, PRIV_USER, User
from pypbbs.web.app import WebApp
from pypbbs.web.server import HTTPRequest

ROOT = Path(__file__).resolve().parent.parent


def _request(method: str, path: str, token: str = "", body: dict | None = None):
    return HTTPRequest(
        method=method, path=path, query="",
        headers={"authorization": f"Bearer {token}"} if token else {},
        body=json.dumps(body).encode() if body is not None else b"",
    )


@pytest.fixture
def app(tmp_path, store):
    (tmp_path / "config").mkdir()
    base = tmp_path / "config" / "pypbbs.toml"
    base.write_text("[node]\nnode_call = 'N0TEST'\n", encoding="utf-8")
    return WebApp(load_config(str(base)), store)


@pytest.mark.asyncio
async def test_upgrade_status_is_sysop_only(app, store, tmp_path, monkeypatch):
    monkeypatch.setattr(upgrade_manager, "detect_upgrade_availability",
                        lambda root, version: {"current_version": version, "available": False})
    user = await app._sessions.create("K3XYZ", PRIV_USER)
    sysop = await app._sessions.create("N0SYS", PRIV_SYSOP)
    assert (await app.handle_request(_request("GET", "/api/sysop/upgrade", user.token))).status == 403
    response = await app.handle_request(_request("GET", "/api/sysop/upgrade", sysop.token))
    body = json.loads(response.body)
    assert response.status == 200
    assert body["status"]["state"] == "idle"
    assert body["log_path"] == str(tmp_path / "logs" / "upgrade.log")


@pytest.mark.asyncio
async def test_upgrade_request_needs_the_sysop_password(app, store, tmp_path):
    await store.upsert_user(User(call="N0SYS", privilege=PRIV_SYSOP, password_hash=hash_password("secret123")))
    sysop = await app._sessions.create("N0SYS", PRIV_SYSOP)
    request_file = tmp_path / "data" / "upgrade-request.json"
    wrong = await app.handle_request(_request("POST", "/api/sysop/upgrade", sysop.token, {"password": "nope"}))
    assert wrong.status == 400 and not request_file.exists()
    ok = await app.handle_request(_request("POST", "/api/sysop/upgrade", sysop.token, {"password": "secret123"}))
    assert ok.status == 200
    assert json.loads(request_file.read_text(encoding="utf-8"))["requested_by"] == "N0SYS"
    (tmp_path / "data" / "upgrade-status.json").write_text('{"state": "running"}', encoding="utf-8")
    busy = await app.handle_request(_request("POST", "/api/sysop/upgrade", sysop.token, {"password": "secret123"}))
    assert busy.status == 409


def test_upgrade_script_backs_up_checks_health_and_recovers():
    script = (ROOT / "deploy" / "upgrade.sh").read_text(encoding="utf-8")
    assert "git pull" not in script
    order = ["refresh_source_tags_best_effort", "arm_maintenance_failure_recovery", "stop_service",
             "backup_runtime_snapshot upgrade-preflight", "sync_tree", "install_or_refresh_upgrade_units",
             "restart_service_hard", "wait_for_runtime_ready", "write_deployment_state upgrade",
             "disarm_maintenance_failure_recovery"]
    positions = [script.index(step) for step in order]
    assert positions == sorted(positions)


def test_upgrade_units_stay_on_the_git_checkout():
    lib = (ROOT / "deploy" / "lib.sh").read_text(encoding="utf-8")
    assert 'PYPBBS_SOURCE_ROOT="${PYPBBS_SOURCE_ROOT:-/usr/src/pyPBBS}"' in lib
    assert 'src="$(upgrade_source_root)"' in lib
    assert '[ "${PYPBBS_ENABLE_WEB:-1}" = "0" ] && extra+=(--no-web)' in lib
    path_unit = (ROOT / "deploy" / "systemd" / "pypbbs-upgrade.path").read_text(encoding="utf-8")
    assert "PathExists=/home/pypbbs/pyPBBS/data/upgrade-request.json" in path_unit
