"""Tự trả lời section: the server only forwards listed calls to the wa-autoreply-admin agent on CT104, never its token."""

import http.client
import io
import json
import threading
import urllib.error
from http.server import ThreadingHTTPServer

import pytest

from internet_monitor import server, wareply
from internet_monitor.history import History
from internet_monitor.models import ProviderResult
from internet_monitor.providers import DemoProvider

TOKEN = "t0ken-" + "x" * 40


class FakeAgent:
    def __init__(self, token_file):
        self.calls, self.error = [], None
        self.admin = wareply.WaReplyAdmin("http://agent", token_file, opener=self.open)

    def open(self, req, timeout):
        self.calls.append((req.get_method(), req.full_url, req.get_header("X-admin-token"), req.data))
        if self.error:
            code, msg = self.error
            raise urllib.error.HTTPError(req.full_url, code, "x", {}, io.BytesIO(json.dumps({"error": msg}).encode()))
        r = io.BytesIO(b'{"ok": true}')
        r.status = 200
        return r


@pytest.fixture
def agent(tmp_path):
    f = tmp_path / "token"
    f.write_text(TOKEN + "\n")
    return FakeAgent(f)


def make_app(**kw):
    route = lambda: ProviderResult(mode="live", source="t", data={"gateway": "192.168.1.1"})  # noqa: E731
    return server.App(provider=DemoProvider(seed=1), route_fn=route, history=History(), **kw)


def test_disabled_in_demo_and_when_not_configured(agent, monkeypatch):
    monkeypatch.delenv("INTERNET_MONITOR_WA_REPLY_URL", raising=False)
    assert make_app(demo=True, wareply_admin=agent.admin).get("/api/v1/wareply/status")[0] == 400
    assert make_app().get("/api/v1/wareply/status")[0] == 503
    assert agent.calls == []


def test_only_listed_paths_reach_the_agent(agent):
    app = make_app(wareply_admin=agent.admin)
    assert app.get("/api/v1/wareply/status")[0] == 200
    assert app.post("/api/v1/wareply/chats/save", {"mail_password": "p"})[0] == 200
    for path in ("/api/v1/wareply/", "/api/v1/wareply/../users", "/api/v1/wareply/chats/save/x"):
        assert app.get(path)[0] == 404 and app.post(path, {})[0] == 404
    assert app.get("/api/v1/wareply/chats/save")[0] == 404
    assert [c[1] for c in agent.calls] == ["http://agent/v1/status", "http://agent/v1/chats/save"]
    assert all(c[2] == TOKEN for c in agent.calls)


def test_agent_errors_are_shown_but_token_is_not(agent):
    app = make_app(wareply_admin=agent.admin)
    agent.error = (404, "chat khong co trong danh sach")
    assert app.post("/api/v1/wareply/chats/delete", {}) == (404, {"error": "chat khong co trong danh sach"})
    agent.error = (401, "bad token")
    code, body = app.get("/api/v1/wareply/status")
    assert code == 502 and TOKEN not in json.dumps(body)


def test_dashboard_header_required(agent, tmp_path):
    httpd = ThreadingHTTPServer(("127.0.0.1", 0),
                                server.make_handler(make_app(wareply_admin=agent.admin), False, static_root=tmp_path))
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    try:
        conn = http.client.HTTPConnection("127.0.0.1", httpd.server_address[1], timeout=5)
        conn.request("POST", "/api/v1/wareply/chats/save", body="{}", headers={"Content-Type": "application/json"})
        assert conn.getresponse().status == 403
        assert agent.calls == []
    finally:
        httpd.shutdown()
        httpd.server_close()
