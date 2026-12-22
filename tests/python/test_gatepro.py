"""GatePro section: the server only forwards to the gatepro-mail-admin agent on vpn4.

The tab carries a mailbox password, so these pin down: off in demo / when not configured, only the
listed agent paths are reachable from the browser, the agent token never comes back, the agent's reason
for refusing a password reaches the user, and the dashboard header is required before anything is forwarded.
"""

import http.client
import io
import json
import threading
import urllib.error
from http.server import ThreadingHTTPServer

import pytest

from internet_monitor import gatepro, server
from internet_monitor.history import History
from internet_monitor.models import ProviderResult
from internet_monitor.providers import DemoProvider

TOKEN = "t0ken-" + "x" * 40


class FakeAgent:
    def __init__(self, token_file):
        self.calls, self.error = [], None
        self.admin = gatepro.GateProAdmin("http://agent", token_file, opener=self.open)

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
    monkeypatch.delenv("INTERNET_MONITOR_GATEPRO_URL", raising=False)
    assert make_app(demo=True, gatepro_admin=agent.admin).get("/api/v1/gatepro/status")[0] == 400
    assert make_app().get("/api/v1/gatepro/status")[0] == 503
    assert agent.calls == []


def test_only_listed_paths_reach_the_agent(agent):
    app = make_app(gatepro_admin=agent.admin)
    assert app.get("/api/v1/gatepro/status")[0] == 200
    assert app.post("/api/v1/gatepro/mail/save", {"mail_password": "p"})[0] == 200
    for path in ("/api/v1/gatepro/", "/api/v1/gatepro/../users", "/api/v1/gatepro/mail/save/x"):
        assert app.get(path)[0] == 404 and app.post(path, {})[0] == 404
    assert app.get("/api/v1/gatepro/mail/save")[0] == 404
    assert [c[1] for c in agent.calls] == ["http://agent/v1/status", "http://agent/v1/mail/save"]
    assert all(c[2] == TOKEN for c in agent.calls)


def test_rejected_password_reason_reaches_the_user_but_token_does_not(agent):
    app = make_app(gatepro_admin=agent.admin)
    agent.error = (422, "mail server rejected the login")
    assert app.post("/api/v1/gatepro/mail/save", {}) == (422, {"error": "mail server rejected the login"})
    agent.error = (401, "bad token")
    code, body = app.get("/api/v1/gatepro/status")
    assert code == 502 and TOKEN not in json.dumps(body)


def test_dashboard_header_required(agent, tmp_path):
    httpd = ThreadingHTTPServer(("127.0.0.1", 0),
                                server.make_handler(make_app(gatepro_admin=agent.admin), False, static_root=tmp_path))
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    try:
        conn = http.client.HTTPConnection("127.0.0.1", httpd.server_address[1], timeout=5)
        conn.request("POST", "/api/v1/gatepro/mail/save", body="{}", headers={"Content-Type": "application/json"})
        assert conn.getresponse().status == 403
        assert agent.calls == []
    finally:
        httpd.shutdown()
        httpd.server_close()
