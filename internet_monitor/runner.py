"""Safe execution of OS commands.

* Arguments are always passed as a list; ``shell=True`` is never used.
* Every call has a timeout and a bounded output size.
* Failures are returned as data, never raised, so callers can report them.
"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
from dataclasses import dataclass
from typing import Optional, Sequence

MAX_OUTPUT_CHARS = 512 * 1024


@dataclass
class CommandResult:
    args: Sequence[str]
    returncode: Optional[int]
    stdout: str = ""
    stderr: str = ""
    error: Optional[str] = None  # "not_found" | "timeout" | "os_error: ..."

    @property
    def ok(self) -> bool:
        return self.error is None and self.returncode == 0


# Commands that run distro hook scripts (dhclient-script, /etc/network/if-*.d).
# internet-monitor.service runs with NoNewPrivileges=true and under it AppArmor
# refuses to exec those scripts: the command exits 0 but never configures anything.
# Start them with run_host(), which runs them as a transient unit of PID 1.
HOST_COMMANDS = frozenset({"dhclient", "ifup", "ifdown", "ifreload"})


def which(name: str) -> Optional[str]:
    return shutil.which(name)


def no_new_privs() -> bool:
    try:
        with open("/proc/self/status", encoding="ascii") as fh:
            return any(line.split() == ["NoNewPrivs:", "1"] for line in fh)
    except OSError:
        return False


def _check_args(args) -> None:
    if not isinstance(args, (list, tuple)) or not args or not all(isinstance(a, str) for a in args):
        raise ValueError("args must be a non-empty list of strings")


def run(args: Sequence[str], timeout: float = 5.0) -> CommandResult:
    _check_args(args)
    if os.path.basename(args[0]) in HOST_COMMANDS and no_new_privs():
        # fail loud: here its hook scripts would be skipped silently
        return CommandResult(args, None, error=f"sandboxed: start {args[0]} with runner.run_host()")

    exe = shutil.which(args[0])  # also accepts absolute paths
    if exe is None:
        return CommandResult(args, None, error="not_found")

    kwargs = {}
    if sys.platform == "win32":
        kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)

    try:
        proc = subprocess.run(
            [exe, *args[1:]],
            capture_output=True,
            timeout=timeout,
            stdin=subprocess.DEVNULL,
            **kwargs,
        )
    except subprocess.TimeoutExpired:
        return CommandResult(args, None, error="timeout")
    except FileNotFoundError:
        return CommandResult(args, None, error="not_found")
    except OSError as exc:
        return CommandResult(args, None, error=f"os_error: {exc.strerror or exc}")

    return CommandResult(
        args,
        proc.returncode,
        stdout=_decode(proc.stdout)[:MAX_OUTPUT_CHARS],
        stderr=_decode(proc.stderr)[:MAX_OUTPUT_CHARS],
    )


def run_host(args: Sequence[str], timeout: float = 30.0, *, unit: Optional[str] = None,
             pidfile: Optional[str] = None) -> CommandResult:
    """Run ``args`` outside this service's sandbox, as a transient systemd unit.

    Without ``pidfile`` the call waits for the command and returns its output.
    With ``pidfile`` the command is a daemon that forks (``dhclient`` once it has a
    lease): the call returns when it has forked and the daemon stays in its own unit.
    """
    _check_args(args)
    secs = max(1, int(timeout))
    cmd = ["systemd-run", "--quiet", "--collect", "-p", f"TimeoutStartSec={secs}"]
    if unit:
        cmd.append(f"--unit={unit}")
    if pidfile:
        cmd += ["-p", "Type=forking", "-p", f"PIDFile={pidfile}"]
    else:
        cmd += ["--wait", "--pipe", "-p", f"RuntimeMaxSec={secs}"]
    res = run([*cmd, "--", *args], timeout=secs + 5)
    if res.error == "not_found":
        res.error = "not_found: systemd-run"
    res.args = args
    return res


def _decode(raw: bytes) -> str:
    """Decode console output. Windows tools may emit the OEM code page."""
    if not raw:
        return ""
    for enc in ("utf-8", _oem_encoding()):
        if not enc:
            continue
        try:
            return raw.decode(enc)
        except (UnicodeDecodeError, LookupError):
            continue
    return raw.decode("utf-8", errors="replace")


def _oem_encoding() -> Optional[str]:
    if sys.platform != "win32":
        return None
    try:
        import ctypes

        return f"cp{ctypes.windll.kernel32.GetOEMCP()}"
    except Exception:  # pragma: no cover - only reachable on odd Windows setups
        return None
