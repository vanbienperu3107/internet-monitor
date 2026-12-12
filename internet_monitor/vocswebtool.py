"""vOCS WebTool tab: forwards a fixed set of calls to the vocs-webtool-admin agent on CT104.

Same design as mysqlmcp.py / oraclemcp.py. The agent owns the encrypted vOAM / WebTool logins
(DB aissh, table webtool_credentials) and the SOCKS relay used by the vocs-webtool MCP.
This side only adds the shared token (read from a root-only file, never sent to the
browser) and refuses any path that is not on the allowlist below.

Enabled when INTERNET_MONITOR_VOCS_WEBTOOL_URL is set; the token file defaults to
/etc/internet-monitor/vocs-webtool-admin.token (INTERNET_MONITOR_VOCS_WEBTOOL_TOKEN_FILE).
"""

import json
import urllib.error
import urllib.request
from pathlib import Path
from typing import Callable, Optional, Tuple

from . import config

PREFIX = "/api/v1/vocswebtool/"
GET_PATHS = {"status", "credentials"}
POST_PATHS = {"credentials/save": 15, "credentials/reveal": 15, "credentials/test": 40, "socks/restart": 45}
DEFAULT_TOKEN_FILE = "/etc/internet-monitor/vocs-webtool-admin.token"


class VocsWebtoolAdmin:
    def __init__(self, url: str, token_file: Path, opener: Callable = urllib.request.urlopen):
        self.url = url.rstrip("/")
        self.token_file = token_file
        self.opener = opener

    @classmethod
    def from_env(cls) -> Optional["VocsWebtoolAdmin"]:
        url = config.env("VOCS_WEBTOOL_URL")
        if not url:
            return None
        return cls(url, Path(config.env("VOCS_WEBTOOL_TOKEN_FILE", DEFAULT_TOKEN_FILE)))

    def forward(self, method: str, path: str, body: Optional[dict] = None) -> Tuple[int, dict]:
        sub = path[len(PREFIX):] if path.startswith(PREFIX) else ""
        if method == "GET" and sub in GET_PATHS:
            return self._call("GET", "/v1/" + sub, None, 15)
        if method == "POST" and sub in POST_PATHS:
            return self._call("POST", "/v1/" + sub, body or {}, POST_PATHS[sub])
        return 404, {"error": "not found"}

    def _call(self, method: str, path: str, body: Optional[dict], timeout: float) -> Tuple[int, dict]:
        try:  # read per call so a rotated token works without a restart
            token = self.token_file.read_text().strip()
        except OSError:
            token = ""
        if not token:
            return 503, {"error": f"vOCS WebTool admin token missing ({self.token_file})"}
        data = None if body is None else json.dumps(body).encode()
        req = urllib.request.Request(self.url + path, data=data, method=method,
                                     headers={"X-Admin-Token": token, "Content-Type": "application/json"})
        try:
            with self.opener(req, timeout=timeout) as r:
                return r.status, json.loads(r.read() or b"{}")
        except urllib.error.HTTPError as exc:
            if exc.code in (401, 403):  # the agent refused this host, not the browser user
                return 502, {"error": f"vOCS WebTool admin agent refused this host (HTTP {exc.code}): check token/allowlist"}
            try:
                payload = json.loads(exc.read() or b"{}")
            except ValueError:
                payload = {}
            return exc.code, {"error": payload.get("error") or f"agent HTTP {exc.code}"}
        except (urllib.error.URLError, OSError, ValueError) as exc:
            reason = getattr(exc, "reason", exc)
            return 502, {"error": f"vOCS WebTool admin agent unreachable: {reason}"}
