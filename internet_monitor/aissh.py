"""SSH credentials tab: forwards a fixed set of calls to the ai-ssh-admin agent on CT104.

Same design as oraclemcp.py / mysqlmcp.py. The agent owns /etc/ai-ssh (hosts + per-user passwords),
the jump (10.121.13.186) password copies, the tunnels it created and the optional login keys.
This side only adds the shared token (read from a root-only file, never sent to the browser)
and refuses any path that is not on the allowlist below.

Enabled when INTERNET_MONITOR_AI_SSH_URL is set; the token file defaults to
/etc/internet-monitor/ai-ssh-admin.token (INTERNET_MONITOR_AI_SSH_TOKEN_FILE).
"""

import json
import urllib.error
import urllib.request
from pathlib import Path
from typing import Callable, Optional, Tuple

from . import config

PREFIX = "/api/v1/aissh/"
GET_PATHS = {"status", "hosts", "jump"}
POST_PATHS = {
    "hosts/save": 30, "hosts/delete": 30, "hosts/hostkey": 30, "hosts/trust": 30,
    "users/save": 15, "users/delete": 15, "users/reveal": 15, "users/test": 70,
    "keys/push": 150, "keys/test": 70, "keys/remove": 70,
    "jump/reveal": 15, "jump/test": 40, "jump/save": 90, "tunnels/restart": 40,
    "op/lookup": 70, "op/import": 150,
}
DEFAULT_TOKEN_FILE = "/etc/internet-monitor/ai-ssh-admin.token"


class AiSshAdmin:
    def __init__(self, url: str, token_file: Path, opener: Callable = urllib.request.urlopen):
        self.url = url.rstrip("/")
        self.token_file = token_file
        self.opener = opener

    @classmethod
    def from_env(cls) -> Optional["AiSshAdmin"]:
        url = config.env("AI_SSH_URL")
        if not url:
            return None
        return cls(url, Path(config.env("AI_SSH_TOKEN_FILE", DEFAULT_TOKEN_FILE)))

    def forward(self, method: str, path: str, body: Optional[dict] = None) -> Tuple[int, dict]:
        sub = path[len(PREFIX):] if path.startswith(PREFIX) else ""
        if method == "GET" and sub in GET_PATHS:
            return self._call("GET", "/v1/" + sub, None, 30)
        if method == "POST" and sub in POST_PATHS:
            return self._call("POST", "/v1/" + sub, body or {}, POST_PATHS[sub])
        return 404, {"error": "not found"}

    def _call(self, method: str, path: str, body: Optional[dict], timeout: float) -> Tuple[int, dict]:
        try:  # read per call so a rotated token works without a restart
            token = self.token_file.read_text().strip()
        except OSError:
            token = ""
        if not token:
            return 503, {"error": f"SSH admin token missing ({self.token_file})"}
        data = None if body is None else json.dumps(body).encode()
        req = urllib.request.Request(self.url + path, data=data, method=method,
                                     headers={"X-Admin-Token": token, "Content-Type": "application/json"})
        try:
            with self.opener(req, timeout=timeout) as r:
                return r.status, json.loads(r.read() or b"{}")
        except urllib.error.HTTPError as exc:
            if exc.code in (401, 403):  # the agent refused this host, not the browser user
                return 502, {"error": f"SSH admin agent refused this host (HTTP {exc.code}): check token/allowlist"}
            try:
                payload = json.loads(exc.read() or b"{}")
            except ValueError:
                payload = {}
            return exc.code, {"error": payload.get("error") or f"agent HTTP {exc.code}"}
        except (urllib.error.URLError, OSError, ValueError) as exc:
            reason = getattr(exc, "reason", exc)
            return 502, {"error": f"SSH admin agent unreachable: {reason}"}
