"""Continuous ICMP latency probe behind the dashboard's Latency card.

One echo request per second to 1.1.1.1. When that reply is lost the same
tick tries 8.8.8.8, so one resolver having a bad moment does not read as an
outage. Roughly 100 bytes of traffic per second. Not started in demo mode.
"""

from __future__ import annotations

import threading
import time
from collections import deque
from typing import Deque, Optional, Tuple

from . import probes

TARGETS: Tuple[str, ...] = ("1.1.1.1", "8.8.8.8")


class Pinger:
    def __init__(self, targets: Tuple[str, ...] = TARGETS, interval_s: float = 1.0, window: int = 60,
                 ping_fn=probes.ping) -> None:
        self.targets = tuple(targets)
        self.interval_s = max(0.5, float(interval_s))
        self._ping = ping_fn
        self._window: Deque[Optional[float]] = deque(maxlen=max(3, int(window)))
        self._last: Optional[dict] = None
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self._thread: Optional[threading.Thread] = None

    def tick(self) -> dict:
        result = {"ts": time.time(), "target": self.targets[0], "rtt_ms": None, "error": None}
        for target in self.targets:
            s = self._ping(target, count=1, timeout_s=1.0)
            result["target"] = target
            if s.rtts_ms:
                result["rtt_ms"], result["error"] = s.rtts_ms[0], None
                break
            result["error"] = s.error or "no reply"
        with self._lock:
            self._window.append(result["rtt_ms"])  # None = lost, counts toward loss_pct
            self._last = result
        return result

    def status(self) -> dict:
        with self._lock:
            last = dict(self._last) if self._last else None
            window = list(self._window)
        rtts = [r for r in window if r is not None]
        stats = probes.LatencySample("/".join(self.targets), "icmp", len(window), len(rtts), rtts)
        return {"mode": "live", "running": self.running, "interval_s": self.interval_s,
                "targets": list(self.targets), "last": last, "window": len(window),
                "median_ms": stats.median_ms, "jitter_ms": stats.jitter_ms, "loss_pct": stats.loss_pct}

    def _loop(self) -> None:
        while not self._stop.is_set():
            started = time.monotonic()
            try:
                self.tick()
            except Exception as exc:  # keep pinging; surface the error to the card
                with self._lock:
                    self._window.append(None)
                    self._last = {"ts": time.time(), "target": None, "rtt_ms": None,
                                  "error": f"{type(exc).__name__}: {exc}"}
            self._stop.wait(max(0.0, self.interval_s - (time.monotonic() - started)))

    def start(self) -> None:
        if self._thread and self._thread.is_alive():
            return
        self._stop.clear()
        self._thread = threading.Thread(target=self._loop, name="internet-monitor-pinger", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        if self._thread:
            self._thread.join(timeout=5)

    @property
    def running(self) -> bool:
        return bool(self._thread and self._thread.is_alive())
