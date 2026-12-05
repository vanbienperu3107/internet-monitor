"""Wi-Fi manager for hosts where wpa_supplicant (not NetworkManager) drives the card.

Talks to the wpa_supplicant control socket directly, so passphrases never appear
on a command line. Passphrases are stored as the derived WPA-PSK (64 hex chars,
same as ``wpa_passphrase``), never as plain text.

Connecting is transactional: if the new network does not associate, get an
address and reach the check hosts within the time budget, the previous network
is selected again and the new entry is removed. The config file is only
written (SAVE_CONFIG) after a successful switch.
"""

from __future__ import annotations

import hashlib
import os
import socket
import tempfile
import time
from typing import Callable, Dict, List, Optional

from .runner import run, run_host

IFACE = "wlp3s0"
CTRL_DIR = "/run/wpa_supplicant"
# Same dhclient invocation ifupdown uses for wlp3s0, so the exit hook (wifi-metric) runs.
DHCP_PID = f"/run/dhclient.{IFACE}.pid"
DHCP_LEASES = f"/var/lib/dhcp/dhclient.{IFACE}.leases"
DHCP_UNIT = f"im-dhclient-{IFACE}"  # transient unit that keeps the lease daemon alive
CHECK_HOSTS = ("149.104.66.174", "9.9.9.9")  # vpn4 (Tailscale DERP) first, then a public resolver
# Worst case of one connect: ASSOC + DHCP_RELEASE + DHCP_TIMEOUT + VERIFY (+ a few s
# rollback) must stay under the 60 s proxy timeout, or the browser never sees the answer.
ASSOC_TIMEOUT = 15.0
DHCP_RELEASE_TIMEOUT = 8.0
DHCP_TIMEOUT = 15.0
VERIFY_TIMEOUT = 15.0


class WifiError(Exception):
    pass


class WpaCtrl:
    """Minimal client for the wpa_supplicant control interface (UNIX datagram socket)."""

    def __init__(self, iface: str = IFACE, ctrl_dir: str = CTRL_DIR, timeout: float = 5.0) -> None:
        self.path = os.path.join(ctrl_dir, iface)
        self.timeout = timeout

    def request(self, cmd: str) -> str:
        local = os.path.join(tempfile.gettempdir(), f"im_wpa_{os.getpid()}_{time.monotonic_ns()}")
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
        try:
            sock.bind(local)
            sock.settimeout(self.timeout)
            sock.connect(self.path)
            sock.send(cmd.encode())
            return sock.recv(16384).decode(errors="replace")
        except OSError as exc:
            raise WifiError(f"wpa_supplicant control socket {self.path}: {exc}") from exc
        finally:
            sock.close()
            try:
                os.unlink(local)
            except OSError:
                pass


def wpa_psk(ssid: str, passphrase: str) -> str:
    """WPA-PSK from passphrase, identical to wpa_passphrase(8)."""
    return hashlib.pbkdf2_hmac("sha1", passphrase.encode(), ssid.encode(), 4096, 32).hex()


def validate(ssid: str, password: str) -> None:
    if not isinstance(ssid, str) or not 1 <= len(ssid.encode()) <= 32:
        raise ValueError("'ssid' must be 1-32 bytes")
    if not isinstance(password, str):
        raise ValueError("'password' must be a string")
    if password and not (8 <= len(password) <= 63 and all(32 <= ord(c) <= 126 for c in password)):
        raise ValueError("password must be 8-63 printable ASCII characters (empty for an open network)")


def _decode_ssid(text: str) -> str:
    """LIST_NETWORKS/STATUS print SSIDs with printf-style escapes (\\xNN, \\\\, \\")."""
    raw = bytearray()
    i = 0
    while i < len(text):
        c = text[i]
        if c == "\\" and i + 1 < len(text):
            n = text[i + 1]
            if n == "x" and i + 3 < len(text):
                raw.append(int(text[i + 2:i + 4], 16))
                i += 4
                continue
            raw.extend({"n": b"\n", "r": b"\r", "t": b"\t", "e": b"\x1b"}.get(n, n.encode()))
            i += 2
            continue
        raw.extend(c.encode())
        i += 1
    return raw.decode(errors="replace")


