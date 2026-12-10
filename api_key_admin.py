"""api-key-admin: shared API key store on CT104 (encrypted in PostgreSQL CT103, DB aissh, table api_keys).

Two kinds of callers, each with its own IP allowlist and token:
  * admin  (Internet Monitor tab KEY, 172.31.250.1, header X-Admin-Token): list / save / delete / reveal;
  * read   (systems that need a key, e.g. CT106/CT107, header X-Read-Token): GET /v1/keys/get?name=NAME only.

Values are AES-256-GCM encrypted here with the master key shared with ai-ssh-admin and oracle-mcp-admin,
so the DB only holds ciphertext. AAD = "api-key\\0<name>": a row copied to another name, or into
ssh_credentials / oracle_credentials, does not decrypt. Values are never logged; the audit log records
who did what to which name.
"""

import argparse
import hmac
import json
import os
import re
import sys
import time
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Callable, Dict, List, Optional, Tuple
from urllib.parse import parse_qs

NAME_RE = re.compile(r"^[A-Z][A-Z0-9_]{0,63}$")
MAX_BODY = 64 * 1024
MAX_VALUE = 4096
MAX_DESCRIPTION = 200


class AdminError(Exception):
    """A request the agent refuses; carries the HTTP status to return."""

    def __init__(self, message: str, status: int = 400):
        super().__init__(message)
        self.status = status


@dataclass
class Config:
    pg_dsn_file: Path = Path("/etc/ai-ssh-admin/pg.dsn")           # shared: DB aissh on CT103
    master_key_file: Path = Path("/etc/ai-ssh-admin/master.key")   # shared AES-256-GCM key (32 bytes, root 600)
    token_file: Path = Path("/etc/api-key-admin/token")            # admin token (Internet Monitor)
    read_token_file: Path = Path("/etc/api-key-admin/read.token")  # read token (consumer hosts)
    audit_log: Path = Path("/var/log/api-key-admin/audit.log")
    admin_ips: Tuple[str, ...] = ("172.31.250.1",)
    read_ips: Tuple[str, ...] = ()
    public_url: str = "http://172.31.250.34:18672"


def validate_name(name) -> str:
    if not isinstance(name, str) or not NAME_RE.match(name):
        raise AdminError("'name' must be A-Z, 0-9, _ ; start with a letter; at most 64 characters (e.g. DEEPINFRA_API_KEY)")
    return name


def validate_value(v) -> str:
    if not isinstance(v, str) or not v:
        raise AdminError("'value' must be a non-empty string")
    if len(v) > MAX_VALUE:
        raise AdminError(f"value longer than {MAX_VALUE} characters")
    if any(ord(c) < 32 or ord(c) == 127 for c in v):
        raise AdminError("value must not contain control characters or newlines")
    return v


def validate_description(d) -> str:
    if d is None:
        return ""
    if not isinstance(d, str) or len(d) > MAX_DESCRIPTION or any(ord(c) < 32 for c in d):
        raise AdminError(f"'description' must be text up to {MAX_DESCRIPTION} characters, one line")
    return d.strip()


def _now() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


# ── encrypted store (PostgreSQL, shared with ai-ssh-admin / oracle-mcp-admin) ──

SCHEMA = """
CREATE TABLE IF NOT EXISTS api_keys (
    name        text        PRIMARY KEY,
    nonce       bytea       NOT NULL,
    ciphertext  bytea       NOT NULL,
    description text        NOT NULL DEFAULT '',
    updated_at  text        NOT NULL
)
"""


def pg_connect(dsn: str):
    import psycopg2  # system package (python3-psycopg2), reached through a .pth in the venv
    return psycopg2.connect(dsn, connect_timeout=5)


