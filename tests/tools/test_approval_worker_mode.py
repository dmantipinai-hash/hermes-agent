"""``approvals.worker_mode`` — the kanban-worker headless approval context.

The third headless context next to cron (``cron_mode``) and single-query
(``single_query_mode``): dispatcher-spawned kanban workers are ``hermes chat
-q`` sessions with ``HERMES_KANBAN_TASK`` pinned. The owner's operational
contract (разбор 28.10 §10-11): a worker grinding a board card while the
owner is away must be able to finish work inside the project instead of
dying on a fail-closed gate — WITHOUT relaxing the whole profile via
``approvals.mode: off``.

Pinned here:
  * ``worker_mode: approve`` auto-approves the gate for worker sessions.
  * ``worker_mode: deny`` (default) fail-fasts with a worker-specific
    message that tells the model what to do next.
  * The worker branch wins over single-query for worker sessions, and an
    ordinary ``-q`` run WITHOUT the kanban marker keeps single-query
    semantics even when worker_mode is approve.
  * The hardline floor is untouched by any worker_mode value.
"""
from __future__ import annotations

import pytest


@pytest.fixture()
def hermes_home(tmp_path, monkeypatch):
    home = tmp_path / ".hermes"
    home.mkdir()
    monkeypatch.setenv("HERMES_HOME", str(home))
    home.joinpath("config.yaml").write_text(
        "approvals:\n  mode: manual\n", encoding="utf-8"
    )
    return home


@pytest.fixture()
def no_interactive(monkeypatch):
    """Baseline non-interactive, non-gateway context."""
    monkeypatch.delenv("HERMES_INTERACTIVE", raising=False)
    monkeypatch.delenv("HERMES_GATEWAY_SESSION", raising=False)
    monkeypatch.delenv("HERMES_YOLO_MODE", raising=False)
    monkeypatch.delenv("HERMES_KANBAN_TASK", raising=False)
    monkeypatch.delenv("HERMES_SESSION_PLATFORM", raising=False)


def _worker_env(monkeypatch, task="t_worker_mode"):
    monkeypatch.setenv("HERMES_KANBAN_TASK", task)
    # A worker is a single-query session too (cli.py sets both).
    monkeypatch.setenv("HERMES_INTERACTIVE", "1")
    monkeypatch.setenv("HERMES_SINGLE_QUERY_SESSION", "1")


def _gate(**kwargs):
    from tools.approval import _run_approval_gate

    return _run_approval_gate(
        pattern_key="recursive delete",
        description="recursive delete",
        display_target="rm -rf ./build",
        cron_deny_message="cron-deny",
        single_query_deny_message="sq-deny",
        autoapprove_log_prefix="test-gate",
        **kwargs,
    )


def test_worker_mode_approve_auto_approves(hermes_home, no_interactive, monkeypatch):
    hermes_home.joinpath("config.yaml").write_text(
        "approvals:\n  worker_mode: approve\n", encoding="utf-8"
    )
    _worker_env(monkeypatch)
    result = _gate()
    assert result["approved"] is True


def test_worker_mode_deny_fail_fasts_by_default(hermes_home, no_interactive, monkeypatch):
    _worker_env(monkeypatch)
    result = _gate()
    assert result["approved"] is False
    assert "kanban worker runs headless" in result["message"]
    assert "worker_mode" in result["message"]


def test_worker_mode_deny_message_names_next_steps(
    hermes_home, no_interactive, monkeypatch
):
    _worker_env(monkeypatch)
    result = _gate()
    assert "kanban_block" in result["message"]


def test_plain_single_query_keeps_own_mode(
    hermes_home, no_interactive, monkeypatch
):
    """worker_mode: approve must NOT leak into ordinary -q runs."""
    hermes_home.joinpath("config.yaml").write_text(
        "approvals:\n  worker_mode: approve\n  single_query_mode: deny\n",
        encoding="utf-8",
    )
    monkeypatch.setenv("HERMES_INTERACTIVE", "1")
    monkeypatch.setenv("HERMES_SINGLE_QUERY_SESSION", "1")
    result = _gate()
    assert result["approved"] is False
    assert result["message"] == "sq-deny"


def test_hardline_floor_unaffected_by_worker_mode(
    hermes_home, no_interactive, monkeypatch
):
    """No worker_mode value may pass the unconditional blocklist."""
    hermes_home.joinpath("config.yaml").write_text(
        "approvals:\n  worker_mode: approve\n", encoding="utf-8"
    )
    _worker_env(monkeypatch)
    from tools.approval import check_dangerous_command

    result = check_dangerous_command("rm -rf /", "local")
    assert result["approved"] is False
    assert result.get("hardline") is True
