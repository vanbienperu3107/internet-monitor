"""Wi-Fi manager (wpa_supplicant control socket).

The point of this module is that switching networks from the dashboard must never
leave the host offline or with a broken saved config. These tests pin that down:
failures roll back to the previous network and do not touch the config file.
"""

import pytest

from internet_monitor import server, wifimgr
from internet_monitor.runner import CommandResult


class FakeWpa:
    """Small model of wpa_supplicant: networks, current selection, config saves."""

    def __init__(self, good_psk=None, online=True):
        self.nets = {0: {"ssid": "VOTAM", "psk": "x" * 64, "priority": 100},
                     1: {"ssid": "BITEL INTERNET", "psk": "y" * 64, "priority": 50}}
        self.current = 0
        self.good_psk = good_psk or {}  # ssid -> psk that associates
        self.online = online
        self.saves = 0
        self.log = []

    def request(self, cmd):
        self.log.append(cmd)
        op, *args = cmd.split(" ", 3)
        if op == "STATUS":
            if self.current is None:
                return "wpa_state=SCANNING\n"
            n = self.nets[self.current]
            return f"bssid=aa:bb:cc:dd:ee:ff\nssid={n['ssid']}\nid={self.current}\nwpa_state=COMPLETED\nip_address=192.168.1.15\n"
        if op == "LIST_NETWORKS":
            rows = ["network id / ssid / bssid / flags"]
            rows += [f"{i}\t{n['ssid']}\tany\t{'[CURRENT]' if i == self.current else ''}" for i, n in self.nets.items()]
            return "\n".join(rows) + "\n"
        if op == "GET_NETWORK":
            return str(self.nets[int(args[0])][args[1]])
        if op == "ADD_NETWORK":
            i = max(self.nets) + 1
            self.nets[i] = {"ssid": "", "psk": None, "priority": 0}
            return f"{i}\n"
        if op == "SET_NETWORK":
            i, key, val = int(args[0]), args[1], args[2]
            if key == "ssid":
                val = bytes.fromhex(val).decode()
            if key == "priority":
                val = int(val)
            self.nets[i][key] = val
            return "OK\n"
        if op == "SELECT_NETWORK":
            n = self.nets[int(args[0])]
            ok = n.get("key_mgmt") == "NONE" or n["psk"] == self.good_psk.get(n["ssid"], n["psk"] if int(args[0]) < 2 else None)
            self.current = int(args[0]) if ok else None
            return "OK\n"
        if op == "REMOVE_NETWORK":
            del self.nets[int(args[0])]
            return "OK\n"
        if op in ("ENABLE_NETWORK",):
            return "OK\n"
        if op == "SAVE_CONFIG":
            self.saves += 1
            return "OK\n"
        return "UNKNOWN COMMAND\n"


def make(fake, host_calls=None):
    def runner(args, timeout=5.0):
        if args[0] == "ping":
            return CommandResult(args, 0 if fake.online else 1)
        return CommandResult(args, 0)

    def host_runner(args, timeout=30.0, unit=None, pidfile=None):
        if host_calls is not None:
            host_calls.append((list(args), unit, pidfile))
        return CommandResult(args, 0)
    clock = iter(range(0, 10_000))
    return wifimgr.WpaManager(ctrl=fake, runner=runner, sleep=lambda s: None, clock=lambda: next(clock),
                              host_runner=host_runner)


def test_psk_matches_wpa_passphrase_reference_vector():
    # IEEE 802.11i-2004 annex H.4 test vector
    assert wifimgr.wpa_psk("IEEE", "password") == "f42c6fc52df0ebef9ebb4b90b38a5f902e83fe1b135a70e23aed762e9710a12e"


def test_connect_new_network_saves_hashed_psk_and_prefers_it():
    psk = wifimgr.wpa_psk("Cafe", "secret123")
    fake = FakeWpa(good_psk={"Cafe": psk})
    res = make(fake).connect("Cafe", "secret123")
    new = next(n for n in fake.nets.values() if n["ssid"] == "Cafe")
    assert res["ok"] and fake.nets[fake.current] is new
    assert new["psk"] == psk  # stored derived key, not the passphrase
    assert not any("secret123" in c for c in fake.log)  # passphrase never sent anywhere
    assert new["priority"] == 101  # above the previous top so it is chosen after reboot
    assert fake.saves == 1


