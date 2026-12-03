"""Uplink switch (primary USB / backup Wi-Fi).

Pins down why the module exists: switching must change which default route the
kernel uses, switching back must restore the primary exactly, a lease renewal
that deletes the override must not silently put traffic back on the primary
while the card still says "backup", and a failed switch must not come back later.
"""

import json

import pytest

from internet_monitor import server
from internet_monitor.runner import CommandResult
from internet_monitor.uplink import UplinkError, UplinkSwitch


class FakeIp:
    """Small model of the kernel default routes behind `ip -j route` / add / del."""

    def __init__(self, wifi_gw="192.168.1.1"):
        self.routes = [{"dst": "default", "gateway": "192.168.1.1", "dev": "enx0", "metric": 10, "flags": []}]
        if wifi_gw:
            self.routes.append({"dst": "default", "gateway": wifi_gw, "dev": "wlp3s0", "metric": 100, "flags": []})
        self.calls = []

    def __call__(self, args, timeout=5.0):
        self.calls.append(list(args))
        if args[:3] == ["ip", "-j", "-4"]:
            return CommandResult(args, 0, json.dumps(self.routes))
        if args[:3] == ["ip", "route", "add"]:
            gw, dev, metric = args[5], args[7], int(args[9])
            self.routes.append({"dst": "default", "gateway": gw, "dev": dev, "metric": metric, "flags": []})
            return CommandResult(args, 0)
        if args[:3] == ["ip", "route", "del"]:
            dev, metric = args[5], int(args[7])
            self.routes = [r for r in self.routes if not (r["dev"] == dev and r["metric"] == metric)]
            return CommandResult(args, 0)
        raise AssertionError(f"unexpected command {args}")

    def active_dev(self):
        return min(self.routes, key=lambda r: r["metric"])["dev"]

    def renew_hook(self):
        """What /etc/dhcp/dhclient-exit-hooks.d/wifi-metric does: drops the first wlp3s0 default."""
        wl = sorted((r for r in self.routes if r["dev"] == "wlp3s0"), key=lambda r: r["metric"])
        self.routes.remove(wl[0])


def test_switch_to_backup_and_back_restores_primary():
    ip = FakeIp()
    sw = UplinkSwitch(runner=ip)
    st = sw.set_backup(True)
    assert ip.active_dev() == "wlp3s0" and st["using_backup"] and st["active_dev"] == "wlp3s0"
    assert st["primary"]["dev"] == "enx0" and st["backup"]["metric"] == 100  # override not shown as "backup"
    st = sw.set_backup(False)
    assert ip.active_dev() == "enx0" and not st["using_backup"]
    assert len(ip.routes) == 2  # only our route was removed


def test_keeper_repairs_override_removed_by_lease_renewal():
    # Why: the wifi-metric hook deletes the override on renew; without repair traffic
    # silently returns to USB while the switch still reads "backup".
    ip = FakeIp()
    sw = UplinkSwitch(runner=ip)
    sw.set_backup(True)
    ip.renew_hook()
    assert ip.active_dev() == "enx0"
    sw.keep_once()
    assert ip.active_dev() == "wlp3s0" and sw.repairs == 1


def test_keeper_does_nothing_when_primary_wanted():
    ip = FakeIp()
    sw = UplinkSwitch(runner=ip)
    sw.keep_once()
    assert not [c for c in ip.calls if c[:2] == ["ip", "route"]]  # no add/del issued
    assert ip.active_dev() == "enx0"


def test_no_wifi_gateway_fails_loud_and_is_not_retried_later():
    # Why: a refused switch must not turn on by itself when Wi-Fi comes back.
    ip = FakeIp(wifi_gw=None)
    sw = UplinkSwitch(runner=ip)
    with pytest.raises(UplinkError, match="no default gateway"):
        sw.set_backup(True)
    ip.routes.append({"dst": "default", "gateway": "192.168.1.1", "dev": "wlp3s0", "metric": 100, "flags": []})
    sw.keep_once()
    assert ip.active_dev() == "enx0" and not sw.status()["want_backup"]


def test_start_removes_leftover_override():
    # Why: the user chose "restart = back to primary"; the kernel route outlives the process.
    ip = FakeIp()
    ip.routes.append({"dst": "default", "gateway": "192.168.1.1", "dev": "wlp3s0", "metric": 1, "flags": []})
    sw = UplinkSwitch(runner=ip, keep_every_s=3600)
    sw.start()
    try:
        assert ip.active_dev() == "enx0"
    finally:
        sw.stop()


def test_api_validation_demo_and_switch():
    ip = FakeIp()
    app = server.App(demo=False, uplink=UplinkSwitch(runner=ip))
    assert app.post("/api/v1/uplink", {"backup": "yes"})[0] == 400
    code, body = app.post("/api/v1/uplink", {"backup": True})
    assert code == 200 and body["using_backup"] and ip.active_dev() == "wlp3s0"
    code, body = app.get("/api/v1/uplink")
    assert code == 200 and body["active_dev"] == "wlp3s0"
    assert server.App(demo=True, uplink=UplinkSwitch(runner=ip)).post("/api/v1/uplink", {"backup": False})[0] == 400
    assert server.App(demo=False).get("/api/v1/uplink")[1]["mode"] == "unavailable"


def test_api_reports_switch_failure():
    app = server.App(demo=False, uplink=UplinkSwitch(runner=FakeIp(wifi_gw=None)))
    code, body = app.post("/api/v1/uplink", {"backup": True})
    assert code == 502 and "no default gateway" in body["error"]
