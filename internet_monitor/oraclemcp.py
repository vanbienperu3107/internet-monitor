"""Oracle MCP tab: forwards a fixed set of calls to the oracle-mcp-admin agent on CT104.

The agent owns the MCP's config files and its reload. This side only adds the
shared token (read from a root-only file, never sent to the browser) and
refuses any path that is not on the allowlist below.

Enabled when INTERNET_MONITOR_ORACLE_MCP_URL is set; the token file defaults to
/etc/internet-monitor/oracle-mcp-admin.token (INTERNET_MONITOR_ORACLE_MCP_TOKEN_FILE).
"""

import json
import urllib.error
import urllib.request
from pathlib import Path
from typing import Callable, Optional, Tuple

from . import config

PREFIX = "/api/v1/oraclemcp/"
GET_PATHS = {"status", "connections", "tns"}
POST_PATHS = {
    "connections/save": 15, "connections/delete": 15, "connections/reveal": 15, "connections/test": 70,
    "tns/save": 15, "tns/delete": 15, "reload": 45, "query": 130,
}
DEFAULT_TOKEN_FILE = "/etc/internet-monitor/oracle-mcp-admin.token"


class OracleMcpAdmin:
    def __init__(self, url: str, token_file: Path, opener: Callable = urllib.request.urlopen):
        self.url = url.rstrip("/")
        self.token_file = token_file
        self.opener = opener

    @classmethod
    def from_env(cls) -> Optional["OracleMcpAdmin"]:
        url = config.env("ORACLE_MCP_URL")
        if not url:
            return None
        return cls(url, Path(config.env("ORACLE_MCP_TOKEN_FILE", DEFAULT_TOKEN_FILE)))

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
            return 503, {"error": f"Oracle MCP admin token missing ({self.token_file})"}
        data = None if body is None else json.dumps(body).encode()
        req = urllib.request.Request(self.url + path, data=data, method=method,
                                     headers={"X-Admin-Token": token, "Content-Type": "application/json"})
        try:
            with self.opener(req, timeout=timeout) as r:
                return r.status, json.loads(r.read() or b"{}")
        except urllib.error.HTTPError as exc:
            if exc.code in (401, 403):  # the agent refused this host, not the browser user
                return 502, {"error": f"Oracle MCP admin agent refused this host (HTTP {exc.code}): check token/allowlist"}
            try:
                payload = json.loads(exc.read() or b"{}")
            except ValueError:
                payload = {}
            return exc.code, {"error": payload.get("error") or f"agent HTTP {exc.code}"}
        except (urllib.error.URLError, OSError, ValueError) as exc:
            reason = getattr(exc, "reason", exc)
            return 502, {"error": f"Oracle MCP admin agent unreachable: {reason}"}
