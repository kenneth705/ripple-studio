from unittest import mock

import pytest

from hf_render.runner import ALLOW_UNSANDBOXED_ENV, SandboxUnavailable, network_sandbox_mode


def test_netns_ok():
    assert network_sandbox_mode(True, {}) == "netns"


def test_fails_closed_without_optout():
    with pytest.raises(SandboxUnavailable):
        network_sandbox_mode(False, {})


@pytest.mark.parametrize("val", ["0", "", "true", "yes"])
def test_only_exact_1_opts_out(val):
    with pytest.raises(SandboxUnavailable):
        network_sandbox_mode(False, {ALLOW_UNSANDBOXED_ENV: val})


def test_optout():
    assert network_sandbox_mode(False, {ALLOW_UNSANDBOXED_ENV: "1"}) == "network-unsandboxed"


def _setup(monkeypatch, probe, env=None, user=(10001, 10001), pidns=True):
    import app as app_mod
    from hf_render import runner

    monkeypatch.delenv(ALLOW_UNSANDBOXED_ENV, raising=False)
    for k, v in (env or {}).items():
        monkeypatch.setenv(k, v)
    inst = object.__new__(app_mod.HyperframesRender)

    def fake_user(name):
        if isinstance(user, Exception):
            raise user
        return user

    monkeypatch.setattr(runner, "resolve_render_user", fake_user)
    monkeypatch.setattr(app_mod.HyperframesRender, "_probe_netns", lambda self: probe)
    monkeypatch.setattr(app_mod.HyperframesRender, "_probe_pidns", lambda self: pidns)
    monkeypatch.setattr(app_mod.subprocess, "run", lambda *a, **k: mock.Mock(stdout="0.9.13"))
    inst.setup()
    return inst


def test_app_setup_raises_when_probe_fails(monkeypatch):
    from hf_render.runner import SandboxUnavailable

    with pytest.raises(SandboxUnavailable):
        _setup(monkeypatch, False)


def test_app_setup_optout_warns_and_reports(monkeypatch, capsys):
    inst = _setup(monkeypatch, False, {ALLOW_UNSANDBOXED_ENV: "1"})
    assert inst.info()["sandbox"] == "network-unsandboxed"
    assert "WARNING" in capsys.readouterr().out


def test_app_setup_ok(monkeypatch):
    assert _setup(monkeypatch, True).info()["sandbox"] == "netns"


def test_app_setup_fails_closed_without_render_user(monkeypatch):
    with pytest.raises(SandboxUnavailable):
        _setup(monkeypatch, True, user=SandboxUnavailable("not root"))


def test_app_setup_records_user_and_pidns(monkeypatch):
    inst = _setup(monkeypatch, True, pidns=False)
    assert (inst.sandbox.uid, inst.sandbox.gid) == (10001, 10001)
    assert inst.sandbox.netns is True and inst.sandbox.pidns is False
    inst.sandbox.check()  # production sandbox with a real render uid passes
