"""The dashboard may only read a fixed, sanitized model list."""
import io
import json
import unittest
from unittest.mock import Mock

from internet_monitor.model_catalog import CatalogSnapshot, ModelCatalogClient
from pathlib import Path
import tempfile


class ModelCatalogTests(unittest.TestCase):
    def test_only_catalog_metadata_reaches_dashboard(self):
        row = {"name": "chat", "model": "gpt-5.6-terra", "context_tokens": 64000,
               "max_output_tokens": 128000, "enabled": True, "tokenizer_ready": True,
               "window_limit": 1050000, "configured": True}
        body = json.dumps({"models": [dict(row, value="private")], "revision": "r"}).encode()
        opener = Mock(return_value=io.BytesIO(body))
        client = ModelCatalogClient("https://gateway.invalid/", "fixture", opener)
        self.assertEqual(client.read(), (200, {"models": [row], "revision": "r", "editable": False}))
        req = opener.call_args.args[0]
        self.assertEqual(req.full_url, "https://gateway.invalid/v1/model-catalog")
        self.assertEqual(req.get_method(), "GET")
        self.assertEqual(req.get_header("Authorization"), "Bearer fixture")

    def test_failed_read_never_returns_raw_error(self):
        client = ModelCatalogClient("https://gateway.invalid", "fixture",
                                    Mock(side_effect=OSError("private")))
        code, body = client.read()
        self.assertEqual(code, 502)
        self.assertNotIn("private", str(body))

    def test_reject_untrusted_origins(self):
        for url in ("http://gateway.invalid", "https://user@gateway.invalid",
                    "https://gateway.invalid/keys", "https://gateway.invalid/?key=x"):
            with self.assertRaises(ValueError):
                ModelCatalogClient(url, "fixture")

    def test_writes_require_explicit_opt_in_and_fixed_fields(self):
        opener = Mock(return_value=io.BytesIO(b'{"saved":true}'))
        client = ModelCatalogClient("https://gateway.invalid", "fixture", opener)
        client.write_enabled = False
        body = {"name": "chat", "model": "gpt-5.6-terra", "context_tokens": None, "enabled": True, "revision": "r"}
        self.assertEqual(client.save(body)[0], 403)
        client.write_enabled = True
        self.assertEqual(client.save({**body, "url": "other"})[0], 400)
        opener.assert_not_called()
        self.assertEqual(client.save(body), (200, {"saved": True}))
        req = opener.call_args.args[0]
        self.assertEqual(req.get_method(), "POST")
        self.assertEqual(req.full_url, "https://gateway.invalid/v1/model-catalog")
        self.assertEqual(json.loads(req.data), body)

    def test_snapshot_is_read_only_and_sanitized(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "snapshot.json"
            row = {"name": "example", "model": None, "context_tokens": 64000,
                   "max_output_tokens": None, "enabled": True, "tokenizer_ready": False,
                   "window_limit": 64000, "configured": False}
            path.write_text(json.dumps({"models": [dict(row, value="private")],
                                        "editable": True, "snapshot_at": "2026-12-29T21:55:40+00:00"}))
            snapshot = CatalogSnapshot(path)
            code, data = snapshot.read()
            self.assertEqual(code, 200)
            self.assertFalse(data["editable"])
            self.assertEqual(data["models"], [row])
            self.assertEqual(snapshot.save({})[0], 403)
            path.write_text("invalid")
            self.assertEqual(snapshot.read()[0], 503)
