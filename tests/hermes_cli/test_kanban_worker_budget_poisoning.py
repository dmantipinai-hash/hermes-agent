"""Kanban worker budget bookkeeping — poisoning guard + per-run ownership.

Field case 2026-10-28 (t_a3576fed, разбор Локи 28.10): a workspace script
spawned from inside a worker (``agents/debate.py`` running
``hermes chat -q --max-turns 1`` market analysts) inherits
``HERMES_KANBAN_TASK``/``HERMES_KANBAN_RUN_ID``. Each one-shot analyst turn
ends "1/1 budget exhausted" and its finalize fallback used to record a
``timed_out`` against the LIVE task — closing the real worker's run, bumping
``consecutive_failures`` and provoking duplicate respawns, while the actual
worker was still working. Both ВП7-2 runs died exactly this way.

Covered here:
  * ``is_current_run_owner`` contract (run id + worker pid ownership).
  * ``_record_kanban_budget_exhausted`` refuses to write for non-owners and
    for goal-mode workers (a per-turn allowance makes one exhausted turn a
    normal pivot, not a task failure).
  * ``_default_spawn`` passes ``--max-turns`` for goal cards and for cards
    with an explicit ``max_iterations``.
  * ``create_task`` persists ``max_iterations``.
  * ``merge_run_usage`` accumulates usage into the active run's metadata and
    is ownership-checked.
"""
from __future__ import annotations

import json
import logging
import subprocess
from pathlib import Path

import pytest


@pytest.fixture
def board_env(monkeypatch, tmp_path):
    home = tmp_path / ".hermes"
    home.mkdir()
    monkeypatch.setenv("HERMES_HOME", str(home))
    monkeypatch.delenv("HERMES_KANBAN_TASK", raising=False)
    monkeypatch.delenv("HERMES_KANBAN_RUN_ID", raising=False)
    monkeypatch.delenv("HERMES_KANBAN_GOAL_MODE", raising=False)
    monkeypatch.setattr(Path, "home", lambda: tmp_path)

    from hermes_cli import kanban_db as kb

    kb._INITIALIZED_PATHS.clear()
    kb.init_db()
    conn = kb.connect()
    try:
        tid = kb.create_task(conn, title="budget poisoning", assignee="default")
        kb.claim_task(conn, tid)
    finally:
        conn.close()
    return tid


def _task(board_env):
    from hermes_cli import kanban_db as kb

    conn = kb.connect()
    try:
        return kb.get_task(conn, board_env)
    finally:
        conn.close()


def _events(board_env, kind):
    from hermes_cli import kanban_db as kb

    conn = kb.connect()
    try:
        rows = conn.execute(
            "SELECT id FROM task_events WHERE task_id = ? AND kind = ? ORDER BY id",
            (board_env, kind),
        ).fetchall()
        return [int(r["id"]) for r in rows]
    finally:
        conn.close()


def _set_worker_pid(board_env, pid):
    from hermes_cli import kanban_db as kb

    conn = kb.connect()
    try:
        with kb.write_txn(conn):
            conn.execute(
                "UPDATE tasks SET worker_pid = ? WHERE id = ?", (pid, board_env)
            )
            run_id = kb._current_run_id(conn, board_env)
            if run_id is not None:
                conn.execute(
                    "UPDATE task_runs SET worker_pid = ? WHERE id = ?",
                    (pid, run_id),
                )
    finally:
        conn.close()


def _record(board_env, monkeypatch, *, env_run_id=None, goal=False):
    from agent.turn_finalizer import _record_kanban_budget_exhausted

    monkeypatch.setenv("HERMES_KANBAN_TASK", board_env)
    if env_run_id is None:
        monkeypatch.delenv("HERMES_KANBAN_RUN_ID", raising=False)
    else:
        monkeypatch.setenv("HERMES_KANBAN_RUN_ID", str(env_run_id))
    if goal:
        monkeypatch.setenv("HERMES_KANBAN_GOAL_MODE", "1")
    else:
        monkeypatch.delenv("HERMES_KANBAN_GOAL_MODE", raising=False)
    _record_kanban_budget_exhausted(board_env, 1, 1, logging.getLogger("test"))


# ── is_current_run_owner contract ─────────────────────────────────────


def test_owner_match_when_pid_and_run_id_agree(board_env):
    from hermes_cli import kanban_db as kb

    run_id = _task(board_env).current_run_id
    conn = kb.connect()
    try:
        _set_worker_pid(board_env, 4242)
        assert kb.is_current_run_owner(
            conn, board_env, run_id=run_id, pid=4242
        ) == (True, "ok")
    finally:
        conn.close()


