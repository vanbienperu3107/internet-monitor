"""Duyệt ghi chú tab: forwards the review of model-written notes to the Context Gateway.

The Gateway holds the notes and decides everything; its principal for this page has the
role "memory_reviewer". This side adds the bearer token (read from a root-only file, never
sent to the browser) and rebuilds every request from checked fields, so the page cannot be
used to reach any other path of the Gateway.

Only the people named in INTERNET_MONITOR_MEMORY_REVIEW_USERS (comma separated e-mail addresses)
get through. Pangolin logs them in and names them in the header Remote-Email. That header is
worth as much as the way to this server: nginx must let in the Pangolin hosts alone, and a
process on this machine could forge it.

Enabled when INTERNET_MONITOR_MEMORY_REVIEW_URL and ..._USERS are set. A remote Gateway needs https, with
its CA in INTERNET_MONITOR_MEMORY_REVIEW_CA_FILE. The token file defaults to
/etc/internet-monitor/memory-review.token (INTERNET_MONITOR_MEMORY_REVIEW_TOKEN_FILE).
"""

import ipaddress
import json
import re
import ssl
from pathlib import Path
from typing import Callable, Optional, Tuple
from urllib import request
from urllib.error import HTTPError
from urllib.parse import urlencode, urlsplit

from . import config
from .model_catalog import _NoRedirect

PREFIX = "/api/v1/memory-review/"
DEFAULT_TOKEN_FILE = "/etc/internet-monitor/memory-review.token"
STATES = ("needed", "passed", "approved", "rejected")
MAX_ANSWER = 4 * 1024 * 1024
_TASK = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}")
_MEMORY = re.compile(r"mem-[0-9a-f]{24}")
_DECISION = ("action", "text", "category", "pin", "replaces", "masked_ok")
MESSAGES = {
    "memory_not_active": "Ghi chú này vừa được xử lý ở chỗ khác. Hãy tải lại.",
    "masked_not_confirmed": "Ghi chú còn chỗ bị che. Hãy xác nhận đó là bí mật, hoặc sửa lại nội dung.",
    "review_text_required": "Mục này chưa có nội dung. Hãy viết điều cần nhớ, hoặc bỏ nó.",
    "canary_secret": "Nội dung có một khóa hoặc token. Gateway không lưu thứ này.",
    "canary_pii": "Nội dung có một token đăng nhập. Gateway không lưu thứ này.",
    "memory_history_full": "Tác vụ này đã đầy lịch sử ghi chú.",
    "task_memory_unavailable": "Gateway chưa bật kho ghi chú.",
}


class MemoryReview:
    def __init__(self, url: str, token_file: Path, opener: Optional[Callable] = None, users=()):
        origin = urlsplit(url)
        if (origin.scheme not in ("http", "https") or not origin.hostname or origin.username is not None
                or origin.query or origin.fragment or origin.path not in ("", "/")):
            raise ValueError("invalid gateway origin")
        if origin.scheme == "http" and not ipaddress.ip_address(origin.hostname).is_loopback:
            raise ValueError("use HTTPS for a remote gateway")
        self.url = url.rstrip("/")
        self.token_file = token_file
        self.users = frozenset(u.strip().lower() for u in users if u.strip())
        self.opener = opener or request.build_opener(request.ProxyHandler({}), _NoRedirect()).open

    @classmethod
    def from_env(cls) -> Optional["MemoryReview"]:
        url, users = config.env("MEMORY_REVIEW_URL"), [u for u in config.env("MEMORY_REVIEW_USERS", "").split(",") if u.strip()]
        if not url or not users:
            return None
        opener, ca = None, config.env("MEMORY_REVIEW_CA_FILE")
        try:
            if ca:
                opener = request.build_opener(request.ProxyHandler({}), _NoRedirect(),
                                              request.HTTPSHandler(context=ssl.create_default_context(cafile=ca))).open
            return cls(url, Path(config.env("MEMORY_REVIEW_TOKEN_FILE", DEFAULT_TOKEN_FILE)), opener, users)
        except (OSError, ValueError):
            return None

    def allows(self, emails) -> bool:
        """emails: every value of the header Remote-Email of one request. Two of them mean that somebody added one."""
        return emails is not None and len(emails) == 1 and emails[0].strip().lower() in self.users

    def forward(self, method: str, path: str, query: Optional[dict] = None, body: Optional[dict] = None) -> Tuple[int, dict]:
        sub = path[len(PREFIX):] if path.startswith(PREFIX) else ""
        if method == "GET" and sub == "notes":
            q = {k: v[0] for k, v in (query or {}).items() if v}
            state, before = q.get("state", "needed"), q.get("before", "")
            if state not in STATES or (before and not re.fullmatch(r"[1-9][0-9]{0,17}", before)):
                return 400, {"error": "bad query"}
            return self._call("GET", "/v1/memory/review?" + urlencode({"state": state, "limit": 50, **({"before": before} if before else {})}), None)
        if method == "POST" and sub == "decide":
            b = body or {}
            tid, mid = b.get("task_id"), b.get("memory_id")
            if not (isinstance(tid, str) and _TASK.fullmatch(tid) and isinstance(mid, str) and _MEMORY.fullmatch(mid)):
                return 400, {"error": "bad note"}
            return self._call("POST", f"/v1/tasks/{tid}/memory/{mid}/review", {k: b[k] for k in _DECISION if k in b})
        return 404, {"error": "not found"}

    def _call(self, method: str, path: str, body: Optional[dict]) -> Tuple[int, dict]:
        try:  # read per call so a rotated token works without a restart
            token = self.token_file.read_text().strip()
        except OSError:
            token = ""
        if not token:
            return 503, {"error": f"Thiếu token của trang duyệt ({self.token_file})"}
        req = request.Request(self.url + path, data=None if body is None else json.dumps(body).encode(), method=method,
                              headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"})
        try:
            with self.opener(req, timeout=15) as r:
                raw = r.read(MAX_ANSWER + 1)
                if len(raw) > MAX_ANSWER:
                    raise ValueError("answer too large")
                return r.status, json.loads(raw)
        except HTTPError as exc:
            if exc.code in (401, 403):  # the Gateway refused this host, not the browser user
                return 502, {"error": f"Gateway từ chối trang này (HTTP {exc.code}): kiểm tra token và quyền memory_reviewer"}
            try:
                code = json.loads(exc.read(65536) or b"{}").get("code")
            except (ValueError, AttributeError):
                code = None
            return exc.code if 400 <= exc.code < 600 else 502, {"error": MESSAGES.get(code, f"Gateway trả lỗi {code or exc.code}"), "code": code}
        except (OSError, ValueError) as exc:
            return 502, {"error": f"Không gọi được Gateway: {type(exc).__name__}"}