def test_wrong_password_rolls_back_and_does_not_touch_config():
    fake = FakeWpa(good_psk={"Cafe": "z" * 64})
    with pytest.raises(wifimgr.WifiError) as exc:
        make(fake).connect("Cafe", "wrongpass")
    assert fake.current == 0  # back on VOTAM
    assert all(n["ssid"] != "Cafe" for n in fake.nets.values())
    assert fake.saves == 0
    assert "rollback" in str(exc.value) and "wrongpass" not in str(exc.value)


def test_associated_but_offline_rolls_back():
    psk = wifimgr.wpa_psk("NoNet", "secret123")
    fake = FakeWpa(good_psk={"NoNet": psk}, online=False)
    with pytest.raises(wifimgr.WifiError, match="no Internet"):
        make(fake).connect("NoNet", "secret123")
    assert fake.nets[fake.current]["ssid"] == "VOTAM" and fake.saves == 0


def test_saved_network_without_password_reuses_entry():
    fake = FakeWpa()
    make(fake).connect("BITEL INTERNET", "")
    assert fake.current == 1 and len(fake.nets) == 2  # no duplicate entry
    assert fake.nets[1]["priority"] == 101


def test_forget_refuses_current_network():
    fake = FakeWpa()
    with pytest.raises(ValueError, match="in use"):
        make(fake).forget("VOTAM")
    make(fake).forget("BITEL INTERNET")
    assert [n["ssid"] for n in fake.nets.values()] == ["VOTAM"] and fake.saves == 1


def test_password_validation():
    for bad in ("short", "x" * 64, "tiếng việt1"):
        with pytest.raises(ValueError):
            wifimgr.validate("Cafe", bad)
    wifimgr.validate("Cafe", "")  # open network


def test_decode_escaped_ssid():
    assert wifimgr._decode_ssid(r"Caf\xc3\xa9 \"5G\"") == 'Café "5G"'


def test_server_routes_and_demo_guard():
    fake = FakeWpa()
    app = server.App(demo=False, provider=server.get_provider(demo=True), wifi_manager=make(fake))
    status, body = app.get("/api/v1/wifi/saved")
    assert status == 200 and body["ssid"] == "VOTAM" and body["networks"][0]["current"]
    assert app.post("/api/v1/wifi/connect", {})[0] == 400
    assert app.post("/api/v1/wifi/forget", {"ssid": "VOTAM"})[0] == 400
    demo = server.App(demo=True, provider=server.get_provider(demo=True), wifi_manager=make(FakeWpa()))
    assert demo.post("/api/v1/wifi/connect", {"ssid": "x", "password": ""})[0] == 400


def test_ctrl_socket_roundtrip(tmp_path):
    import socket
    import threading
    srv = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
    srv.bind(str(tmp_path / "wlp3s0"))

    def serve():
        data, addr = srv.recvfrom(4096)
        srv.sendto(b"PONG" if data == b"PING" else b"FAIL", addr)
    t = threading.Thread(target=serve)
    t.start()
    try:
        assert wifimgr.WpaCtrl(ctrl_dir=str(tmp_path)).request("PING") == "PONG"
    finally:
        t.join(2)
        srv.close()
    with pytest.raises(wifimgr.WifiError, match="control socket"):
        wifimgr.WpaCtrl(ctrl_dir=str(tmp_path / "missing"), timeout=0.5).request("PING")


def test_dhcp_runs_outside_sandbox_and_keeps_lease_daemon():
    # 2026-12-04: dhclient started from the NoNewPrivileges service got a lease but
    # AppArmor blocked dhclient-script, so the new IP was never set and every switch
    # to another subnet rolled back. DHCP must go through run_host, and the renewing
    # daemon must stay alive (pidfile) or the address expires with the lease.
    calls = []
    psk = wifimgr.wpa_psk("Cafe", "secret123")
    make(FakeWpa(good_psk={"Cafe": psk}), host_calls=calls).connect("Cafe", "secret123")
    assert [c[0][1] for c in calls] == ["-r", "-1"]
    assert calls[1][1:] == (wifimgr.DHCP_UNIT, wifimgr.DHCP_PID)


def test_worst_case_connect_fits_proxy_timeout():
    # nginx/Pangolin drop the request at 60 s; past that the UI hangs on "Connecting..."
    total = wifimgr.ASSOC_TIMEOUT + wifimgr.DHCP_RELEASE_TIMEOUT + wifimgr.DHCP_TIMEOUT + wifimgr.VERIFY_TIMEOUT
    assert total <= 55
