import sys

import pytest

from internet_monitor import runner


def test_missing_tool():
    assert runner.run(["definitely-not-a-real-tool-xyz"]).error == "not_found"


def test_timeout():
    r = runner.run([sys.executable, "-c", "import time; time.sleep(5)"], timeout=0.5)
    assert r.error == "timeout"


def test_success_and_output_captured():
    r = runner.run([sys.executable, "-c", "print('hi')"])
    assert r.ok and r.stdout.strip() == "hi"


def test_nonzero_exit_is_not_ok():
    r = runner.run([sys.executable, "-c", "import sys; sys.exit(3)"])
    assert not r.ok and r.returncode == 3 and r.error is None


def test_rejects_non_list_args():
    with pytest.raises(ValueError):
        runner.run("netsh wlan show interfaces")  # type: ignore[arg-type]


def test_host_command_refused_inside_sandbox(monkeypatch):
    # Under NoNewPrivileges dhclient/ifup would "succeed" without running their hook
    # scripts. Refuse loudly instead of half-configuring the network.
    monkeypatch.setattr(runner, "no_new_privs", lambda: True)
    r = runner.run(["dhclient", "-1", "wlp3s0"])
    assert not r.ok and r.error.startswith("sandboxed")


def test_run_host_uses_transient_unit(monkeypatch):
    seen = []
    monkeypatch.setattr(runner, "run", lambda args, timeout=5.0: seen.append(args) or runner.CommandResult(args, 0))
    runner.run_host(["ifup", "wlp3s0"], timeout=10)
    runner.run_host(["dhclient", "-1", "wlp3s0"], timeout=15, unit="u", pidfile="/run/p.pid")
    oneshot, daemon = seen
    assert oneshot[0] == "systemd-run" and "--wait" in oneshot and oneshot[-2:] == ["ifup", "wlp3s0"]
    assert "--unit=u" in daemon and "Type=forking" in daemon and "PIDFile=/run/p.pid" in daemon
    assert "--wait" not in daemon  # a forking daemon never exits; waiting would hang


def test_no_module_starts_host_commands_directly():
    # Guard for new modules: anything that calls dhclient/ifup/... must go through
    # run_host, otherwise it silently does nothing in the sandboxed service.
    import ast
    import pathlib
    pkg = pathlib.Path(runner.__file__).parent
    bad = []
    for path in pkg.rglob("*.py"):
        for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
            if not (isinstance(node, ast.Call) and node.args and isinstance(node.args[0], (ast.List, ast.Tuple))):
                continue
            first = node.args[0].elts[0] if node.args[0].elts else None
            if not (isinstance(first, ast.Constant) and isinstance(first.value, str)):
                continue
            name = getattr(node.func, "attr", getattr(node.func, "id", ""))
            if first.value.rsplit("/", 1)[-1] in runner.HOST_COMMANDS and name not in ("run_host", "_host"):
                bad.append(f"{path.name}:{node.lineno} {name}({first.value!r}, ...)")
    assert not bad, "use runner.run_host for: " + ", ".join(bad)