class KeyStore:
    def __init__(self, cfg: Config, connect: Optional[Callable] = None):
        self.cfg = cfg
        self._connect = connect

    def _aes(self):
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM
        try:
            key = self.cfg.master_key_file.read_bytes()
        except OSError as exc:
            raise AdminError(f"master key unreadable ({self.cfg.master_key_file}): {exc.strerror}", 500)
        if len(key) != 32:
            raise AdminError(f"master key {self.cfg.master_key_file} must be 32 bytes", 500)
        return AESGCM(key)

    @staticmethod
    def _aad(name: str) -> bytes:
        return f"api-key\0{name}".encode()

    def _encrypt(self, name: str, value: str) -> Tuple[bytes, bytes]:
        nonce = os.urandom(12)
        return nonce, self._aes().encrypt(nonce, value.encode(), self._aad(name))

    def _decrypt(self, name: str, nonce: bytes, ct: bytes) -> str:
        from cryptography.exceptions import InvalidTag
        try:
            return self._aes().decrypt(bytes(nonce), bytes(ct), self._aad(name)).decode()
        except InvalidTag:
            raise AdminError(f"key '{name}' does not decrypt (wrong master key or tampered row)", 500)

    def _conn(self):
        if self._connect:
            return self._connect()
        try:
            dsn = self.cfg.pg_dsn_file.read_text().strip()
        except OSError as exc:
            raise AdminError(f"DB DSN unreadable ({self.cfg.pg_dsn_file}): {exc.strerror}", 500)
        try:
            return pg_connect(dsn)
        except Exception as exc:  # psycopg2.OperationalError; never echo the DSN
            raise AdminError(f"key DB unreachable: {type(exc).__name__}: {str(exc).strip()[:160]}", 502)

    def _run(self, fn):
        conn = self._conn()
        try:
            with conn:  # one transaction, committed on success
                return fn(conn.cursor())
        finally:
            conn.close()

    def init_schema(self) -> None:
        self._run(lambda cur: cur.execute(SCHEMA))

    def count(self) -> int:
        def q(cur):
            cur.execute("SELECT count(*) FROM api_keys")
            return cur.fetchone()[0]
        return self._run(q)

    def list(self) -> List[dict]:
        """Name, description, updated_at and the last 4 characters of the value (for telling keys apart)."""
        def q(cur):
            cur.execute("SELECT name, nonce, ciphertext, description, updated_at FROM api_keys ORDER BY name")
            return cur.fetchall()
        out = []
        for n, nc, ct, d, t in self._run(q):
            v = self._decrypt(n, nc, ct)
            out.append({"name": n, "description": d, "updated_at": t, "last4": v[-4:] if len(v) >= 12 else ""})
        return out

    def get(self, name: str) -> Optional[str]:
        def q(cur):
            cur.execute("SELECT nonce, ciphertext FROM api_keys WHERE name = %s", (name,))
            return cur.fetchone()
        row = self._run(q)
        return self._decrypt(name, row[0], row[1]) if row else None

    def save(self, b: dict) -> dict:
        """Add, edit or rename one key. Edit without 'value' keeps the stored value (re-encrypted on rename)."""
        name = validate_name(b.get("name"))
        original = b.get("original_name")
        if original is not None:
            validate_name(original)
        desc = validate_description(b.get("description"))
        value = validate_value(b["value"]) if b.get("value") not in (None, "") else None

        def q(cur):
            src = original or name
            cur.execute("SELECT nonce, ciphertext FROM api_keys WHERE name = %s", (src,))
            row = cur.fetchone()
            if original is not None and not row:
                raise AdminError(f"key '{original}' not found", 404)
            if original is None and row:
                raise AdminError(f"key '{name}' already exists: edit it instead", 409)
            if original is not None and original != name:
                cur.execute("SELECT 1 FROM api_keys WHERE name = %s", (name,))
                if cur.fetchone():
                    raise AdminError(f"key '{name}' already exists", 409)
            if value is None and not row:
                raise AdminError("'value' is required for a new key")
            v = value if value is not None else self._decrypt(src, row[0], row[1])
            nonce, ct = self._encrypt(name, v)
            cur.execute("DELETE FROM api_keys WHERE name = %s", (src,))
            cur.execute("INSERT INTO api_keys (name, nonce, ciphertext, description, updated_at) "
                        "VALUES (%s, %s, %s, %s, %s)", (name, nonce, ct, desc, _now()))
        self._run(q)
        return {"name": name, "saved": True}

    def delete(self, name: str) -> dict:
        validate_name(name)

        def q(cur):
            cur.execute("DELETE FROM api_keys WHERE name = %s", (name,))
            return cur.rowcount
        if not self._run(q):
            raise AdminError(f"key '{name}' not found", 404)
        return {"name": name, "deleted": True}


# ── HTTP ─────────────────────────────────────────────────────────────

class Agent:
    def __init__(self, cfg: Config, token: str, read_token: str, store: Optional[KeyStore] = None):
        self.cfg, self.token, self.read_token = cfg, token, read_token
        self.store = store or KeyStore(cfg)

    def audit(self, ip: str, action: str, target: str, ok: bool, note: str = "") -> None:
        rec = {"ts": _now(), "ip": ip, "action": action, "target": target[:64], "ok": ok, "note": note[:200]}
        try:
            self.cfg.audit_log.parent.mkdir(parents=True, exist_ok=True)
            with open(self.cfg.audit_log, "a") as fh:
                fh.write(json.dumps(rec) + "\n")
        except OSError:
            pass

    def status(self) -> dict:
        try:
            n, ok = self.store.count(), True
        except AdminError:
            n, ok = 0, False
        return {"keys": n, "db_ok": ok, "read_clients": list(self.cfg.read_ips),
                "read_url": self.cfg.public_url + "/v1/keys/get"}

    def admin_get(self, path: str):
        if path == "/v1/status":
            return 200, self.status()
        if path == "/v1/keys":
            return 200, {"keys": self.store.list()}
        return 404, {"error": "not found"}

    def admin_post(self, path: str, b: dict, ip: str):
        target = str(b.get("name") or "")
        try:
            if path == "/v1/keys/save":
                res = 200, self.store.save(b)
            elif path == "/v1/keys/delete":
                res = 200, self.store.delete(str(b.get("name") or ""))
            elif path == "/v1/keys/reveal":
                v = self.store.get(validate_name(b.get("name")))
                if v is None:
                    raise AdminError(f"key '{target}' not found", 404)
                res = 200, {"name": target, "value": v}
            else:
                return 404, {"error": "not found"}
            self.audit(ip, path, target, True)
            return res
        except AdminError as exc:
            self.audit(ip, path, target, False, str(exc))
            raise

    def read_get(self, name: str, ip: str):
        try:
            v = self.store.get(validate_name(name))
            if v is None:
                raise AdminError(f"key '{name}' not found", 404)
            self.audit(ip, "/v1/keys/get", name, True)
            return 200, {"name": name, "value": v}
        except AdminError as exc:
            self.audit(ip, "/v1/keys/get", str(name), False, str(exc))
            raise


