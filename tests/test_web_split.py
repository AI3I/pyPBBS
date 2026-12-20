"""SysOp console (web.port) and public pages (public_web.port) on separate listeners."""
from __future__ import annotations

import json

import pytest

from pypbbs.config import load_config
from pypbbs.web.app import WebApp
from pypbbs.web.server import HTTPRequest


def _req(path: str) -> HTTPRequest:
    return HTTPRequest(method="GET", path=path, query="", headers={"host": "pipbbs:8081"}, body=b"")


@pytest.fixture
def app_factory(tmp_path, store):
    def make(public: bool) -> WebApp:
        base = tmp_path / "pypbbs.toml"
        base.write_text(f"[node]\nnode_call = 'N0TEST'\n[public_web]\nenabled = {str(public).lower()}\n", encoding="utf-8")
        return WebApp(load_config(str(base)), store)
    return make


@pytest.mark.asyncio
async def test_public_listener_sends_console_paths_to_the_console_port(app_factory):
    app = app_factory(True)
    for path in ("/sysop", "/sysop/", "/sysop.js", "/admin"):
        resp = await app.public_guard(_req(path))
        assert resp.status == 302 and resp.headers["location"] == "http://pipbbs:8080/"
    assert (await app.public_guard(_req("/api/sysop/status"))).status == 404
    assert await app.public_guard(_req("/")) is None
    assert await app.public_guard(_req("/api/auth/login")) is None


@pytest.mark.asyncio
async def test_public_page_follows_the_on_off_switch(app_factory):
    app = app_factory(False)
    assert (await app.public_guard(_req("/"))).status == 404
    assert await app.public_guard(_req("/api/health")) is None
    health = json.loads((await app.handle_request(_req("/api/health"))).body)
    assert health["public_port"] is None and health["sysop_port"] == 8080
