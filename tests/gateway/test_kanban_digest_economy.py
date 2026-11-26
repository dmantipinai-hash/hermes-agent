"""Экономика канбан-уведомлений (ТЗ Локи 27.11, v2.1): К1/К2/К3.

К1 — «Срочность completed»: ``kanban.digest_completed_urgent`` (default
false) — completed/timed_out в мирном режиме буферизуются как
информационные; true возвращает «конкурсный режим» v1.1 дословно.

К2 — «Сводка по расписанию»: ``kanban.digest_flush_times`` — фиксированные
локальные времена выдачи (ночные события копятся до утренней сводки);
пусто/отсутствует → прежнее скользящее окно v1.

К3 — «Доставка без агентного хода»: сводка на push-адаптерах уходит прямым
``adapter.send`` (как выдача крона), без ``deliver_wake`` — сообщение в
чате есть, машинного хода в state.db нет. Срочные события остаются через
wake.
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
        self.sent.append({"chat_id": chat_id, "text": text, "metadata": metadata})

    async def handle_message(self, event):
        self.handled.append(event)


class FailingSendAdapter(RecordingAdapter):
    async def send(self, chat_id, text, metadata=None):
        raise RuntimeError("simulated digest send failure")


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


def _local_hm(epoch_offset_seconds: int) -> "tuple[int, int]":
    """Local (hour, minute) of now + offset — flush-время «недавно/скоро»."""
    lt = time.localtime(time.time() + epoch_offset_seconds)
    return (lt.tm_hour, lt.tm_min)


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


@pytest.fixture(autouse=True)
def _default_flags(monkeypatch):
    """Мирный режим по умолчанию: К1/К2-резолверы читают чистый конфиг.

    Патчим load_config (а не сами резолверы), чтобы юнит-тесты резолверов
    могли подменить конфиг своим патчем — pytest-monkeypatch снимает их LIFO.
    """
    import hermes_cli.config as cfg_mod

    monkeypatch.setattr(cfg_mod, "load_config", lambda: {})


# ---------------------------------------------------------------------------
# К1: digest_completed_urgent (default false → completed/timed_out в буфер)
# ---------------------------------------------------------------------------


def test_completed_buffers_in_peaceful_mode(monkeypatch):
    adapter = RecordingAdapter()
    runner = _make_runner(adapter)
    tid = _digest_task("digest")
    _complete(tid)

    _run_one_notifier_tick(monkeypatch, runner)

    assert adapter.handled == [], "мирный режим: completed больше не будит мгновенно"
    rows = _buffer_rows()
    assert [r["kind"] for r in rows] == ["completed"], "completed ушёл в буфер"


def test_timed_out_buffers_in_peaceful_mode(monkeypatch):
    adapter = RecordingAdapter()
    runner = _make_runner(adapter)
    tid = _digest_task("digest")
    _emit_event(tid, "timed_out")

    _run_one_notifier_tick(monkeypatch, runner)

    assert adapter.handled == [], "мирный режим: timed_out буферизуется"
    assert [r["kind"] for r in _buffer_rows()] == ["timed_out"]


def test_completed_urgent_flag_restores_v11(monkeypatch):
    monkeypatch.setattr(kb, "digest_completed_urgent", lambda: True)
    adapter = RecordingAdapter()
    runner = _make_runner(adapter)
    tid = _digest_task("digest")
    _complete(tid)

    _run_one_notifier_tick(monkeypatch, runner)

    assert adapter.handled, "конкурсный режим v1.1: completed будит мгновенно"
    assert _buffer_rows() == []


def test_blocked_urgent_regardless_of_flag(monkeypatch):
    adapter = RecordingAdapter()
    runner = _make_runner(adapter)
    tid = _digest_task("digest")

    conn = kb.connect()
    try:
        kb.block_task(conn, tid, reason="нужно решение", kind="needs_input")
    finally:
        conn.close()

    _run_one_notifier_tick(monkeypatch, runner)

    assert adapter.handled, "blocked — срочный и в мирном режиме"
    assert _buffer_rows() == []


def test_digest_summary_lists_completed_as_done(monkeypatch):
    """Контракт 1: буферизованный completed приходит в сводке строкой done."""
    adapter = RecordingAdapter()
    runner = _make_runner(adapter)
    tid = _digest_task("digest")
    _complete(tid)
    _run_one_notifier_tick(monkeypatch, runner)
    assert _buffer_rows(), "событие в буфере"

    _age_buffer(7200)
    runner._running = True
    _run_one_notifier_tick(monkeypatch, runner)

    texts = [m["text"] for m in adapter.sent] + [
        e.text for e in adapter.handled
    ]
    digest_texts = [t for t in texts if "Канбан-дайджест" in t]
    assert len(digest_texts) == 1, "сводка выдана один раз"
    assert f"{tid} done" in digest_texts[0], "строка done присутствует"


# ---------------------------------------------------------------------------
# К2: digest_flush_times (расписание вместо скользящего окна)
# ---------------------------------------------------------------------------


def test_digest_due_groups_schedule_unit():
    """Группа due, когда запланированный flush-момент наступил ПОСЛЕ самого
    старого события; до момента — тишина; пусто — окно v1."""
    conn = kb.connect()
    try:
        now = int(time.time())
        kb.digest_enqueue(
            conn, board=None, task_id="t_night", event_id=1, kind="completed",
            title="ночное", platform="telegram", chat_id="c1", thread_id=None,
            notifier_profile="", chat_type="dm", user_id=None, user_id_alt=None,
        )
        # Утренней сводки ещё не было: событие пришло в 06:29 — до 07:30.
        morning = time.localtime(now)
        before = time.mktime(
            (morning.tm_year, morning.tm_mon, morning.tm_mday, 7, 29, 0,
             morning.tm_wday, morning.tm_yday, -1)
        )
        with kb.write_txn(conn):
            conn.execute(
                "UPDATE kanban_digest_queue SET created_at=? WHERE task_id='t_night'",
                (int(before) - 3600,),  # 06:29 — раньше утреннего flush
            )
        due = kb.digest_due_groups(
            conn, window_seconds=3600, now=int(before),
            flush_times=[(7, 30)],
        )
        assert due == [], "до 07:30 ночные события копятся"
        # 07:31 — сводка due, с отметкой момента flush.
        after = before + 120
        due = kb.digest_due_groups(
            conn, window_seconds=3600, now=int(after),
            flush_times=[(7, 30)],
        )
        assert len(due) == 1
        assert due[0]["rows"][0]["task_id"] == "t_night"
        assert due[0]["flush_mark"] == int(before + 60)
        # Пустое расписание — прежнее скользящее окно v1.
        due_window = kb.digest_due_groups(
            conn, window_seconds=3600, now=int(after)
        )
        assert len(due_window) == 1
    finally:
        conn.close()


def test_flush_times_parser_unit(monkeypatch):
    """digest_flush_times(): валидация «HH:MM», сортировка, дедуп, мусор мимо."""
    import hermes_cli.config as cfg_mod

    monkeypatch.setattr(
        cfg_mod, "load_config",
        lambda: {"kanban": {"digest_flush_times": [
            "19:30", "07:30", "07:30", "25:00", "abc", "7:5", 13, None,
        ]}},
    )
    # «7:5» толерантно читается как 07:05; мусор (25:00, abc, 13, None) — мимо.
    assert kb.digest_flush_times() == [(7, 5), (7, 30), (19, 30)]

    monkeypatch.setattr(
        cfg_mod, "load_config",
        lambda: {"kanban": {"digest_flush_times": "07:30"}},
    )
    assert kb.digest_flush_times() == [], "не список — пусто (окно v1)"

    monkeypatch.setattr(cfg_mod, "load_config", lambda: {})
    assert kb.digest_flush_times() == [], "ключа нет — пусто (окно v1)"

    def _boom():
        raise RuntimeError("config read failed")

    monkeypatch.setattr(cfg_mod, "load_config", _boom)
    assert kb.digest_flush_times() == [], "сбой чтения — пусто (окно v1)"


def test_digest_completed_urgent_resolver_unit(monkeypatch):
    import hermes_cli.config as cfg_mod

    monkeypatch.setattr(
        cfg_mod, "load_config",
        lambda: {"kanban": {"digest_completed_urgent": True}},
    )
    assert kb.digest_completed_urgent() is True

    monkeypatch.setattr(cfg_mod, "load_config", lambda: {})
    assert kb.digest_completed_urgent() is False, "default false — мирный режим"

    def _boom():
        raise RuntimeError("config read failed")

    monkeypatch.setattr(cfg_mod, "load_config", _boom)
    assert kb.digest_completed_urgent() is False, "сбой чтения — fail-safe false"


def test_schedule_flush_one_summary(monkeypatch):
    """Интеграция: событие старше прошедшего flush-момента — сводка сейчас."""
    adapter = RecordingAdapter()
    runner = _make_runner(adapter)
    _seed_buffer()
    _age_buffer(120)  # событие пришло ДО прошедшего flush-момента

    # Flush-момент минуту назад: сводка должна уйти сейчас.
    monkeypatch.setattr(
        kb, "digest_flush_times", lambda: [_local_hm(-60)]
    )
    _run_one_notifier_tick(monkeypatch, runner)
    assert [m["text"] for m in adapter.sent if "Канбан-дайджест" in m["text"]], (
        "расписание наступило — сводка выдана"
    )
    assert _buffer_rows() == [], "буфер очищен"


def test_schedule_not_due_silent(monkeypatch):
    adapter = RecordingAdapter()
    runner = _make_runner(adapter)
    _seed_buffer()

    # Flush-момент через минуту: окно 3600 ещё не прошло И расписание не
    # наступило — тишина.
    monkeypatch.setattr(
        kb, "digest_flush_times", lambda: [_local_hm(60)]
    )
    _run_one_notifier_tick(monkeypatch, runner)
    assert adapter.sent == [] and adapter.handled == [], "до времени — тишина"
    assert len(_buffer_rows()) == 1


def test_schedule_restart_keeps_buffer(monkeypatch):
    """Контракт 4: рестарт гейтвея внутри периода — буфер цел, сводка потом."""
    runner = _make_runner(RecordingAdapter())
    _seed_buffer()
    monkeypatch.setattr(
        kb, "digest_flush_times", lambda: [_local_hm(60)]
    )
    _run_one_notifier_tick(monkeypatch, runner)
    assert len(_buffer_rows()) == 1, "период не настал — буфер цел"

    _age_buffer(7200)
    adapter2 = RecordingAdapter()
    runner3 = _make_runner(adapter2)
    monkeypatch.setattr(
        kb, "digest_flush_times", lambda: [_local_hm(-60)]
    )
    _run_one_notifier_tick(monkeypatch, runner3)
    assert [m["text"] for m in adapter2.sent if "Канбан-дайджест" in m["text"]], (
        "после рестарта сводка дошла прямым send"
    )
    assert _buffer_rows() == []


def test_scheduled_summary_mentions_period_start(monkeypatch):
    """Текст сводки по расписанию называет период, а не «за последний час»."""
    adapter = RecordingAdapter()
    runner = _make_runner(adapter)
    _seed_buffer()
    _age_buffer(7200)
    hm = _local_hm(-60)
    monkeypatch.setattr(kb, "digest_flush_times", lambda: [hm])
    _run_one_notifier_tick(monkeypatch, runner)
    text = next(
        m["text"] for m in adapter.sent if "Канбан-дайджест" in m["text"]
    )
    assert "за период с" in text
    assert "за последний час" not in text


# ---------------------------------------------------------------------------
# К3: сводка прямым send адаптера — без агентного хода
# ---------------------------------------------------------------------------


def test_digest_summary_direct_send_no_wake(monkeypatch):
    """Push-адаптер: сводка приходит send'ом, handle_message (wake) не зовётся."""
    adapter = RecordingAdapter()
    runner = _make_runner(adapter)
    for i in range(3):
        _seed_buffer(task_id=f"t_seed_{i}")

    _age_buffer(7200)
    _run_one_notifier_tick(monkeypatch, runner)

    assert adapter.handled == [], "агентного хода нет"
    assert len(adapter.sent) == 1, "одно прямое сообщение-сводка"
    text = adapter.sent[0]["text"]
    assert "Канбан-дайджест" in text
    for i in range(3):
        assert f"t_seed_{i}" in text
    assert _buffer_rows() == []


def test_digest_summary_send_failure_keeps_buffer(monkeypatch):
    adapter = FailingSendAdapter()
    runner = _make_runner(adapter)
    _seed_buffer()
    _age_buffer(7200)

    _run_one_notifier_tick(monkeypatch, runner)

    assert len(_buffer_rows()) == 1, "неудачный send не теряет события"
    assert adapter.handled == [], "деградации в wake нет — следующий тик ретрай send"