def make_handler(agent: Agent):
    class Handler(BaseHTTPRequestHandler):
        server_version = "api-key-admin"
        sys_version = ""

        def log_message(self, fmt, *args):  # the audit log is enough; never log bodies
            pass

        def _reply(self, status: int, obj) -> None:
            body = json.dumps(obj).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def _check(self, ips, header: str, token: str) -> bool:
            if self.client_address[0] not in ips:
                self._reply(403, {"error": "client not allowed"})
                return False
            if not token or not hmac.compare_digest(self.headers.get(header, ""), token):
                self._reply(401, {"error": "bad token"})
                return False
            return True

        def _run(self, fn):
            try:
                self._reply(*fn())
            except AdminError as exc:
                self._reply(exc.status, {"error": str(exc)})
            except Exception as exc:  # unexpected: report the type only, a message may hold data
                self._reply(500, {"error": f"internal error: {type(exc).__name__}"})

        def do_GET(self):  # noqa: N802
            path, _, qs = self.path.partition("?")
            if path == "/v1/keys/get":  # the only path a read client can use
                if self._check(agent.cfg.read_ips, "X-Read-Token", agent.read_token):
                    name = (parse_qs(qs).get("name") or [""])[0]
                    self._run(lambda: agent.read_get(name, self.client_address[0]))
                return
            if self._check(agent.cfg.admin_ips, "X-Admin-Token", agent.token):
                self._run(lambda: agent.admin_get(path))

        def do_POST(self):  # noqa: N802
            if not self._check(agent.cfg.admin_ips, "X-Admin-Token", agent.token):
                return
            n = int(self.headers.get("Content-Length") or 0)
            if n > MAX_BODY:
                return self._reply(413, {"error": "body too large"})
            try:
                b = json.loads(self.rfile.read(n) or b"{}")
            except ValueError:
                return self._reply(400, {"error": "invalid JSON"})
            if not isinstance(b, dict):
                return self._reply(400, {"error": "JSON body must be an object"})
            self._run(lambda: agent.admin_post(self.path.split("?", 1)[0], b, self.client_address[0]))

    return Handler


def _read_token(path: Path, required: bool) -> str:
    try:
        tok = path.read_text().strip()
    except OSError:
        tok = ""
    if required and len(tok) < 32:
        raise SystemExit(f"{path}: token missing or shorter than 32 characters")
    if tok and len(tok) < 32:
        raise SystemExit(f"{path}: token shorter than 32 characters")
    return tok


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--host", default="172.31.250.34")
    ap.add_argument("--port", type=int, default=18672)
    ap.add_argument("--allow", action="append", help="admin client IP (repeatable; default 172.31.250.1)")
    ap.add_argument("--allow-read", action="append", default=[], help="read client IP (repeatable)")
    ap.add_argument("--init-db", action="store_true", help="create the api_keys table if missing")
    ap.add_argument("--get", metavar="NAME", help="print the value of one key (root, on CT104)")
    args = ap.parse_args()
    cfg = Config()
    try:
        if args.init_db:
            KeyStore(cfg).init_schema()
            print("schema ok")
            return 0
        if args.get:
            v = KeyStore(cfg).get(validate_name(args.get))
            if v is None:
                print(f"api-key-admin: key '{args.get}' not found", file=sys.stderr)
                return 2
            print(v)
            return 0
    except AdminError as exc:
        print(f"api-key-admin: {exc}", file=sys.stderr)
        return 3
    if args.allow:
        cfg.admin_ips = tuple(args.allow)
    cfg.read_ips = tuple(args.allow_read)
    cfg.public_url = f"http://{args.host}:{args.port}"
    token = _read_token(cfg.token_file, True)
    read_token = _read_token(cfg.read_token_file, bool(cfg.read_ips))
    httpd = ThreadingHTTPServer((args.host, args.port), make_handler(Agent(cfg, token, read_token)))
    httpd.daemon_threads = True
    print(f"api-key-admin on {cfg.public_url} admin={','.join(cfg.admin_ips)} read={','.join(cfg.read_ips) or 'none'}",
          flush=True)
    httpd.serve_forever()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
