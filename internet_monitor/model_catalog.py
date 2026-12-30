"""Gateway model settings. Never proxy key endpoints or caller URLs."""
import ipaddress
import json
import os
import ssl
from pathlib import Path
from urllib import request
from urllib.error import HTTPError
from urllib.parse import urlsplit

from . import config


class _NoRedirect(request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _public_rows(models):
    fields = ("name", "model", "context_tokens", "max_output_tokens", "enabled", "tokenizer_ready",
              "window_limit", "configured")
    rows = [{name: row[name] for name in fields} for row in models]
    for row, source in zip(rows, models):
        for field in ("provider_max_output_tokens", "output_override"):
            if field in source:
                row[field] = source[field]
        if source.get("count_method") in ("auto", "utf8", "openai", "qwen", "anthropic"):
            row["count_method"] = source["count_method"]
        if isinstance(source.get("count_options"), list):
            row["count_options"] = [method for method in source["count_options"]
                                    if method in ("openai", "qwen", "anthropic", "utf8", "off")]
    return rows


class CatalogSnapshot:
    """Read-only, timestamped export from the authenticated catalog service."""

    def __init__(self, path):
        self.path = path

    def read(self):
        try:
            with self.path.open("rb") as handle:
                raw = handle.read(1048577)
            if len(raw) > 1048576:
                raise ValueError("oversized snapshot")
            data = json.loads(raw)
            rows = data["models"]
            if not isinstance(rows, list) or len(rows) > 512 or not isinstance(data["snapshot_at"], str):
                raise ValueError("invalid snapshot")
            fields = ("name", "model", "context_tokens", "max_output_tokens", "enabled",
                      "tokenizer_ready", "window_limit", "configured")
            return 200, {"snapshot_at": data["snapshot_at"], "editable": False,
                         "models": [{k: row[k] for k in fields} for row in rows]}
        except (OSError, ValueError, KeyError, TypeError):
            return 503, {"error": "Không đọc được bản chụp danh mục model"}

    def save(self, settings):
        return 403, {"error": "Bản chụp chỉ cho phép xem"}


class ModelCatalogClient:
    def __init__(self, url, token, opener=None):
        origin = urlsplit(url)
        if (origin.scheme not in ("http", "https") or not origin.hostname
                or origin.username is not None or origin.password is not None
                or origin.query or origin.fragment or origin.path not in ("", "/")):
            raise ValueError("invalid gateway origin")
        if origin.scheme == "http" and not ipaddress.ip_address(origin.hostname).is_loopback:
            raise ValueError("use HTTPS for remote gateway")
        self.url = url.rstrip("/") + "/v1/model-catalog"
        self.token = token
        self.write_enabled = bool(config.env("MODEL_CATALOG_EDITOR_ORIGIN"))
        self.opener = opener or request.build_opener(_NoRedirect()).open

    @classmethod
    def from_env(cls):
        url = config.env("MODEL_CATALOG_URL")
        token = config.env("MODEL_CATALOG_TOKEN")
        if config.env("MODEL_CATALOG_USE_CREDENTIAL") == "1":
            try:
                token = (Path(os.environ["CREDENTIALS_DIRECTORY"]) / "model-catalog-token").read_text().strip()
            except (KeyError, OSError):
                return None
        if not url and not token:
            path = Path("/etc/internet-monitor/model-catalog-snapshot.json")
            return CatalogSnapshot(path) if path.is_file() else None
        if not url or not token:
            return None
        try:
            ca = config.env("MODEL_CATALOG_CA_FILE")
            if ca:
                if urlsplit(url).scheme != "https":
                    return None
                context = ssl.create_default_context(cafile=ca)
                opener = request.build_opener(request.ProxyHandler({}), _NoRedirect(),
                                              request.HTTPSHandler(context=context))
                return cls(url, token, opener.open)
            return cls(url, token)
        except (OSError, ValueError):
            return None

    def read(self):
        try:
            req = request.Request(self.url, headers={"Authorization": "Bearer " + self.token})
            with self.opener(req, timeout=10) as response:
                raw = response.read(1048577)
            if len(raw) > 1048576:
                raise ValueError("catalog too large")
            data = json.loads(raw)
            models = data["models"]
            if not isinstance(models, list):
                raise ValueError("invalid catalog")
            rows = _public_rows(models)
            return 200, {"models": rows, "revision": data["revision"], "editable": self.write_enabled and data.get("editable") is True}
        except (OSError, TypeError, ValueError, KeyError):
            return 502, {"error": "Không đọc được danh mục model từ gateway"}

    def save(self, settings):
        if not self.write_enabled:
            return 403, {"error": "Chưa bật quyền sửa cấu hình"}
        if settings.keys() == {"ask_model"}:
            req = request.Request(self.url, data=json.dumps(settings).encode(),
                                  headers={"Authorization": "Bearer " + self.token, "Content-Type": "application/json"})
            try:
                with self.opener(req, timeout=52) as response:
                    data = json.loads(response.read(16385))
                return 200, {k: data[k] for k in ("answer", "context_tokens", "max_output_tokens")}
            except (OSError, ValueError, TypeError, KeyError):
                return 502, {"error": "AI chưa trả lời được. Hãy thử lại."}
        if settings.keys() - {"count_method", "max_output_tokens"} != {"name", "model", "context_tokens", "enabled", "revision"}:
            return 400, {"error": "Cấu hình không hợp lệ"}
        if settings.get("count_method", "auto") not in ("auto", "utf8", "openai", "qwen", "anthropic"):
            return 400, {"error": "Cấu hình không hợp lệ"}
        req = request.Request(self.url, data=json.dumps(settings).encode(),
                              headers={"Authorization": "Bearer " + self.token,
                                       "Content-Type": "application/json", "Prefer": "return=changes"}, method="POST")
        try:
            with self.opener(req, timeout=10) as response:
                raw = response.read(1048577)
                if len(raw) > 1048576:
                    raise ValueError("oversized save receipt")
                receipt = json.loads(raw)
                if receipt.get("saved") is True:
                    result = {"saved": True}
                    if isinstance(receipt.get("changed"), list) and isinstance(receipt.get("removed"), list):
                        result.update(changed=_public_rows(receipt["changed"]), removed=receipt["removed"],
                                      revision=receipt["revision"])
                    return 200, result
        except HTTPError as exc:
            if exc.code in (401, 403):
                return 403, {"error": "Không có quyền sửa cấu hình"}
            if exc.code == 409:
                return 409, {"error": "Cấu hình đã thay đổi. Hãy tải lại trước khi lưu."}
            if exc.code == 422:
                return 422, {"error": "Kiểm tra tên model, alias và giới hạn context"}
        except (OSError, ValueError, TypeError, AttributeError, KeyError):
            pass
        return 502, {"error": "Chưa xác nhận được kết quả lưu. Hãy làm mới danh sách."}
