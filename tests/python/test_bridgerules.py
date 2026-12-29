"""Bridge Rules section: the server only forwards listed calls to bridge-rules-admin on CT104, never its token."""

import io
import json
import urllib.error

import pytest

from internet_monitor import bridgerules, server
from internet_monitor.history import History
from internet_monitor.models import ProviderResult
from internet_monitor.providers import DemoProvider

SECRET = "t0ken-" + "x" * 40


class FakeAgent:
    def __init__(self, token_file):
        self.calls, self.error = [], None
        self.admin = bridgerules.BridgeRulesAdmin("http://agent", token_file, opener=self.open)

    def open(self, req, timeout):
        self.calls.append((req.get_method(), req.full_url, req.get_header("X-admin-token")))
        if self.error:
            code, msg = self.error
            raise urllib.error.HTTPError(req.full_url, code, "x", {}, io.BytesIO(json.dumps({"error": msg}).encode()))
        r = io.BytesIO(b'{"ok": true}')
        r.status = 200
        return r


@pytest.fixture
def agent(tmp_path):
    f = tmp_path / "token"
    f.write_text(SECRET + "\n")
    return FakeAgent(f)


def make_app(**kw):
    route = lambda: ProviderResult(mode="live", source="t", data={"gateway": "192.168.1.1"})  # noqa: E731
    return server.App(provider=DemoProvider(seed=1), route_fn=route, history=History(), **kw)


def test_disabled_in_demo_and_when_not_configured(agent, monkeypatch):
    monkeypatch.delenv("INTERNET_MONITOR_BRIDGE_RULES_URL", raising=False)
    assert make_app(demo=True, bridge_admin=agent.admin).get("/api/v1/bridgerules/status")[0] == 400
    assert make_app().get("/api/v1/bridgerules/status")[0] == 503
    assert agent.calls == []


def test_only_listed_paths_reach_the_agent(agent):
    app = make_app(bridge_admin=agent.admin)
    for p in ("status", "rules", "versions", "cases", "open/denied"):
        assert app.get("/api/v1/bridgerules/" + p)[0] == 200
    for p in ("rules/save", "rules/toggle", "rules/delete", "mode", "test", "cases/save", "cases/delete", "check", "open/analyze", "open/suggest", "open/add", "import", "versions/restore", "code", "reload"):
        assert app.post("/api/v1/bridgerules/" + p, {})[0] == 200
        assert app.get("/api/v1/bridgerules/" + p)[0] == 404
    n = len(agent.calls)
    for p in ("", "../x", "rules/save/x"):
        assert app.get("/api/v1/bridgerules/" + p)[0] == 404 and app.post("/api/v1/bridgerules/" + p, {})[0] == 404
    assert len(agent.calls) == n and {c[2] for c in agent.calls} == {SECRET}


def test_errors(agent):
    app = make_app(bridge_admin=agent.admin)
    agent.error = (428, "cần mã")
    assert app.post("/api/v1/bridgerules/reload", {}) == (428, {"error": "cần mã"})
    agent.error = (401, "bad token")
    status, body = app.post("/api/v1/bridgerules/reload", {})
    assert status == 502 and SECRET not in json.dumps(body)
