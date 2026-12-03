"""Primary/backup Internet uplink switch (Wi-Fi Manager card).

On this host the primary path is the default route with the lowest metric (USB
MiFi, metric 10) and Wi-Fi (``wifimgr.IFACE``, metric 100) is the backup.
"Use backup" adds ``default via <Wi-Fi gateway> dev <wifi> metric 1``, which wins
over every other default route; switching back deletes exactly that route.

* The wanted state is kept in memory only: a service restart or a reboot always
  returns to the primary path (the leftover override is removed at start).
* The dhclient exit hook ``wifi-metric`` runs ``ip route del default dev wlp3s0``
  on every Wi-Fi lease renewal, which removes the override. While backup is
  wanted, a keeper thread puts it back every few seconds and counts each repair.
* There is deliberately no automatic fallback when the backup loses Internet.
* Status is always read from the kernel routing table, never from the flag.
"""

from __future__ import annotations

import json
import threading
from typing import Callable, List, Optional

from .runner import run
from .wifimgr import IFACE as BACKUP_IFACE

OVERRIDE_METRIC = 1


class UplinkError(Exception):
    pass


class UplinkSwitch:
    def __init__(self, backup_iface: str = BACKUP_IFACE, runner: Callable = run, keep_every_s: float = 5.0) -> None:
        self.backup_iface = backup_iface
        self._run = runner
        self.keep_every_s = keep_every_s
        self._want_backup = False
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self._thread: Optional[threading.Thread] = None
        self.repairs = 0  # times the keeper had to re-add a removed override
        self.last_error: Optional[str] = None

    # ── kernel state ─────────────────────────────────────────────
    def _routes(self) -> List[dict]:
        r = self._run(["ip", "-j", "-4", "route", "show", "default"], timeout=5)
        if not r.ok:
            raise UplinkError(f"ip route failed: {r.error or r.stderr.strip() or r.returncode}")
        try:
            data = json.loads(r.stdout or "[]")
        except ValueError as exc:
            raise UplinkError(f"unexpected 'ip -j route' output: {exc}") from exc
        return [{"dev": x.get("dev"), "gateway": x.get("gateway"), "metric": x.get("metric", 0),
                 "linkdown": "linkdown" in (x.get("flags") or [])} for x in data]

    def _is_override(self, r: dict) -> bool:
        return r["dev"] == self.backup_iface and r["metric"] == OVERRIDE_METRIC

    def _ip(self, args: List[str]) -> None:
        r = self._run(args, timeout=5)
        if not r.ok:
            raise UplinkError(f"{' '.join(args)}: {r.stderr.strip() or r.error or r.returncode}")

    def _apply(self) -> bool:
        """Make the kernel match the wanted state. Returns True if a route was changed."""
        routes = self._routes()
        has = any(self._is_override(r) for r in routes)
        if self._want_backup and not has:
            gw = next((r["gateway"] for r in routes if r["dev"] == self.backup_iface and r["gateway"]), None)
            if not gw:
                raise UplinkError(f"backup {self.backup_iface} has no default gateway (Wi-Fi not connected?)")
            self._ip(["ip", "route", "add", "default", "via", gw, "dev", self.backup_iface,
                      "metric", str(OVERRIDE_METRIC)])
            return True
        if not self._want_backup and has:
            self._ip(["ip", "route", "del", "default", "dev", self.backup_iface, "metric", str(OVERRIDE_METRIC)])
            return True
        return False

    # ── API ──────────────────────────────────────────────────────
    def status(self) -> dict:
        routes = self._routes()
        normal = sorted((r for r in routes if not self._is_override(r)), key=lambda r: r["metric"])
        active = min(routes, key=lambda r: r["metric"]) if routes else None
        return {
            "mode": "live",
            "backup_iface": self.backup_iface,
            "primary": next((r for r in normal if r["dev"] != self.backup_iface), None),
            "backup": next((r for r in normal if r["dev"] == self.backup_iface), None),
            "active_dev": active["dev"] if active else None,
            "using_backup": any(self._is_override(r) for r in routes),
            "want_backup": self._want_backup,
            "repairs": self.repairs,
            "keeper_error": self.last_error,
        }

    def set_backup(self, on: bool) -> dict:
        with self._lock:
            previous = self._want_backup
            self._want_backup = on
            try:
                self._apply()
            except UplinkError:
                self._want_backup = previous  # a failed switch must not be retried later by the keeper
                raise
            self.last_error = None
        st = self.status()
        if st["using_backup"] != on:
            raise UplinkError("route change did not take effect")
        return st

    # ── keeper ───────────────────────────────────────────────────
    def keep_once(self) -> None:
        with self._lock:
            if not self._want_backup:
                return
            try:
                if self._apply():
                    self.repairs += 1
                self.last_error = None
            except UplinkError as exc:
                self.last_error = str(exc)

    def _loop(self) -> None:
        while not self._stop.wait(self.keep_every_s):
            self.keep_once()

    def start(self) -> None:
        self.set_backup(False)  # restart = back to primary; removes an override left by a previous run
        if self._thread and self._thread.is_alive():
            return
        self._stop.clear()
        self._thread = threading.Thread(target=self._loop, name="internet-monitor-uplink", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        if self._thread:
            self._thread.join(timeout=5)
        try:
            self.set_backup(False)
        except UplinkError:
            pass  # stopping must not fail; the next start() removes the override again
