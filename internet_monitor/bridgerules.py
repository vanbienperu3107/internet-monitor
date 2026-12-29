"""Bridge Rules tab: forwards a fixed set of calls to the bridge-rules-admin agent on CT104.

The agent owns the command rules of bridge-mcp (PostgreSQL CT103, DB bridge_rules) and applies them
to the running bridge. This side only adds the shared token (read from a root-only file, never sent to
the browser) and refuses any path that is not on the allowlist below.

Enabled when INTERNET_MONITOR_BRIDGE_RULES_URL is set; the token file defaults to
/etc/internet-monitor/bridge-rules-admin.token (INTERNET_MONITOR_BRIDGE_RULES_TOKEN_FILE).
"""

import json
import urllib.error
import urllib.request
from pathlib import Path
from typing import Callable, Optional, Tuple

from . import config

PREFIX = "/api/v1/bridgerules/"
GET_PATHS = {"status", "rules", "versions", "cases", "open/denied"}
POST_PATHS = {"rules/save": 45, "rules/toggle": 15, "rules/delete": 15, "mode": 15, "test": 40, "import": 15,
              "cases/save": 15, "cases/delete": 15, "check": 90,
              "open/analyze": 40, "open/suggest": 85, "open/add": 90,
              "versions/restore": 15, "code": 25, "reload": 90}
DEFAULT_TOKEN_FILE = "/etc/internet-monitor/bridge-rules-admin.token"


class BridgeRulesAdmin:
    def __init__(self, url: str, token_file: Path, opener: Callable = urllib.request.urlopen):
        self.url = url.rstrip("/")
        self.token_file = token_file
        self.opener = opener

    @classmethod
    def from_env(cls) -> Optional["BridgeRulesAdmin"]:
        url = config.env("BRIDGE_RULES_URL")
        if not url:
            return None
        return cls(url, Path(config.env("BRIDGE_RULES_TOKEN_FILE", DEFAULT_TOKEN_FILE)))

    def forward(self, method: str, path: str, body: Optional[dict] = None) -> Tuple[int, dict]:
        sub = path[len(PREFIX):] if path.startswith(PREFIX) else ""
        if method == "GET" and sub in GET_PATHS:
            return self._call("GET", "/v1/" + sub, None, 15)
        if method == "POST" and sub in POST_PATHS:
            return self._call("POST", "/v1/" + sub, body or {}, POST_PATHS[sub])
        return 404, {"error": "not found"}

    def _call(self, method: str, path: str, body: Optional[dict], timeout: float) -> Tuple[int, dict]:
        try:  # read per call so a rotated token works without a restart
            secret = self.token_file.read_text().strip()
        except OSError:
            secret = ""
        if not secret:
            return 503, {"error": f"bridge-rules-admin token missing ({self.token_file})"}
        data = None if body is None else json.dumps(body).encode()
        req = urllib.request.Request(self.url + path, data=data, method=method,
                                     headers={"X-Admin-Token": secret, "Content-Type": "application/json"})
        try:
            with self.opener(req, timeout=timeout) as r:
                return r.status, json.loads(r.read() or b"{}")
        except urllib.error.HTTPError as exc:
            if exc.code in (401, 403):  # the agent refused this host, not the browser user
                return 502, {"error": f"bridge-rules-admin refused this host (HTTP {exc.code}): check token/allowlist"}
            try:
                payload = json.loads(exc.read() or b"{}")
            except ValueError:
                payload = {}
            return exc.code, {"error": payload.get("error") or f"agent HTTP {exc.code}"}
        except (urllib.error.URLError, OSError, ValueError) as exc:
            reason = getattr(exc, "reason", exc)
            return 502, {"error": f"bridge-rules-admin unreachable: {reason}"}