class WpaManager:
    def __init__(self, ctrl: Optional[WpaCtrl] = None, runner: Callable = run,
                 sleep: Callable[[float], None] = time.sleep, clock: Callable[[], float] = time.monotonic,
                 host_runner: Callable = run_host) -> None:
        self.ctrl = ctrl or WpaCtrl()
        self._run = runner
        self._host = host_runner
        self._sleep = sleep
        self._clock = clock

    # ── control-interface helpers ───────────────────────────────
    def _cmd(self, cmd: str) -> str:
        return self.ctrl.request(cmd).strip()

    def _ok(self, cmd: str) -> None:
        reply = self._cmd(cmd)
        if reply != "OK":
            # never echo the command itself: it may carry a PSK
            raise WifiError(f"wpa_supplicant refused {cmd.split(' ', 2)[0]} ({reply or 'no reply'})")

    def status(self) -> Dict[str, str]:
        out = {}
        for line in self._cmd("STATUS").splitlines():
            k, sep, v = line.partition("=")
            if sep:
                out[k] = v
        if "ssid" in out:
            out["ssid"] = _decode_ssid(out["ssid"])
        return out

    def networks(self) -> List[dict]:
        nets = []
        for line in self._cmd("LIST_NETWORKS").splitlines()[1:]:
            parts = line.split("\t")
            if len(parts) < 2 or not parts[0].isdigit():
                continue
            prio = self._cmd(f"GET_NETWORK {parts[0]} priority")
            nets.append({"id": int(parts[0]), "ssid": _decode_ssid(parts[1]),
                         "flags": parts[3] if len(parts) > 3 else "",
                         "priority": int(prio) if prio.lstrip("-").isdigit() else 0})
        return nets

    # ── public API ──────────────────────────────────────────────
    def saved(self) -> dict:
        st = self.status()
        current = int(st["id"]) if st.get("id", "").isdigit() and st.get("wpa_state") == "COMPLETED" else None
        nets = self.networks()
        for n in nets:
            n["current"] = n["id"] == current
            n.pop("flags", None)
        nets.sort(key=lambda n: (-n["priority"], n["ssid"].lower()))
        return {"interface": IFACE, "state": st.get("wpa_state"), "ssid": st.get("ssid") if current is not None else None,
                "ip_address": st.get("ip_address"), "networks": nets}

    def connect(self, ssid: str, password: str) -> dict:
        validate(ssid, password)
        st = self.status()
        prev_id = int(st["id"]) if st.get("id", "").isdigit() else None
        prev_ssid = st.get("ssid") if prev_id is not None else None
        nets = self.networks()
        existing = next((n for n in nets if n["ssid"] == ssid), None)
        if existing and existing["id"] == prev_id and not password and st.get("wpa_state") == "COMPLETED":
            return {"ok": True, "message": f"Already connected to {ssid}", "ssid": ssid}

        created = None
        if existing and not password:
            target = existing["id"]
        else:  # new network, or a saved one with a new password (added as a fresh entry)
            reply = self._cmd("ADD_NETWORK")
            if not reply.isdigit():
                raise WifiError(f"wpa_supplicant refused ADD_NETWORK ({reply or 'no reply'})")
            created = target = int(reply)

        try:
            if created is not None:
                self._ok(f"SET_NETWORK {target} ssid {ssid.encode().hex()}")
                if password:
                    self._ok(f"SET_NETWORK {target} psk {wpa_psk(ssid, password)}")
                else:
                    self._ok(f"SET_NETWORK {target} key_mgmt NONE")
            self._ok(f"SELECT_NETWORK {target}")
            self._wait_associated(ssid)
            if ssid != prev_ssid:
                self._renew_dhcp()
            self._wait_online()
        except WifiError as exc:
            notes = self._rollback(prev_id, prev_ssid, created, ssid)
            raise WifiError(f"{exc}; rollback: {notes}") from exc

        # success: keep the new network preferred, re-enable the others, persist
        top = max((n["priority"] for n in nets), default=0)
        self._ok(f"SET_NETWORK {target} priority {top + 1}")
        if created is not None and existing:
            self._ok(f"REMOVE_NETWORK {existing['id']}")  # replaced by the entry with the new password
        self._ok("ENABLE_NETWORK all")
        self._ok("SAVE_CONFIG")
        return {"ok": True, "message": f"Connected to {ssid} and saved", "ssid": ssid}

    def forget(self, ssid: str) -> dict:
        nets = self.networks()
        net = next((n for n in nets if n["ssid"] == ssid), None)
        if net is None:
            raise ValueError(f"no saved network named {ssid!r}")
        st = self.status()
        if st.get("id") == str(net["id"]) and st.get("wpa_state") == "COMPLETED":
            raise ValueError("cannot forget the network in use; connect to another one first")
        self._ok(f"REMOVE_NETWORK {net['id']}")
        self._ok("SAVE_CONFIG")
        return {"ok": True, "message": f"Forgot {ssid}"}

    # ── steps ───────────────────────────────────────────────────
    def _wait_associated(self, ssid: str) -> None:
        deadline = self._clock() + ASSOC_TIMEOUT
        while self._clock() < deadline:
            st = self.status()
            if st.get("wpa_state") == "COMPLETED" and st.get("ssid") == ssid:
                return
            self._sleep(1.0)
        raise WifiError(f"could not associate with {ssid} within {int(ASSOC_TIMEOUT)} s (wrong password or out of range?)")

    def _renew_dhcp(self) -> None:
        # outside the sandbox, or dhclient-script never sets the address (runner.HOST_COMMANDS)
        self._host(["dhclient", "-r", "-pf", DHCP_PID, "-lf", DHCP_LEASES, IFACE], timeout=DHCP_RELEASE_TIMEOUT)
        res = self._host(["dhclient", "-1", "-pf", DHCP_PID, "-lf", DHCP_LEASES, IFACE],
                         timeout=DHCP_TIMEOUT, unit=DHCP_UNIT, pidfile=DHCP_PID)
        if not res.ok:
            raise WifiError("DHCP failed: " + ((res.stderr or res.error or "").strip().splitlines() or ["no lease"])[-1])

    def _wait_online(self) -> None:
        deadline = self._clock() + VERIFY_TIMEOUT
        while self._clock() < deadline:
            for host in CHECK_HOSTS:
                if self._run(["ping", "-I", IFACE, "-c", "1", "-W", "2", host], timeout=4).ok:
                    return
            self._sleep(1.0)
        raise WifiError(f"connected but no Internet via {IFACE} within {int(VERIFY_TIMEOUT)} s")

    def _rollback(self, prev_id: Optional[int], prev_ssid: Optional[str], created: Optional[int], ssid: str) -> str:
        notes = []
        try:
            if prev_id is not None:
                self._ok(f"SELECT_NETWORK {prev_id}")
                notes.append(f"back to {prev_ssid}")
            if created is not None:
                self._ok(f"REMOVE_NETWORK {created}")
                notes.append("new entry removed")
            self._ok("ENABLE_NETWORK all")
            if prev_id is not None and prev_ssid != ssid:
                self._wait_associated(prev_ssid)
                self._renew_dhcp()
        except WifiError as exc:
            notes.append(f"ROLLBACK INCOMPLETE: {exc}")
        return ", ".join(notes) or "nothing to restore"
