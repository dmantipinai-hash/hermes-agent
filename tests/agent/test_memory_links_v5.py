"""Причинно-следственные связи в памяти v2 — схема v5 (задание Локи 10.10).

Покрытие по шагам задания:
- миграция v4→v5: идемпотентность, сохранность данных, reason=NULL у старых
  рёбер, бэкап живой базы перед первым переходом;
- link(): счастливый путь, несуществующие id, неизвестный тип, пустой
  reason для rejected_in_favor_of, self-link, дубликат PK, deprecated
  победитель;
- цепочки: A→X→Y→D поднимается целиком (supersedes), нить отвергнутых
  альтернатив (rejected_in_favor_of), кап глубины, кольцо не вешает;
- recall: победившее решение показывает отвергнутые альтернативы с
  причиной; graph_integrity_summary считает новые типы рёбер отдельно.
"""

from __future__ import annotations

import sqlite3

import pytest

import tools.memory_tool as mt
from agent.memory_store_v2 import MemoryStoreV2, SCHEMA_VERSION


@pytest.fixture()
def mem_dir(tmp_path, monkeypatch):
    monkeypatch.setattr(mt, "get_memory_dir", lambda: tmp_path)
    return tmp_path


@pytest.fixture()
def store(mem_dir):
    s = MemoryStoreV2()
    s.load_from_disk()
    yield s
    s.close()


def _add(store, content, entry_type="decision"):
    r = store.add("memory", content, entry_type=entry_type)
    assert r.get("success"), r
    return r["id"]


def _link_row(store, source_id):
    conn = store._connect()
    with store._db_lock:
        return conn.execute(
            "SELECT source_id, target_id, relation_type, reason FROM memory_links"
            " WHERE source_id=? OR target_id=?",
            (source_id, source_id),
        ).fetchall()


# ---------------------------------------------------------------------------
# Миграция v4 → v5
# ---------------------------------------------------------------------------


def test_fresh_store_is_v5_with_reason_column(store):
    assert SCHEMA_VERSION == 5
    conn = store._connect()
    with store._db_lock:
        cols = {r["name"] for r in conn.execute("PRAGMA table_info(memory_links)")}
        version = conn.execute(
            "SELECT value FROM meta WHERE key='schema_version'"
        ).fetchone()["value"]
    assert "reason" in cols
    assert int(version) == 5


def test_migration_v4_to_v5_idempotent_and_safe(mem_dir):
    # Строим «живую» базу v4: свежий стор, откатываем колонку и маркер.
    s = MemoryStoreV2(db_path=mem_dir / "memory.db")
    s.load_from_disk()
    a = _add(s, "решение A")
    d = _add(s, "решение D")
    s.link("memory", old_id=a, new_id=d, relation_type="derived_from",
           reason="вытекает")
    n_entries = s._query("SELECT COUNT(*) AS c FROM memories")[0]["c"]
    s.close()

    conn = sqlite3.connect(mem_dir / "memory.db")
    conn.execute("ALTER TABLE memory_links DROP COLUMN reason")
    conn.execute("UPDATE meta SET value='4' WHERE key='schema_version'")
    conn.commit()
    conn.close()

    # Первый переход v4→v5: бэкап + колонка + данные целы.
    s2 = MemoryStoreV2(db_path=mem_dir / "memory.db")
    s2.load_from_disk()
    with s2._db_lock:
        c = s2._connect()
        cols = {r["name"] for r in c.execute("PRAGMA table_info(memory_links)")}
        version = int(c.execute(
            "SELECT value FROM meta WHERE key='schema_version'"
        ).fetchone()["value"])
        edges = c.execute("SELECT COUNT(*) AS n FROM memory_links").fetchone()["n"]
        reasons = [r[0] for r in c.execute("SELECT reason FROM memory_links")]
    assert "reason" in cols and version == 5
    assert edges == 1
    assert reasons == [None], "у перенесённого ребра reason должен стать NULL"
    assert s2._query("SELECT COUNT(*) AS c FROM memories")[0]["c"] == n_entries
    backups = list((mem_dir).glob("memory.db.bak-links-v5-*"))
    assert backups, "перед первым переходом живой базы должен появиться бэкап"
    s2.close()

    # Второе открытие — идемпотентно: одна колонка, один бэкап, версия та же.
    s3 = MemoryStoreV2(db_path=mem_dir / "memory.db")
    s3.load_from_disk()
    with s3._db_lock:
        c = s3._connect()
        cols = [r["name"] for r in c.execute("PRAGMA table_info(memory_links)")]
        version = int(c.execute(
            "SELECT value FROM meta WHERE key='schema_version'"
        ).fetchone()["value"])
    assert cols.count("reason") == 1
    assert version == 5
    assert len(list((mem_dir).glob("memory.db.bak-links-v5-*"))) == 1
    s3.close()


