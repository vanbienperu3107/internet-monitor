"""Pinger feeds the dashboard Latency card: one reading per second, with fallback."""

from internet_monitor import server
from internet_monitor.pinger import Pinger
from internet_monitor.probes import LatencySample
from internet_monitor.providers import DemoProvider


def fake_ping(replies):
    """replies: {target: [rtt or None, ...]} consumed in order; records call order."""
    calls = []

    def ping(host, count=1, timeout_s=1.0):
        calls.append(host)
        rtt = replies[host].pop(0)
        return LatencySample(host, "icmp", 1, 0 if rtt is None else 1, [] if rtt is None else [rtt])

    return ping, calls


def test_primary_reply_does_not_touch_fallback():
    # Why: the card must show 1.1.1.1 and not double the probe traffic when it answers.
    ping, calls = fake_ping({"1.1.1.1": [12.5], "8.8.8.8": []})
    r = Pinger(ping_fn=ping).tick()
    assert (r["target"], r["rtt_ms"], r["error"]) == ("1.1.1.1", 12.5, None)
    assert calls == ["1.1.1.1"]


def test_lost_primary_falls_back_in_same_tick():
    # Why: one resolver dropping a packet must not show the link as down.
    ping, calls = fake_ping({"1.1.1.1": [None], "8.8.8.8": [30.0]})
    r = Pinger(ping_fn=ping).tick()
    assert (r["target"], r["rtt_ms"]) == ("8.8.8.8", 30.0)
    assert calls == ["1.1.1.1", "8.8.8.8"]


def test_both_lost_counts_as_loss_and_reports_timeout():
    # Why: a real outage must be visible (Timeout + loss %), not hidden as the last good value.
    ping, _ = fake_ping({"1.1.1.1": [10.0, None, 12.0], "8.8.8.8": [None]})
    p = Pinger(ping_fn=ping)
    p.tick(); p.tick(); p.tick()
    st = p.status()
    assert st["loss_pct"] == 33.3
    assert st["window"] == 3
    assert st["last"]["rtt_ms"] == 12.0


def test_status_before_first_tick_has_no_reading():
    st = Pinger(ping_fn=lambda *a, **k: None).status()
    assert st["last"] is None and st["loss_pct"] is None and st["mode"] == "live"


def test_latency_endpoint_live_demo_and_missing():
    ping, _ = fake_ping({"1.1.1.1": [9.0], "8.8.8.8": []})
    p = Pinger(ping_fn=ping)
    p.tick()
    app = server.App(demo=False, provider=DemoProvider(), pinger=p)
    code, body = app.get("/api/v1/latency")
    assert code == 200 and body["last"]["rtt_ms"] == 9.0

    code, body = server.App(demo=False, provider=DemoProvider()).get("/api/v1/latency")
    assert code == 200 and body["mode"] == "unavailable"

    # Why: demo mode must never present a real-looking number.
    code, body = server.App(demo=True, pinger=p).get("/api/v1/latency")
    assert body["mode"] == "unavailable"
