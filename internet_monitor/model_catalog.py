"""Read-only view of the gateway catalog. Never proxy key endpoints or caller URLs."""
import ipaddress
import json
from urllib import request
from urllib.parse import urlsplit

from . import config


class _NoRedirect(request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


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
        self.opener = opener or request.build_opener(_NoRedirect()).open

    @classmethod
    def from_env(cls):
        url = config.env("MODEL_CATALOG_URL")
        token = config.env("MODEL_CATALOG_TOKEN")
        if not url or not token:
            return None
        try:
            return cls(url, token)
        except ValueError:
            return None

    def read(self):
        try:
            req = request.Request(self.url, headers={"Authorization": "Bearer " + self.token})
            with self.opener(req, timeout=10) as response:
                raw = response.read(1048577)
            if len(raw) > 1048576:
                raise ValueError("catalog too large")
            models = json.loads(raw)["models"]
            if not isinstance(models, list):
                raise ValueError("invalid catalog")
            fields = ("name", "model", "context_tokens", "max_output_tokens", "enabled", "tokenizer_ready")
            rows = [{name: row[name] for name in fields} for row in models]
            return 200, {"models": rows}
        except (OSError, TypeError, ValueError, KeyError):
            return 502, {"error": "Không đọc được danh mục model từ gateway"}