def test_owner_rejects_other_pid(board_env):
    from hermes_cli import kanban_db as kb

    run_id = _task(board_env).current_run_id
    _set_worker_pid(board_env, 4242)
    conn = kb.connect()
    try:
        owns, why = kb.is_current_run_owner(
            conn, board_env, run_id=run_id, pid=9999
        )
    finally:
        conn.close()
    assert owns is False
    assert "9999" in why


def test_owner_rejects_stale_env_run_id(board_env):
    """The poisoning shape: inherited env run id ≠ the live run."""
    from hermes_cli import kanban_db as kb

    _set_worker_pid(board_env, 4242)
    conn = kb.connect()
    try:
        owns, why = kb.is_current_run_owner(
            conn, board_env, run_id=12345, pid=4242
        )
    finally:
        conn.close()
    assert owns is False


def test_owner_allows_null_worker_pid_spawn_window(board_env):
    """Between Popen and _set_worker_pid the column is NULL — the real
    worker must not be locked out of its own bookkeeping."""
    from hermes_cli import kanban_db as kb

    run_id = _task(board_env).current_run_id
    assert _task(board_env).worker_pid is None
    conn = kb.connect()
    try:
        owns, _why = kb.is_current_run_owner(
            conn, board_env, run_id=run_id, pid=555
        )
    finally:
        conn.close()
    assert owns is True


# ── _record_kanban_budget_exhausted guards ────────────────────────────


def test_budget_exhausted_skipped_for_non_owner_process(board_env, monkeypatch):
    """The exact incident: a one-shot descendant (different pid, stale env
    run id) must not close the live run or count a failure."""
    run_id = _task(board_env).current_run_id
    _set_worker_pid(board_env, 4242)

    _record(board_env, monkeypatch, env_run_id=run_id)  # pid = test proc ≠ 4242

    assert _events(board_env, "timed_out") == []
    task = _task(board_env)
    assert task.status == "running", "the live run must stay untouched"
    assert task.current_run_id == run_id
    assert task.consecutive_failures == 0


def test_budget_exhausted_skipped_for_stale_env_run_id(board_env, monkeypatch):
    _set_worker_pid(board_env, 4242)
    # No worker_pid match needed here: stale run id alone must refuse.
    _record(board_env, monkeypatch, env_run_id=987654)

    assert _events(board_env, "timed_out") == []
    assert _task(board_env).status == "running"


def test_budget_exhausted_records_for_real_owner(board_env, monkeypatch):
    """Control: the genuine worker (this process owns the run, pid matches)
    still gets the terminal outcome recorded."""
    run_id = _task(board_env).current_run_id
    _set_worker_pid(board_env, None)  # NULL window: allowed
    _record(board_env, monkeypatch, env_run_id=run_id)

    assert len(_events(board_env, "timed_out")) == 1
    task = _task(board_env)
    assert task.status == "ready"
    assert task.consecutive_failures == 1


def test_budget_exhausted_silent_for_goal_mode_worker(board_env, monkeypatch):
    """Goal workers get a per-turn allowance — one exhausted turn is a
    pivot, the goal loop keeps the run open."""
    run_id = _task(board_env).current_run_id
    _set_worker_pid(board_env, None)
    _record(board_env, monkeypatch, env_run_id=run_id, goal=True)

    assert _events(board_env, "timed_out") == []
    assert _task(board_env).status == "running"


# ── spawn argv: --max-turns for goal / per-card caps ──────────────────


def _capture_spawn(monkeypatch, tmp_path, task):
    import subprocess as sp

    from hermes_cli import kanban_db as kb

    monkeypatch.setattr(kb, "_resolve_hermes_argv", lambda: ["hermes"])
    captured = {}

    class FakeProc:
        pid = 777

    def fake_popen(cmd, *args, **kwargs):
        captured["cmd"] = list(cmd)
        return FakeProc()

    monkeypatch.setattr(sp, "Popen", fake_popen)
    workspace = tmp_path / "ws"
    workspace.mkdir()
    kb._default_spawn(task, str(workspace))
    return captured["cmd"]


def _spawn_task(kb, **overrides):
    task = kb.Task(
        id="t_budget_spawn",
        title="spawn",
        body=None,
        assignee="default",
        status="running",
        priority=0,
        created_by="test",
        created_at=1,
        started_at=None,
        completed_at=None,
        workspace_kind="dir",
        workspace_path=None,
        claim_lock="lock",
        claim_expires=None,
        tenant=None,
        current_run_id=9,
    )
    for key, value in overrides.items():
        setattr(task, key, value)
    return task


