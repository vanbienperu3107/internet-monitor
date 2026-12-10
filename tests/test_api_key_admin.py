"""Tests for api-key-admin.

What must never happen, and is pinned down here:
  * a key value reaches the DB in clear text, or decrypts under another name / another tool's AAD;
  * a value shows up anywhere except reveal (admin) and get (read client): not in the list, audit log or errors;
  * renaming or editing a key without a new value silently loses the value;
  * a save overwrites an existing key by accident (add with a taken name);
  * a read client can list, change or reveal keys, or an admin-less / token-less caller gets in;
  * the DB being down is reported as success.
"""

import json
import os
import sqlite3
import sys
import threading
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import api_key_admin as aka  # noqa: E402

SECRET = "sk-deepinfra-0123456789abcdef"
ADMIN_TOKEN = "a" * 40
READ_TOKEN = "r" * 40


class SqliteConn:
    """psycopg2-shaped wrapper over sqlite3 (same as ai-ssh-admin's tests)."""

    def __init__(self, path):
        self.c = sqlite3.connect(path)

    def cursor(self):
        conn = self.c

        class Cur:
            rowcount = 0

            def execute(self, sql, params=()):
                if any(isinstance(p, str) and "\0" in p for p in params):
                    raise ValueError("A string literal cannot contain NUL (0x00) characters.")
                self._cur = conn.execute(sql.replace("%s", "?"), params)
                self.rowcount = self._cur.rowcount

            def fetchone(self):
                return self._cur.fetchone()

            def fetchall(self):
                return self._cur.fetchall()
        return Cur()

    def __enter__(self):
        return self

    def __exit__(self, exc_type, *a):
        (self.c.rollback if exc_type else self.c.commit)()

    def close(self):
        self.c.close()


@pytest.fixture
def cfg(tmp_path):
    c = aka.Config(master_key_file=tmp_path / "master.key", audit_log=tmp_path / "audit.log",
                   admin_ips=("127.0.0.1",), read_ips=())
    c.master_key_file.write_bytes(os.urandom(32))
    c.db_path = str(tmp_path / "keys.sqlite")
    return c


@pytest.fixture
def store(cfg):
    s = aka.KeyStore(cfg, connect=lambda: SqliteConn(cfg.db_path))
    s.init_schema()
    return s


def raw_rows(cfg):
    return sqlite3.connect(cfg.db_path).execute("SELECT name, nonce, ciphertext, description FROM api_keys").fetchall()


def test_value_is_encrypted_and_bound_to_its_name(cfg, store):
    store.save({"name": "DEEPINFRA_API_KEY", "value": SECRET, "description": "rerank"})
    (name, nonce, ct, desc), = raw_rows(cfg)
    assert SECRET.encode() not in bytes(ct) and SECRET not in desc
    assert store.get("DEEPINFRA_API_KEY") == SECRET
    # the same ciphertext under another name (or another tool's AAD) must not decrypt
    with pytest.raises(aka.AdminError, match="does not decrypt"):
        store._decrypt("OTHER_KEY", nonce, ct)
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    from cryptography.exceptions import InvalidTag
    with pytest.raises(InvalidTag):
        AESGCM(cfg.master_key_file.read_bytes()).decrypt(bytes(nonce), bytes(ct), b"oracle-mcp\0DEEPINFRA_API_KEY")


def test_list_never_holds_the_value(store):
    store.save({"name": "DEEPINFRA_API_KEY", "value": SECRET})
    store.save({"name": "SHORT", "value": "abc12345"})
    listed = store.list()
    assert SECRET not in json.dumps(listed)
    assert [k["last4"] for k in listed] == [SECRET[-4:], ""]  # short values show nothing at all


def test_edit_and_rename_keep_the_value(store):
    store.save({"name": "DEEPINFRA_API_KEY", "value": SECRET})
    store.save({"name": "DEEPINFRA_API_KEY", "original_name": "DEEPINFRA_API_KEY", "description": "new"})
    assert store.get("DEEPINFRA_API_KEY") == SECRET
    store.save({"name": "DEEPINFRA_KEY", "original_name": "DEEPINFRA_API_KEY"})
    assert store.get("DEEPINFRA_API_KEY") is None and store.get("DEEPINFRA_KEY") == SECRET


def test_add_never_overwrites_and_validates(store):
    store.save({"name": "A_KEY", "value": "one"})
    with pytest.raises(aka.AdminError) as e:
        store.save({"name": "A_KEY", "value": "two"})
    assert e.value.status == 409 and store.get("A_KEY") == "one"
    store.save({"name": "B_KEY", "value": "b"})
    with pytest.raises(aka.AdminError):  # rename onto a taken name
        store.save({"name": "B_KEY", "original_name": "A_KEY"})
    assert store.get("A_KEY") == "one" and store.get("B_KEY") == "b"
    for bad in ({"name": "lower", "value": "x"}, {"name": "A;DROP", "value": "x"}, {"name": "NEW_KEY"},
                {"name": "NEW_KEY", "value": "line\nbreak"}):
        with pytest.raises(aka.AdminError):
            store.save(bad)
    with pytest.raises(aka.AdminError) as e:
        store.delete("MISSING")
    assert e.value.status == 404


