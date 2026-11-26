"""Дайджест-режим доставки канбан-уведомлений (ТЗ 10.10 + v1.1 от 19.10).

v1.1 (живой кейс 19.10): completed/timed_out переведены в срочные —
«работник закончил/умер» будит мгновенно (это ключевой сигнал оркестратора:
приёмка, переприёмка, следующие карточки); буферизация на них стоила 59–62
мин слепоты и перекладывала опрос «что там?» на владельца. Механизм буфера
(персистентная очередь + часовая сводка) остаётся в коде для несрочных
wake-видов — покрыт посевом очереди напрямую.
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
    """Send падает (К3: прямой send — канал доставки сводки), wake фиксируется."""

    async def send(self, chat_id, text, metadata=None):
        self.sent.append({"chat_id": chat_id, "text": text})
        raise RuntimeError("simulated digest send failure")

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


def _emit_event(tid, kind):
    conn = kb.connect()
    try:
        with kb.write_txn(conn):
            kb._append_event(conn, tid, kind, {})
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


def _seed_buffer(task_id="t_seed", kind="completed"):
    conn = kb.connect()
    try:
        kb.digest_enqueue(
            conn, board=None, task_id=task_id, event_id=1, kind=kind,
            title="посеянное", platform="telegram", chat_id="chat-1",
            thread_id=None, notifier_profile="", chat_type="dm",
            user_id=None, user_id_alt=None,
        )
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
# v1.1 (19.10): «сдал/умер» — срочные, мгновенная побудка.
# С 27.11 (К1, kanban.digest_completed_urgent) это «конкурсный режим» —
# включается флагом; мирный режим (default false, буферизация) покрыт в
# test_kanban_digest_economy.py.
# ---------------------------------------------------------------------------


def test_completed_wakes_immediately_in_digest(monkeypatch):
    monkeypatch.setattr(kb, "digest_completed_urgent", lambda: True)
    adapter = RecordingAdapter()
    runner = _make_runner(adapter)
    tid = _digest_task("digest")
    _complete(tid)

    _run_one_notifier_tick(monkeypatch, runner)

    assert adapter.handled, "completed — срочный: побудка мгновенная, без окна"
    assert _buffer_rows() == [], "completed больше не буферизуется"


def test_timed_out_wakes_immediately_in_digest(monkeypatch):
    monkeypatch.setattr(kb, "digest_completed_urgent", lambda: True)
    adapter = RecordingAdapter()
    runner = _make_runner(adapter)
    tid = _digest_task("digest")
    _emit_event(tid, "timed_out")

    _run_one_notifier_tick(monkeypatch, runner)

    assert adapter.handled, "timed_out — срочный: побудка мгновенная"
    assert _buffer_rows() == []


def test_no_duplicate_digest_after_urgent_wake(monkeypatch):
    """Событие, разбудившее срочно, не повторяется следующим дайджестом."""
    monkeypatch.setattr(kb, "digest_completed_urgent", lambda: True)
    adapter = RecordingAdapter()
    runner = _make_runner(adapter)
    tid = _digest_task("digest")
    _complete(tid)

    _run_one_notifier_tick(monkeypatch, runner)
    _age_buffer(7200)  # даже если бы что-то осело в буфер — окно давно истекло
    runner._running = True
    _run_one_notifier_tick(monkeypatch, runner)

    assert adapter.handled, "первая (срочная) побудка была"
    assert _buffer_rows() == [], "в буфере ничего не осело, дублей нет"


def test_blocked_still_urgent(monkeypatch):
    adapter = RecordingAdapter()
    runner = _make_runner(adapter)
    tid = _digest_task("digest")

    conn = kb.connect()
    try:
        kb.block_task(conn, tid, reason="нужно решение", kind="needs_input")
    finally:
        conn.close()

    _run_one_notifier_tick(monkeypatch, runner)

    assert adapter.handled, "blocked — срочный, побудка мгновенная"
    assert _buffer_rows() == []


# ---------------------------------------------------------------------------
# Режимы: деградация и регрессия
# ---------------------------------------------------------------------------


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
# Механизм буфера (для несрочных wake-видов): очередь напрямую
# ---------------------------------------------------------------------------


def test_digest_flush_one_summary_wake(monkeypatch):
    adapter = RecordingAdapter()
    runner = _make_runner(adapter)
    for i in range(3):
        _seed_buffer(task_id=f"t_seed_{i}")

    _age_buffer(7200)
    _run_one_notifier_tick(monkeypatch, runner)

    # К3 (27.11): на push-адаптере сводка идёт прямым send, без wake-хода.
    assert adapter.handled == [], "агентного хода на сводку больше нет"
    assert len(adapter.sent) == 1, "ровно одна сводка"
    text = adapter.sent[0]["text"]
    assert "Канбан-дайджест" in text
    for i in range(3):
        assert f"t_seed_{i}" in text
    assert _buffer_rows() == [], "буфер очищен после успешной доставки"


def test_digest_flush_not_due_silent(monkeypatch):
    adapter = RecordingAdapter()
    runner = _make_runner(adapter)
    _seed_buffer()

    _run_one_notifier_tick(monkeypatch, runner)

    assert adapter.handled == [] and adapter.sent == [], "недозревшее окно = тишина"
    assert len(_buffer_rows()) == 1


def test_digest_flush_failure_keeps_buffer(monkeypatch):
    adapter = FailingWakeAdapter()
    runner = _make_runner(adapter)
    _seed_buffer()
    _age_buffer(7200)

    _run_one_notifier_tick(monkeypatch, runner)

    assert len(_buffer_rows()) == 1, "неудачная доставка сводки не теряет события"
    assert adapter.sent or adapter.handled, "попытка доставки была"


def test_digest_restart_midwindow_buffer_survives(monkeypatch):
    """Перезапуск гейтвея в середине окна: буфер персистентен, сводка после старта."""
    runner = _make_runner(RecordingAdapter())  # «первый процесс»
    _seed_buffer()
    _age_buffer(1800)  # окно наполовину прошло

    _run_one_notifier_tick(monkeypatch, runner)
    assert len(_buffer_rows()) == 1, "недозревшее окно молчит"

    _age_buffer(3600)
    adapter2 = RecordingAdapter()              # «перезапуск»: новый раннер
    runner3 = _make_runner(adapter2)
    _run_one_notifier_tick(monkeypatch, runner3)

    assert len(adapter2.sent) == 1
    assert "Канбан-дайджест" in adapter2.sent[0]["text"]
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
