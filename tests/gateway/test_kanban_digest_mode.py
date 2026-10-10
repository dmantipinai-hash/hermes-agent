"""Дайджест-режим доставки канбан-уведомлений (задание Локи 10.10, вечер).

delivery_mode='digest': небыстрые wake-события копятся в персистентный
буфер (kanban_digest_queue) и раз в окно digest_window приходят ОДНОЙ
побудкой-сводкой; срочные виды (blocked/gave_up/crashed/block_loop_detected/
blocker_triage_done) будят мгновенно как раньше. Откат — digest_window: 0
или режим notify+wake в подписке.
"""

from __future__ import annotations

import asyncio
import time

import pytest

from gateway.config import Platform
from gateway.run import GatewayRunner
from hermes_cli import kanban_db as kb


class RecordingAdapter:
    """Push-capable adapter: текстовые send + синтетические handle_message."""

    def __init__(self):
        self.sent = []
        self.handled = []

    async def send(self, chat_id, text, metadata=None):
        self.sent.append({"chat_id": chat_id, "text": text})

    async def handle_message(self, event):
        self.handled.append(event)


class FailingWakeAdapter(RecordingAdapter):
    async def handle_message(self, event):
        self.handled.append(event)
        raise RuntimeError("simulated digest wake failure")


def _run_one_notifier_tick(monkeypatch, runner):
    real_sleep = asyncio.sleep

    async def fake_sleep(delay):
        if delay == 5:
            return None
        runner._running = False
        await real_sleep(0)

    monkeypatch.setattr(asyncio, "sleep", fake_sleep)
    return asyncio.run(runner._kanban_notifier_watcher(interval=1))


def _make_runner(adapter):
    runner = GatewayRunner.__new__(GatewayRunner)
    runner._running = True
    runner.adapters = {Platform.TELEGRAM: adapter}
    runner._kanban_sub_fail_counts = {}
    runner._kanban_dispatcher_lock_handle = object()
    return runner


def _digest_task(delivery_mode, *, title="digest task"):
    conn = kb.connect()
    try:
        tid = kb.create_task(
            conn, title=title, assignee="worker",
            session_id="agent:main:telegram:dm:chat-1",
        )
        kb.add_notify_sub(
            conn, task_id=tid, platform="telegram", chat_id="chat-1",
            chat_type="dm", delivery_mode=delivery_mode,
        )
        with kb.write_txn(conn):
            conn.execute("UPDATE tasks SET status='ready' WHERE id=?", (tid,))
        kb.claim_task(conn, tid, claimer="worker")
        return tid
    finally:
        conn.close()


def _complete(tid):
    conn = kb.connect()
    try:
        kb.complete_task(conn, tid, result="готово")
    finally:
        conn.close()


def _buffer_rows():
    conn = kb.connect()
    try:
        return [
            dict(r) for r in conn.execute(
                "SELECT * FROM kanban_digest_queue ORDER BY id"
            ).fetchall()
        ]
    finally:
        conn.close()


def _age_buffer(seconds: int) -> None:
    conn = kb.connect()
    try:
        with kb.write_txn(conn):
            conn.execute(
                "UPDATE kanban_digest_queue SET created_at = created_at - ?",
                (seconds,),
            )
    finally:
        conn.close()


@pytest.fixture(autouse=True)
def _kanban_home(tmp_path, monkeypatch):
    home = tmp_path / ".hermes"
    home.mkdir()
    monkeypatch.setenv("HERMES_HOME", str(home))
    import pathlib

    monkeypatch.setattr(pathlib.Path, "home", lambda: tmp_path)
    kb._INITIALIZED_PATHS.clear()
    kb.init_db()
    yield


# ---------------------------------------------------------------------------
# Буферизация и мгновенная срочность
# ---------------------------------------------------------------------------


def test_digest_buffers_completed_and_skips_wake(monkeypatch):
    adapter = RecordingAdapter()
    runner = _make_runner(adapter)
    tid = _digest_task("digest")
    _complete(tid)

    _run_one_notifier_tick(monkeypatch, runner)

    rows = _buffer_rows()
    assert len(rows) == 1, "completed в digest-режиме буферизуется"
    assert rows[0]["task_id"] == tid and rows[0]["kind"] == "completed"
    assert adapter.handled == [], "побудки в этом тике быть не должно"
    assert adapter.sent == [], "текстовый пинг для wake-вида подавлен (дедуп 02.10)"


def test_digest_urgent_blocked_wakes_immediately(monkeypatch):
    adapter = RecordingAdapter()
    runner = _make_runner(adapter)
    tid = _digest_task("digest")

    conn = kb.connect()
    try:
        kb.block_task(conn, tid, reason="нужно решение", kind="needs_input")
    finally:
        conn.close()

    _run_one_notifier_tick(monkeypatch, runner)

    assert adapter.handled, "blocked — срочный вид, побудка мгновенная"
    assert _buffer_rows() == [], "срочное событие не буферизуется"


def test_digest_window_zero_disables_buffering(monkeypatch):
    monkeypatch.setattr(kb, "digest_window_seconds", lambda: 0)
    adapter = RecordingAdapter()
    runner = _make_runner(adapter)
    tid = _digest_task("digest")
    _complete(tid)

    _run_one_notifier_tick(monkeypatch, runner)

    assert adapter.handled, "окно=0: digest деградирует до notify+wake"
    assert _buffer_rows() == []