def test_db_down_is_an_error_not_success(cfg):
    def boom():
        raise aka.AdminError("key DB unreachable: OperationalError", 502)
    s = aka.KeyStore(cfg, connect=boom)
    with pytest.raises(aka.AdminError):
        s.save({"name": "A_KEY", "value": "x"})
    assert aka.Agent(cfg, ADMIN_TOKEN, READ_TOKEN, s).status()["db_ok"] is False


# ── over HTTP ────────────────────────────────────────────────────────

@pytest.fixture
def http(cfg, store):
    def start(admin_ips=("127.0.0.1",), read_ips=("127.0.0.1",)):
        cfg.admin_ips, cfg.read_ips = admin_ips, read_ips
        httpd = ThreadingHTTPServer(("127.0.0.1", 0), aka.make_handler(aka.Agent(cfg, ADMIN_TOKEN, READ_TOKEN, store)))
        threading.Thread(target=httpd.serve_forever, daemon=True).start()
        started.append(httpd)
        return f"http://127.0.0.1:{httpd.server_address[1]}"
    started = []
    yield start
    for h in started:
        h.shutdown()
        h.server_close()


def call(url, method="GET", body=None, headers=None):
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(url, data=data, method=method, headers=dict(headers or {}, **{"Content-Type": "application/json"}))
    try:
        with urllib.request.urlopen(req, timeout=5) as r:
            return r.status, json.loads(r.read()), r.headers.get("Cache-Control")
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}"), e.headers.get("Cache-Control")


def test_admin_crud_and_reveal_over_http(cfg, http):
    url = http()
    A = {"X-Admin-Token": ADMIN_TOKEN}
    assert call(url + "/v1/keys/save", "POST", {"name": "DEEPINFRA_API_KEY", "value": SECRET}, A)[0] == 200
    code, body, _ = call(url + "/v1/keys", headers=A)
    assert code == 200 and [k["name"] for k in body["keys"]] == ["DEEPINFRA_API_KEY"] and SECRET not in json.dumps(body)
    code, body, cache = call(url + "/v1/keys/reveal", "POST", {"name": "DEEPINFRA_API_KEY"}, A)
    assert (code, body["value"], cache) == (200, SECRET, "no-store")
    assert call(url + "/v1/keys/delete", "POST", {"name": "DEEPINFRA_API_KEY"}, A)[0] == 200
    assert call(url + "/v1/keys/reveal", "POST", {"name": "DEEPINFRA_API_KEY"}, A)[0] == 404
    log = cfg.audit_log.read_text()
    assert SECRET not in log and "/v1/keys/reveal" in log


def test_read_client_gets_one_key_by_name_and_nothing_else(store, http):
    store.save({"name": "DEEPINFRA_API_KEY", "value": SECRET})
    url = http()
    R = {"X-Read-Token": READ_TOKEN}
    code, body, cache = call(url + "/v1/keys/get?name=DEEPINFRA_API_KEY", headers=R)
    assert (code, body, cache) == (200, {"name": "DEEPINFRA_API_KEY", "value": SECRET}, "no-store")
    assert call(url + "/v1/keys/get?name=NOPE", headers=R)[0] == 404
    # the read token opens nothing on the admin side
    assert call(url + "/v1/keys", headers={"X-Admin-Token": READ_TOKEN})[0] == 401
    assert call(url + "/v1/keys/reveal", "POST", {"name": "DEEPINFRA_API_KEY"}, {"X-Admin-Token": READ_TOKEN})[0] == 401
    # and the admin token is not a read token
    assert call(url + "/v1/keys/get?name=DEEPINFRA_API_KEY", headers={"X-Read-Token": ADMIN_TOKEN})[0] == 401
    assert call(url + "/v1/keys/get?name=DEEPINFRA_API_KEY")[0] == 401


def test_ip_allowlists_are_separate(store, http):
    store.save({"name": "DEEPINFRA_API_KEY", "value": SECRET})
    url = http(admin_ips=("127.0.0.1",), read_ips=())
    assert call(url + "/v1/keys/get?name=DEEPINFRA_API_KEY", headers={"X-Read-Token": READ_TOKEN})[0] == 403
    url = http(admin_ips=(), read_ips=("127.0.0.1",))
    assert call(url + "/v1/keys", headers={"X-Admin-Token": ADMIN_TOKEN})[0] == 403


def test_no_read_token_configured_means_reads_closed(cfg, store, http):
    store.save({"name": "DEEPINFRA_API_KEY", "value": SECRET})
    cfg.admin_ips, cfg.read_ips = ("127.0.0.1",), ("127.0.0.1",)
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), aka.make_handler(aka.Agent(cfg, ADMIN_TOKEN, "", store)))
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    try:
        url = f"http://127.0.0.1:{httpd.server_address[1]}"
        assert call(url + "/v1/keys/get?name=DEEPINFRA_API_KEY", headers={"X-Read-Token": ""})[0] == 401
    finally:
        httpd.shutdown()
        httpd.server_close()
