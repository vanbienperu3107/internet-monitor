"""SSH credentials section: the server only forwards to the ai-ssh-admin agent.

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

from internet_monitor import aissh, server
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
                if self.path == "/v1/users/reveal":
                    return self._reply(200, {"alias": body["alias"], "user": body["user"], "password": "pw-of-" + body["user"]})
                if self.path == "/v1/users/delete" and body.get("user") == "nope":
                    return self._reply(404, {"error": "user 'nope' not found on 5.43"})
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
    token_file = tmp_path / "ai-ssh-admin.token"
    token_file.write_text(TOKEN + "\n")
    fake.admin = aissh.AiSshAdmin(url, token_file)
    yield fake
    fake.httpd.shutdown()


def make_app(**kw):
    route = lambda: ProviderResult(mode="live", source="t", data={"gateway": "192.168.1.1"})  # noqa: E731
    return server.App(provider=DemoProvider(seed=1), route_fn=route, history=History(), **kw)


def test_disabled_in_demo_and_when_not_configured(agent, monkeypatch):
    monkeypatch.delenv("INTERNET_MONITOR_AI_SSH_URL", raising=False)
    assert make_app(demo=True, ssh_admin=agent.admin).get("/api/v1/aissh/status")[0] == 400
    assert make_app().get("/api/v1/aissh/status")[0] == 503
    assert agent.calls == []


def test_configured_from_env(monkeypatch, tmp_path):
    monkeypatch.setenv("INTERNET_MONITOR_AI_SSH_URL", "http://10.0.0.1:18662/")
    monkeypatch.setenv("INTERNET_MONITOR_AI_SSH_TOKEN_FILE", str(tmp_path / "t"))
    admin = make_app().ssh_admin
    assert admin.url == "http://10.0.0.1:18662" and admin.token_file == tmp_path / "t"


def test_only_listed_paths_reach_the_agent(agent):
    app = make_app(ssh_admin=agent.admin)
    assert app.get("/api/v1/aissh/hosts") == (200, {"ok": True, "path": "/v1/hosts"})
    assert app.post("/api/v1/aissh/keys/push", {}) == (200, {"ok": True, "path": "/v1/keys/push"})
    assert app.post("/api/v1/aissh/op/lookup", {}) == (200, {"ok": True, "path": "/v1/op/lookup"})
    assert app.post("/api/v1/aissh/op/import", {}) == (200, {"ok": True, "path": "/v1/op/import"})
    for path in ("/api/v1/aissh/../v1/status", "/api/v1/aissh/users/reveal/x", "/api/v1/aissh/keys/private",
                 "/api/v1/aissh/admin", "/api/v1/aissh/"):
        assert app.post(path, {})[0] == 404
        assert app.get(path)[0] == 404
    assert app.get("/api/v1/aissh/jump/save")[0] == 404  # POST-only action via GET
    assert [c[1] for c in agent.calls] == ["/v1/hosts", "/v1/keys/push", "/v1/op/lookup", "/v1/op/import"]
    assert all(c[2] == TOKEN for c in agent.calls)


def test_token_never_returned_and_errors_mapped(agent):
    app = make_app(ssh_admin=agent.admin)
    code, body = app.post("/api/v1/aissh/users/delete", {"alias": "5.43", "user": "nope"})
    assert code == 404 and body == {"error": "user 'nope' not found on 5.43"}
    agent.refuse = 401
    code, body = app.get("/api/v1/aissh/status")
    assert code == 502 and "refused this host" in body["error"] and TOKEN not in json.dumps(body)


def test_missing_token_and_unreachable_agent(agent, tmp_path):
    agent.admin.token_file = tmp_path / "missing"
    assert make_app(ssh_admin=agent.admin).get("/api/v1/aissh/status")[0] == 503
    dead = aissh.AiSshAdmin("http://127.0.0.1:9", agent.admin.token_file)
    dead.token_file.write_text(TOKEN)
    code, body = make_app(ssh_admin=dead).get("/api/v1/aissh/status")
    assert code == 502 and "unreachable" in body["error"]


def test_reveal_over_http_is_no_store(agent, tmp_path):
    (tmp_path / "index.html").write_text("ok", encoding="utf-8")
    httpd = ThreadingHTTPServer(("127.0.0.1", 0),
                                server.make_handler(make_app(ssh_admin=agent.admin), False, static_root=tmp_path))
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    try:
        conn = http.client.HTTPConnection("127.0.0.1", httpd.server_address[1], timeout=5)
        conn.request("POST", "/api/v1/aissh/users/reveal", body=json.dumps({"alias": "5.43", "user": "pro_bss"}),
                     headers={server.API_HEADER: "1", "Content-Type": "application/json"})
        r = conn.getresponse()
        data = json.loads(r.read())
        assert r.status == 200 and data["password"] == "pw-of-pro_bss"
        assert r.getheader("Cache-Control") == "no-store"
        # without the dashboard header the reveal never reaches the agent
        before = len(agent.calls)
        conn.request("POST", "/api/v1/aissh/users/reveal", body=json.dumps({"alias": "5.43", "user": "pro_bss"}),
                     headers={"Content-Type": "application/json"})
        assert conn.getresponse().status == 403
        assert len(agent.calls) == before
    finally:
        httpd.shutdown()
        httpd.server_close()
        time.sleep(0.05)


def test_ssh_mysql_and_oracle_tabs_never_cross(agent, tmp_path):
    """Each tab talks only to its own agent (different ports/tokens on CT104)."""
    from internet_monitor import mysqlmcp, oraclemcp
    others = [FakeAgent(), FakeAgent()]
    files = [tmp_path / "ora.token", tmp_path / "my.token"]
    files[0].write_text("ora-" + "y" * 40)
    files[1].write_text("my-" + "z" * 40)
    ora = oraclemcp.OracleMcpAdmin(others[0].start(), files[0])
    my = mysqlmcp.MysqlMcpAdmin(others[1].start(), files[1])
    try:
        app = make_app(ssh_admin=agent.admin, oracle_admin=ora, mysql_admin=my)
        app.get("/api/v1/aissh/hosts")
        app.get("/api/v1/oraclemcp/tns")
        app.get("/api/v1/mysqlmcp/connections")
        assert app.get("/api/v1/aissh/connections")[0] == 404  # MCP paths are not SSH paths
        assert [c[1] for c in agent.calls] == ["/v1/hosts"]
        assert [c[1] for c in others[0].calls] == ["/v1/tns"]
        assert [c[1] for c in others[1].calls] == ["/v1/connections"]
        assert agent.calls[0][2] == TOKEN and all(o.calls[0][2] != TOKEN for o in others)
    finally:
        for o in others:
            o.httpd.shutdown()
