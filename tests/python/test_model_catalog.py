"""The dashboard may only read a fixed, sanitized model list."""
import io
import json
import unittest
from unittest.mock import Mock

from internet_monitor.model_catalog import ModelCatalogClient


class ModelCatalogTests(unittest.TestCase):
    def test_only_catalog_metadata_reaches_dashboard(self):
        row = {"name": "chat", "model": "gpt-5.6-terra", "context_tokens": 64000,
               "max_output_tokens": 128000, "enabled": True, "tokenizer_ready": True}
        body = json.dumps({"models": [dict(row, value="private")]}).encode()
        opener = Mock(return_value=io.BytesIO(body))
        client = ModelCatalogClient("https://gateway.invalid/", "fixture", opener)
        self.assertEqual(client.read(), (200, {"models": [row]}))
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