def test_notify_wake_mode_unchanged(monkeypatch):
    adapter = RecordingAdapter()
    runner = _make_runner(adapter)
    tid = _digest_task("notify+wake")
    _complete(tid)

    _run_one_notifier_tick(monkeypatch, runner)

    assert adapter.handled, "notify+wake: мгновенная побудка как раньше"
    assert _buffer_rows() == []


# ---------------------------------------------------------------------------
# Сводка: одно окно — одна побудка
# ---------------------------------------------------------------------------


def test_digest_flush_one_summary_wake(monkeypatch):
    adapter = RecordingAdapter()
    runner = _make_runner(adapter)
    tids = [_digest_task("digest", title=f"фаза {i}") for i in range(3)]
    for tid in tids:
        _complete(tid)

    # Все три события буферизуются первым тиком.
    _run_one_notifier_tick(monkeypatch, runner)
    assert len(_buffer_rows()) == 3
    assert adapter.handled == []

    # Окно истекло — следующий тик отдаёт ОДНУ сводку со всеми строками.
    _age_buffer(7200)
    runner._running = True
    _run_one_notifier_tick(monkeypatch, runner)

    wakes = adapter.handled
    assert len(wakes) == 1, "ровно одна побудка-сводка"
    text = wakes[0].text
    assert "Канбан-дайджест" in text
    for tid in tids:
        assert tid in text
    assert _buffer_rows() == [], "буфер очищен после успешной доставки"


def test_digest_flush_not_due_silent(monkeypatch):
    adapter = RecordingAdapter()
    runner = _make_runner(adapter)
    _complete(_digest_task("digest"))

    _run_one_notifier_tick(monkeypatch, runner)
    # Окно НЕ истекло (событие свежее) — тишина, буфер копится.
    runner._running = True
    _run_one_notifier_tick(monkeypatch, runner)

    assert adapter.handled == [], "недозревшее окно = нет побудки"
    assert len(_buffer_rows()) == 1


def test_digest_flush_failure_keeps_buffer(monkeypatch):
    adapter = FailingWakeAdapter()
    runner = _make_runner(adapter)
    _complete(_digest_task("digest"))

    _run_one_notifier_tick(monkeypatch, runner)
    _age_buffer(7200)
    runner._running = True
    _run_one_notifier_tick(monkeypatch, runner)

    assert len(_buffer_rows()) == 1, "неудачная доставка сводки не теряет события"
    assert adapter.handled, "попытка доставки была"


def test_digest_restart_midwindow_buffer_survives(monkeypatch):
    """Перезапуск гейтвея в середине окна: буфер персистентен, сводка после старта."""
    runner = _make_runner(RecordingAdapter())  # «первый процесс»
    _complete(_digest_task("digest"))
    _run_one_notifier_tick(monkeypatch, runner)
    assert len(_buffer_rows()) == 1

    _age_buffer(7200)
    adapter2 = RecordingAdapter()              # «перезапуск»: новый раннер/адаптер
    runner3 = _make_runner(adapter2)
    _run_one_notifier_tick(monkeypatch, runner3)

    assert len(adapter2.handled) == 1
    assert "Канбан-дайджест" in adapter2.handled[0].text
    assert _buffer_rows() == []


# ---------------------------------------------------------------------------
# kanban_db-хелперы буфера
# ---------------------------------------------------------------------------


def test_digest_due_groups_window():
    conn = kb.connect()
    try:
        now = int(time.time())
        kb.digest_enqueue(
            conn, board=None, task_id="t_old", event_id=1, kind="completed",
            title="старое", platform="telegram", chat_id="c1", thread_id=None,
            notifier_profile="", chat_type="dm", user_id=None, user_id_alt=None,
        )
        kb.digest_enqueue(
            conn, board=None, task_id="t_new", event_id=2, kind="timed_out",
            title="новое", platform="telegram", chat_id="c1", thread_id=None,
            notifier_profile="", chat_type="dm", user_id=None, user_id_alt=None,
        )
        with kb.write_txn(conn):
            conn.execute(
                "UPDATE kanban_digest_queue SET created_at=? WHERE task_id='t_old'",
                (now - 7200,),
            )
        groups = kb.digest_due_groups(conn, window_seconds=3600, now=now)
        assert len(groups) == 1
        assert [r["task_id"] for r in groups[0]["rows"]] == ["t_old", "t_new"]
        assert kb.digest_due_groups(conn, window_seconds=3600, now=now - 7200) == []
    finally:
        conn.close()


def test_digest_modes_vocabulary():
    assert "digest" in kb._NOTIFY_DELIVERY_MODES
    conn = kb.connect()
    try:
        tid = kb.create_task(conn, title="modes", assignee="w")
        kb.add_notify_sub(
            conn, task_id=tid, platform="telegram", chat_id="c",
            delivery_mode="digest",
        )
        row = conn.execute(
            "SELECT delivery_mode FROM kanban_notify_subs"
            " WHERE task_id=? AND platform='telegram' AND chat_id='c'",
            (tid,),
        ).fetchone()
        assert row and row["delivery_mode"] == "digest"
    finally:
        conn.close()