# ---------------------------------------------------------------------------
# link()
# ---------------------------------------------------------------------------


def test_link_happy_path_rejected_in_favor_of(store):
    a = _add(store, "Канал контента: Дзен (21 подписчик)")
    d = _add(store, "Канал контента: YouTube")
    r = store.link(
        "memory", old_id=a, new_id=d,
        relation_type="rejected_in_favor_of",
        reason="Дзен мёртв: 21 подписчик за месяц, охваты нулевые",
    )
    assert r["success"], r
    assert r["relation_type"] == "rejected_in_favor_of"
    rows = _link_row(store, a)
    assert len(rows) == 1
    assert rows[0]["source_id"] == a and rows[0]["target_id"] == d
    assert "21 подписчик" in rows[0]["reason"]


def test_link_by_old_text_prefix_ids(store):
    a = _add(store, "уникальная отвергнутая альтернатива про хранилище")
    d = _add(store, "выбранное хранилище")
    r = store.link(
        "memory", old_text="уникальная отвергнутая",
        new_id=d[:8], relation_type="derived_from", reason="выросло из",
    )
    assert r["success"], r


def test_link_unknown_relation_type(store):
    a = _add(store, "A")
    d = _add(store, "D")
    r = store.link("memory", old_id=a, new_id=d, relation_type="caused_by")
    assert not r["success"]
    assert "rejected_in_favor_of" in r["error"]


def test_link_rejected_requires_reason(store):
    a = _add(store, "A")
    d = _add(store, "D")
    r = store.link("memory", old_id=a, new_id=d,
                   relation_type="rejected_in_favor_of", reason="  ")
    assert not r["success"]
    assert "reason" in r["error"].lower()


def test_link_missing_ids_and_self_link(store):
    d = _add(store, "D")
    assert not store.link("memory", old_id="ffffffff", new_id=d)["success"]
    assert not store.link("memory", old_text="ничего такого нет",
                          new_id=d)["success"]
    assert not store.link("memory", old_id=d[:8], new_id=d)["success"]
    assert not store.link("memory", old_id=d)["success"]  # нет new_id


def test_link_duplicate_pk_updates_in_place(store):
    a = _add(store, "A")
    d = _add(store, "D")
    r1 = store.link("memory", old_id=a, new_id=d,
                    relation_type="derived_from", reason="первая причина")
    r2 = store.link("memory", old_id=a, new_id=d,
                    relation_type="derived_from", reason="уточнённая причина")
    assert r1["success"] and r2["success"]
    assert r2["updated_existing"] is True
    rows = _link_row(store, a)
    assert len(rows) == 1
    assert rows[0]["reason"] == "уточнённая причина"


def test_link_rejected_cannot_lose_to_deprecated(store):
    a = _add(store, "A")
    d = _add(store, "D")
    store.deprecate("memory", old_id=d, reason="неактуально")
    r = store.link("memory", old_id=a, new_id=d,
                   relation_type="rejected_in_favor_of", reason="почему")
    assert not r["success"]


# ---------------------------------------------------------------------------
# Цепочки: link_neighbors + predecessor_thread
# ---------------------------------------------------------------------------


def _chain_by_supersede(store, n=4):
    """A→X→Y→D через supersede (каждый следующий заменяет предыдущего)."""
    ids = []
    first = store.add("memory", "решение A", entry_type="decision")
    ids.append(first["id"])
    prev = first["id"]
    for label in "XYD":
        r = store.supersede("memory", old_id=prev, content=f"решение {label}",
                            reason=f"{label} лучше предыдущего")
        assert r.get("success"), r
        ids.append(r["new_id"])
        prev = r["new_id"]
    return ids  # [A, X, Y, D]


def test_supersedes_chain_transitive(store):
    a, x, y, d = _chain_by_supersede(store)
    thread = store.predecessor_thread(d)
    assert [t["id"] for t in thread] == [y, x, a]
    # причина замены едет с ребром
    reasons = [t["reason"] for t in thread]
    assert all(r and "лучше" in r for r in reasons)


def test_rejected_alternatives_thread(store):
    # Дзен отвергнут в пользу X, X отвергнут в пользу YouTube.
    dzen = _add(store, "Канал: Дзен, 21 подписчик")
    x = _add(store, "Канал: X")
    yt = _add(store, "Канал: YouTube")
    assert store.link("memory", old_id=dzen, new_id=x,
                      relation_type="rejected_in_favor_of",
                      reason="Дзен мёртв")["success"]
    assert store.link("memory", old_id=x, new_id=yt,
                      relation_type="rejected_in_favor_of",
                      reason="X заброшен")["success"]
    thread = store.predecessor_thread(yt)
    assert [t["id"] for t in thread] == [x, dzen]
    assert thread[0]["relation"] == "rejected_in_favor_of"
    assert thread[0]["reason"] == "X заброшен"


