"""Duyệt ghi chú: the server forwards only two fixed calls to the Context Gateway and never shows its token."""

import http.client
import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from internet_monitor import memoryreview, server
from internet_monitor.history import History
from internet_monitor.models import ProviderResult
from internet_monitor.providers import DemoProvider

TOKEN = "t0ken-" + "x" * 40
MID = "mem-" + "a" * 24
NOTES, DECIDE = memoryreview.PREFIX + "notes", memoryreview.PREFIX + "decide"


def make_app(**kw):
    route = lambda: ProviderResult(mode="live", source="t", data={"gateway": "192.168.1.1"})  # noqa: E731
    return server.App(provider=DemoProvider(seed=1), route_fn=route, history=History(), **kw)


@pytest.fixture
def gw(tmp_path):
    class H(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def _handle(self):
            n = int(self.headers.get("Content-Length") or 0)
            H.calls.append((self.command, self.path, self.headers.get("Authorization"), json.loads(self.rfile.read(n)) if n else None))
            body = json.dumps(H.answer[1]).encode()
            self.send_response(H.answer[0])
            if H.answer[0] == 302:
                self.send_header("Location", "/elsewhere")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        do_GET = do_POST = _handle

    H.calls, H.answer = [], (200, {"items": []})
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), H)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    token = tmp_path / "token"
    token.write_text(TOKEN + "\n")
    H.review = memoryreview.MemoryReview(f"http://127.0.0.1:{httpd.server_address[1]}", token, users=["Boss@example.com"])
    yield H
    httpd.shutdown()


def test_off_in_demo_mode_and_when_not_configured(gw):
    assert make_app(demo=True, memory_review=gw.review).get(NOTES)[0] == 400
    assert make_app().get(NOTES)[0] == 503 and make_app().post(DECIDE, {})[0] == 503
    assert gw.calls == []


def test_only_two_calls_reach_the_gateway(gw):
    app = make_app(memory_review=gw.review)
    assert app.get(NOTES, {"state": ["passed"], "before": ["12"], "task_id": ["x"], "limit": ["9999"]})[0] == 200
    assert app.post(DECIDE, {"task_id": "tid-1", "memory_id": MID, "action": "approve", "text": "x", "tenant": "t2"})[0] == 200
    assert gw.calls == [("GET", "/v1/memory/review?state=passed&limit=50&before=12", "Bearer " + TOKEN, None),
                        ("POST", f"/v1/tasks/tid-1/memory/{MID}/review", "Bearer " + TOKEN, {"action": "approve", "text": "x"})]
    for path in (memoryreview.PREFIX, NOTES + "/x", memoryreview.PREFIX + "../v1/tasks"):
        assert app.get(path)[0] == 404 and app.post(path, {})[0] == 404
    assert app.get(DECIDE)[0] == 404 and app.post(NOTES, {})[0] == 404 and len(gw.calls) == 2


@pytest.mark.parametrize("bad", [{}, {"task_id": "a/../../b", "memory_id": MID}, {"task_id": "tid-1", "memory_id": "mem-1/state"}, {"task_id": "tid-1\n", "memory_id": MID},
                                 {"task_id": ["tid-1"], "memory_id": MID}])
def test_ids_cannot_change_the_path(gw, bad):
    assert make_app(memory_review=gw.review).post(DECIDE, {"action": "reject", **bad})[0] == 400 and gw.calls == []


@pytest.mark.parametrize("q", [{"state": ["all"]}, {"before": ["1&state=x"]}, {"before": ["0"]}])
def test_bad_query(gw, q):
    assert make_app(memory_review=gw.review).get(NOTES, q)[0] == 400 and gw.calls == []


@pytest.mark.parametrize("answer,want,text", [((403, {"code": "review_forbidden"}), 502, "memory_reviewer"), ((401, {}), 502, "token"),
                                              ((409, {"code": "memory_not_active"}), 409, "chỗ khác"), ((422, {"code": "masked_not_confirmed"}), 422, "bị che"),
                                              ((500, []), 500, "500"), ((302, {}), 302, "302")])
def test_errors_are_explained_and_show_no_token(gw, answer, want, text):
    gw.answer = answer
    code, body = make_app(memory_review=gw.review).post(DECIDE, {"task_id": "tid-1", "memory_id": MID, "action": "reject"})
    assert code == (want if want >= 400 else 502) and text in body["error"] and TOKEN not in json.dumps(body) and len(gw.calls) == 1


def test_missing_token_and_dead_gateway(gw, tmp_path):
    gw.review.token_file = tmp_path / "missing"
    assert make_app(memory_review=gw.review).get(NOTES)[0] == 503 and gw.calls == []
    (tmp_path / "t").write_text(TOKEN)
    assert make_app(memory_review=memoryreview.MemoryReview("http://127.0.0.1:9", tmp_path / "t")).get(NOTES)[0] == 502


@pytest.mark.parametrize("url,ok", [("https://gw.example:8443", True), ("http://127.0.0.1:8080", True), ("http://10.0.0.1:8080", False), ("https://u:p@gw", False), ("https://gw/x", False), ("ftp://gw", False)])
def test_configured_from_env(monkeypatch, url, ok):
    monkeypatch.setenv("INTERNET_MONITOR_MEMORY_REVIEW_URL", url)
    assert make_app().memory_review is None                  # nobody is named: off
    monkeypatch.setenv("INTERNET_MONITOR_MEMORY_REVIEW_USERS", "boss@example.com")
    assert (make_app().memory_review is not None) is ok


@pytest.mark.parametrize("remote", [False, True])
def test_only_a_named_person_gets_through(gw, remote, tmp_path):
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), server.make_handler(make_app(memory_review=gw.review), remote, static_root=tmp_path))
    threading.Thread(target=httpd.serve_forever, daemon=True).start()

    def ask(method, *emails):
        conn = http.client.HTTPConnection("127.0.0.1", httpd.server_address[1], timeout=5)
        body = json.dumps({"task_id": "tid-1", "memory_id": MID, "action": "reject"}).encode() if method == "POST" else b""
        conn.putrequest(method, DECIDE if body else NOTES)
        for k, v in [(server.API_HEADER, "1"), ("Content-Type", "application/json"), ("Content-Length", str(len(body))), *(("Remote-Email", e) for e in emails)]:
            conn.putheader(k, v)
        conn.endheaders(body)
        return conn.getresponse().status
    try:
        for who in ([], [""], ["other@example.com"], ["boss@example.com", "other@example.com"], ["boss@example.com,other@example.com"]):
            for method in ("GET", "HEAD", "POST"):
                assert ask(method, *who) == 403
        assert gw.calls == []
        assert ask("GET", "boss@example.com") == 200 and ask("POST", "BOSS@example.com") == 200 and len(gw.calls) == 2
    finally:
        httpd.shutdown()
        httpd.server_close()
