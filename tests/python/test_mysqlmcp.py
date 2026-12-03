"""MySQL MCP section: the server only forwards to the mysql-mcp-admin agent.

What these tests pin down:
  * the tab fails closed: off in demo mode, off when not configured;
  * the browser cannot use the dashboard as an open proxy to the agent (only listed paths go through);
  * the agent token is added by the server and never appears in a response;
  * an agent that refuses this host is reported as an upstream error (502), not as the browser user's auth failure;
  * through the real HTTP stack, a revealed password is returned with Cache-Control: no-store.
"""

import http.client
import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from internet_monitor import mysqlmcp, server
from internet_monitor.history import History
from internet_monitor.models import ProviderResult
from internet_monitor.providers import DemoProvider

TOKEN = "t0ken-" + "x" * 40


class FakeAgent:
    """Records what reached the agent and answers like it."""

    def __init__(self):
        self.calls = []
        self.refuse = None

    def start(self):
        fake = self

        class H(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def _reply(self, code, obj):
                body = json.dumps(obj).encode()
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def _handle(self, method):
                n = int(self.headers.get("Content-Length") or 0)
                body = json.loads(self.rfile.read(n)) if n else None
                fake.calls.append((method, self.path, self.headers.get("X-Admin-Token"), body))
                if fake.refuse:
                    return self._reply(fake.refuse, {"error": "bad token"})
                if self.path == "/v1/connections/reveal":
                    return self._reply(200, {"name": body["name"], "password": "pw-of-" + body["name"]})
                if self.path == "/v1/connections/delete" and body.get("name") == "nope":
                    return self._reply(404, {"error": "connection 'nope' not found"})
                return self._reply(200, {"ok": True, "path": self.path})

            def do_GET(self):  # noqa: N802
                self._handle("GET")

            def do_POST(self):  # noqa: N802
                self._handle("POST")

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), H)
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()
        return f"http://127.0.0.1:{self.httpd.server_address[1]}"


@pytest.fixture
def agent(tmp_path):
    fake = FakeAgent()
    url = fake.start()
    token_file = tmp_path / "mysql-mcp-admin.token"
    token_file.write_text(TOKEN + "\n")
    fake.admin = mysqlmcp.MysqlMcpAdmin(url, token_file)
    yield fake
    fake.httpd.shutdown()


def make_app(**kw):
    route = lambda: ProviderResult(mode="live", source="t", data={"gateway": "192.168.1.1"})  # noqa: E731
    return server.App(provider=DemoProvider(seed=1), route_fn=route, history=History(), **kw)


def test_disabled_in_demo_and_when_not_configured(agent, monkeypatch):
    monkeypatch.delenv("INTERNET_MONITOR_MYSQL_MCP_URL", raising=False)
    assert make_app(demo=True, mysql_admin=agent.admin).get("/api/v1/mysqlmcp/status")[0] == 400
    assert make_app().get("/api/v1/mysqlmcp/status")[0] == 503
    assert agent.calls == []


def test_configured_from_env(monkeypatch, tmp_path):
    monkeypatch.setenv("INTERNET_MONITOR_MYSQL_MCP_URL", "http://10.0.0.1:18652/")
    monkeypatch.setenv("INTERNET_MONITOR_MYSQL_MCP_TOKEN_FILE", str(tmp_path / "t"))
    admin = make_app().mysql_admin
    assert admin.url == "http://10.0.0.1:18652" and admin.token_file == tmp_path / "t"


def test_only_listed_paths_reach_the_agent(agent):
    app = make_app(mysql_admin=agent.admin)
    assert app.get("/api/v1/mysqlmcp/connections") == (200, {"ok": True, "path": "/v1/connections"})
    assert app.post("/api/v1/mysqlmcp/reload", {}) == (200, {"ok": True, "path": "/v1/reload"})
    for path in ("/api/v1/mysqlmcp/../v1/status", "/api/v1/mysqlmcp/connections/reveal/x",
                 "/api/v1/mysqlmcp/admin", "/api/v1/mysqlmcp/"):
        assert app.post(path, {})[0] == 404
        assert app.get(path)[0] == 404
    assert app.get("/api/v1/mysqlmcp/reload")[0] == 404  # POST-only action via GET
    assert [c[1] for c in agent.calls] == ["/v1/connections", "/v1/reload"]
    assert all(c[2] == TOKEN for c in agent.calls)


def test_token_never_returned_and_errors_mapped(agent):
    app = make_app(mysql_admin=agent.admin)
    code, body = app.post("/api/v1/mysqlmcp/connections/delete", {"name": "nope"})
    assert code == 404 and body == {"error": "connection 'nope' not found"}
    agent.refuse = 401
    code, body = app.get("/api/v1/mysqlmcp/status")
    assert code == 502 and "refused this host" in body["error"] and TOKEN not in json.dumps(body)


def test_missing_token_and_unreachable_agent(agent, tmp_path):
    agent.admin.token_file = tmp_path / "missing"
    assert make_app(mysql_admin=agent.admin).get("/api/v1/mysqlmcp/status")[0] == 503
    dead = mysqlmcp.MysqlMcpAdmin("http://127.0.0.1:9", agent.admin.token_file)
    dead.token_file.write_text(TOKEN)
    code, body = make_app(mysql_admin=dead).get("/api/v1/mysqlmcp/status")
    assert code == 502 and "unreachable" in body["error"]


def test_reveal_over_http_is_no_store(agent, tmp_path):
    (tmp_path / "index.html").write_text("ok", encoding="utf-8")
    httpd = ThreadingHTTPServer(("127.0.0.1", 0),
                                server.make_handler(make_app(mysql_admin=agent.admin), False, static_root=tmp_path))
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    try:
        conn = http.client.HTTPConnection("127.0.0.1", httpd.server_address[1], timeout=5)
        conn.request("POST", "/api/v1/mysqlmcp/connections/reveal", body=json.dumps({"name": "vocs_prod"}),
                     headers={server.API_HEADER: "1", "Content-Type": "application/json"})
        r = conn.getresponse()
        data = json.loads(r.read())
        assert r.status == 200 and data["password"] == "pw-of-vocs_prod"
        assert r.getheader("Cache-Control") == "no-store"
        # without the dashboard header the reveal never reaches the agent
        before = len(agent.calls)
        conn.request("POST", "/api/v1/mysqlmcp/connections/reveal", body=json.dumps({"name": "vocs_prod"}),
                     headers={"Content-Type": "application/json"})
        assert conn.getresponse().status == 403
        assert len(agent.calls) == before
    finally:
        httpd.shutdown()
        httpd.server_close()
        time.sleep(0.05)


def test_mysql_and_oracle_tabs_never_cross(agent, tmp_path):
    """Each tab talks only to its own agent (different hosts/tokens on CT104)."""
    from internet_monitor import oraclemcp
    other = FakeAgent()
    ora_file = tmp_path / "ora.token"
    ora_file.write_text("ora-" + "y" * 40)
    ora = oraclemcp.OracleMcpAdmin(other.start(), ora_file)
    try:
        app = make_app(mysql_admin=agent.admin, oracle_admin=ora)
        app.get("/api/v1/mysqlmcp/connections")
        app.get("/api/v1/oraclemcp/tns")
        assert app.get("/api/v1/mysqlmcp/tns")[0] == 404  # TNS is Oracle-only
        assert [c[1] for c in agent.calls] == ["/v1/connections"]
        assert [c[1] for c in other.calls] == ["/v1/tns"]
        assert agent.calls[0][2] == TOKEN and other.calls[0][2] != TOKEN
    finally:
        other.httpd.shutdown()