def test_thread_cycle_terminates(store):
    a = _add(store, "A")
    b = _add(store, "B")
    assert store.link("memory", old_id=a, new_id=b,
                      relation_type="derived_from", reason="r1")["success"]
    assert store.link("memory", old_id=b, new_id=a,
                      relation_type="derived_from", reason="r2")["success"]
    thread = store.predecessor_thread(a)
    assert len(thread) == 1, "кольцо даёт один визит, не бесконечность"


def test_thread_depth_cap(store, monkeypatch):
    monkeypatch.setattr(store, "_THREAD_MAX_DEPTH", 3)
    a, x, y, d = _chain_by_supersede(store)
    thread = store.predecessor_thread(d)
    assert len(thread) == 3, "кап глубины держит нить"


def test_link_neighbors_all_types_both_directions(store):
    a = _add(store, "альтернатива A")
    d = _add(store, "победитель D")
    store.link("memory", old_id=a, new_id=d,
               relation_type="rejected_in_favor_of", reason="A хуже")
    from_a = store.link_neighbors([a])
    from_d = store.link_neighbors([d])
    assert from_a[a][0]["relation"] == "rejected_in_favor_of"
    assert from_d[d][0]["id"] == a


# ---------------------------------------------------------------------------
# Recall + report
# ---------------------------------------------------------------------------


def test_recall_shows_rejected_alternative_with_reason(store):
    dzen = _add(store, "Канал контента: Дзен, 21 подписчик")
    yt = _add(store, "Канал контента: YouTube — выбран")
    store.link("memory", old_id=dzen, new_id=yt,
               relation_type="rejected_in_favor_of",
               reason="Дзен мёртв, 21 подписчик")
    r = store.recall("YouTube канал контента")
    assert r["success"] and r["count"] >= 1
    winner = next(it for it in r["results"] if it["id"] == yt)
    assert winner.get("history"), "нить предыстории должна подняться"
    assert any(
        h["id"] == dzen and "21 подписчик" in (h["reason"] or "")
        for h in winner["history"]
    )
    assert winner.get("links"), "1-hop соседи должны подняться"
    assert any(l["id"] == dzen for l in winner["links"])


def test_recall_candidates_pack_carries_history(store):
    dzen = _add(store, "Хранилище: вариант SQLite — отвергнут")
    chosen = _add(store, "Хранилище: выбран Postgres")
    store.link("memory", old_id=dzen, new_id=chosen,
               relation_type="rejected_in_favor_of", reason="нет FTS5 нужного вида")
    cands = store.recall_candidates("хранилище Postgres")
    assert cands
    winner = next(c for c in cands if c["id"] == chosen)
    assert winner.get("history") and winner["history"][0]["id"] == dzen


def test_graph_integrity_counts_new_types(store):
    a = _add(store, "A")
    d = _add(store, "D")
    store.link("memory", old_id=a, new_id=d,
               relation_type="rejected_in_favor_of", reason="r")
    summary = store.graph_integrity_summary()
    assert summary["by_type"].get("rejected_in_favor_of") == 1
    assert summary["total"] == 1 and summary["valid"] == 1


# ---------------------------------------------------------------------------
# Инструмент: action='link'
# ---------------------------------------------------------------------------


def test_memory_tool_link_action(store):
    import json as _json

    r1 = _json.loads(mt.memory_tool(
        action="add", target="memory",
        content="Инструмент: отвергнутый вариант Q", store=store,
    ))
    r2 = _json.loads(mt.memory_tool(
        action="add", target="memory",
        content="Инструмент: победивший вариант W", store=store,
    ))
    assert r1["success"] and r2["success"], (r1, r2)
    old_id, new_id = r1["id"], r2["id"]

    out = _json.loads(mt.memory_tool(
        action="link", target="memory",
        old_id=old_id, new_id=new_id,
        relation_type="rejected_in_favor_of", reason="Q дороже",
        store=store,
    ))
    assert out["success"], out
    assert out["relation_type"] == "rejected_in_favor_of"

    bad = _json.loads(mt.memory_tool(
        action="link", target="memory",
        old_id=old_id, new_id=new_id,
        relation_type="rejected_in_favor_of", reason="",
        store=store,
    ))
    assert not bad["success"]