def test_spawn_passes_max_turns_for_goal_mode(monkeypatch, tmp_path):
    root = tmp_path / ".hermes"
    root.mkdir()
    monkeypatch.setenv("HERMES_HOME", str(root))
    root.joinpath("config.yaml").write_text("{}\n", encoding="utf-8")

    from hermes_cli import kanban_db as kb

    cmd = _capture_spawn(monkeypatch, tmp_path, _spawn_task(kb, goal_mode=True))

    assert "--max-turns" in cmd
    assert int(cmd[cmd.index("--max-turns") + 1]) == kb.DEFAULT_GOAL_TURN_ITERATIONS


def test_spawn_prefers_per_card_max_iterations(monkeypatch, tmp_path):
    root = tmp_path / ".hermes"
    root.mkdir()
    monkeypatch.setenv("HERMES_HOME", str(root))
    root.joinpath("config.yaml").write_text("{}\n", encoding="utf-8")

    from hermes_cli import kanban_db as kb

    cmd = _capture_spawn(
        monkeypatch, tmp_path,
        _spawn_task(kb, goal_mode=True, max_iterations=250),
    )
    assert cmd[cmd.index("--max-turns") + 1] == "250"


def test_spawn_single_shot_without_cap_has_no_max_turns(monkeypatch, tmp_path):
    root = tmp_path / ".hermes"
    root.mkdir()
    monkeypatch.setenv("HERMES_HOME", str(root))
    root.joinpath("config.yaml").write_text("{}\n", encoding="utf-8")

    from hermes_cli import kanban_db as kb

    cmd = _capture_spawn(
        monkeypatch, tmp_path, _spawn_task(kb, goal_mode=False)
    )
    assert "--max-turns" not in cmd, "profile agent.max_turns must keep governing"


def test_spawn_single_shot_with_card_cap_gets_max_turns(monkeypatch, tmp_path):
    root = tmp_path / ".hermes"
    root.mkdir()
    monkeypatch.setenv("HERMES_HOME", str(root))
    root.joinpath("config.yaml").write_text("{}\n", encoding="utf-8")

    from hermes_cli import kanban_db as kb

    cmd = _capture_spawn(
        monkeypatch, tmp_path,
        _spawn_task(kb, goal_mode=False, max_iterations=300),
    )
    assert cmd[cmd.index("--max-turns") + 1] == "300"


# ── create_task round-trip for max_iterations ─────────────────────────


def test_create_task_persists_max_iterations(board_env):
    from hermes_cli import kanban_db as kb

    conn = kb.connect()
    try:
        tid = kb.create_task(
            conn,
            title="build-heavy card",
            assignee="default",
            max_iterations=280,
        )
        task = kb.get_task(conn, tid)
    finally:
        conn.close()
    assert task.max_iterations == 280


def test_create_task_max_iterations_defaults_to_none(board_env):
    from hermes_cli import kanban_db as kb

    conn = kb.connect()
    try:
        task = kb.get_task(conn, board_env)
    finally:
        conn.close()
    assert task.max_iterations is None


# ── merge_run_usage (разбор 28.10 §5.4) ───────────────────────────────


def test_merge_run_usage_accumulates_for_owner(board_env, monkeypatch):
    from hermes_cli import kanban_db as kb

    run_id = _task(board_env).current_run_id
    monkeypatch.setenv("HERMES_KANBAN_TASK", board_env)
    monkeypatch.setenv("HERMES_KANBAN_RUN_ID", str(run_id))

    conn = kb.connect()
    try:
        kb.merge_run_usage(
            conn, board_env,
            {"prompt_tokens": 1000, "completion_tokens": 100, "total_tokens": 1100},
        )
        kb.merge_run_usage(
            conn, board_env,
            {"prompt_tokens": 500, "completion_tokens": 50, "total_tokens": 550},
        )
        meta = conn.execute(
            "SELECT metadata FROM task_runs WHERE id = ?", (run_id,),
        ).fetchone()["metadata"]
    finally:
        conn.close()

    usage = json.loads(meta)["usage"]
    assert usage["turns"] == 2
    assert usage["prompt_tokens"] == 1500
    assert usage["completion_tokens"] == 150
    assert usage["total_tokens"] == 1650


def test_merge_run_usage_refuses_non_owner(board_env, monkeypatch):
    from hermes_cli import kanban_db as kb

    run_id = _task(board_env).current_run_id
    _set_worker_pid(board_env, 4242)
    monkeypatch.setenv("HERMES_KANBAN_TASK", board_env)
    monkeypatch.setenv("HERMES_KANBAN_RUN_ID", str(run_id))

    conn = kb.connect()
    try:
        kb.merge_run_usage(
            conn, board_env,
            {"prompt_tokens": 1000, "completion_tokens": 100, "total_tokens": 1100},
        )
        meta = conn.execute(
            "SELECT metadata FROM task_runs WHERE id = ?", (run_id,),
        ).fetchone()["metadata"]
    finally:
        conn.close()
    assert meta is None, "a poisoned process must not touch the run's metadata"
