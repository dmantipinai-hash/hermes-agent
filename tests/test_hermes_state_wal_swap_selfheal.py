"""Tests for the WAL-swap self-heal and the tool-output storage cap.

Incident class (2026-12-14): a sibling process resetting state.db's WAL
unlinks and recreates ``-wal``/``-shm``. A long-lived SessionDB keeps
writing to the unlinked sidecars, so EVERY subsequent ``BEGIN IMMEDIATE``
fails with ``database disk image is malformed`` while the database on disk
is healthy — the gateway answered "unexpected error" for ~4 hours until a
manual restart. ``_execute_write`` now detects the sidecar identity change
and reattaches with a one-shot reconnect.

The storage cap bounds archived tool-result text (the dominant byte volume
in state.db) at the row-serialization seam, so every writer gets the same
bound while the model still sees full outputs in-conversation.
"""

import os
import sqlite3

from hermes_state import (
    SessionDB,
    _TOOL_OUTPUT_STORAGE_CAP_BYTES,
    _cap_stored_tool_output,
    _wal_sidecar_identity,
)


# ── tool-output storage cap ──────────────────────────────────────────────


def test_cap_truncates_oversized_tool_output_with_marker():
    big = "x" * (_TOOL_OUTPUT_STORAGE_CAP_BYTES + 50_000)
    capped = _cap_stored_tool_output("tool", big)
    assert len(capped.encode("utf-8")) <= _TOOL_OUTPUT_STORAGE_CAP_BYTES + 200
    assert "truncated for storage" in capped
    assert f"of {len(big)} bytes" in capped


def test_cap_leaves_short_and_non_tool_content_untouched():
    big = "x" * (_TOOL_OUTPUT_STORAGE_CAP_BYTES + 50_000)
    assert _cap_stored_tool_output("tool", "small") == "small"
    assert _cap_stored_tool_output("user", big) == big
    assert _cap_stored_tool_output("assistant", big) == big
    assert _cap_stored_tool_output("tool", None) is None
    assert _cap_stored_tool_output("tool", 42) == 42
    # Multimodal (list) content is JSON-encoded downstream; cap must not
    # mangle the non-str value.
    parts = [{"type": "text", "text": "x" * 100}]
    assert _cap_stored_tool_output("tool", parts) is parts


def test_cap_is_utf8_safe_on_multibyte_boundaries():
    # 3-byte chars so a naive byte slice would split a codepoint.
    text = "世" * (_TOOL_OUTPUT_STORAGE_CAP_BYTES // 3 + 1000)
    capped = _cap_stored_tool_output("tool", text)
    capped.encode("utf-8")  # must not raise
    assert capped.endswith("]")


def test_append_message_caps_stored_tool_row(tmp_path):
    db = SessionDB(db_path=tmp_path / "state.db")
    db.create_session("s1", source="cli")
    big = "y" * (_TOOL_OUTPUT_STORAGE_CAP_BYTES + 100_000)
    db.append_message("s1", role="tool", content=big, tool_name="terminal")
    row = db._conn.execute(
        "SELECT content FROM messages WHERE session_id = ? ORDER BY id DESC",
        ("s1",),
    ).fetchone()
    stored_len = len(row[0].encode("utf-8"))
    assert stored_len <= _TOOL_OUTPUT_STORAGE_CAP_BYTES + 200
    assert "truncated for storage" in row[0]
    # Dialogue roles are never capped through the same path.
    db.append_message("s1", role="user", content=big)
    row = db._conn.execute(
        "SELECT content FROM messages WHERE session_id = ? AND role = 'user'",
        ("s1",),
    ).fetchone()
    assert len(row[0]) == len(big)
    db.close()


def test_append_messages_batch_caps_stored_tool_rows(tmp_path):
    db = SessionDB(db_path=tmp_path / "state.db")
    db.create_session("s1", source="cli")
    big = "z" * (_TOOL_OUTPUT_STORAGE_CAP_BYTES + 100_000)
    db.append_messages_batch(
        "s1",
        [
            {"role": "user", "content": "run"},
            {"role": "assistant", "content": "ok"},
            {"role": "tool", "content": big, "tool_name": "terminal"},
        ],
    )
    row = db._conn.execute(
        "SELECT content FROM messages WHERE session_id = ? AND role = 'tool'",
        ("s1",),
    ).fetchone()
    assert len(row[0].encode("utf-8")) <= _TOOL_OUTPUT_STORAGE_CAP_BYTES + 200
    assert "truncated for storage" in row[0]
    db.close()


# ── WAL-swap self-heal ───────────────────────────────────────────────────


def _swap_wal_sidecars(db: SessionDB, db_path) -> None:
    """Reproduce the incident's filesystem state: -wal/-shm are replaced.

    Checkpoint first so the main file is self-sufficient, then unlink the
    sidecars and let a sibling connection recreate fresh ones — the same
    end state SQLite's WAL reset leaves a long-lived process on.
    """
    db._conn.execute("PRAGMA wal_checkpoint(PASSIVE)")
    os.unlink(str(db_path) + "-wal")
    os.unlink(str(db_path) + "-shm")
    sibling = sqlite3.connect(str(db_path))
    sibling.execute("CREATE TABLE IF NOT EXISTS _swap_probe (k)")
    sibling.commit()
    sibling.close()


def test_wal_identity_changed_detects_sidecar_replacement(tmp_path):
    db_path = tmp_path / "state.db"
    db = SessionDB(db_path=db_path)
    db.create_session("s1", source="cli")
    recorded = db._wal_identity_at_connect
    # Local-filesystem test env: WAL applies, so an identity is recorded.
    # (DELETE-mode installs intentionally never trigger the self-heal.)
    assert recorded is not None
    assert db._wal_identity_changed() is False

    _swap_wal_sidecars(db, db_path)

    assert db._wal_identity_changed() is True
    assert _wal_sidecar_identity(db_path) != recorded
    db.close()


def test_reconnect_after_wal_swap_restores_writes_one_shot(tmp_path):
    db_path = tmp_path / "state.db"
    db = SessionDB(db_path=db_path)
    db.create_session("s1", source="cli")
    _swap_wal_sidecars(db, db_path)

    assert db._reconnect_after_wal_swap() is True
    # Reattached: the write path works against the CURRENT sidecars.
    db.append_message("s1", role="user", content="after swap")
    count = db._conn.execute(
        "SELECT COUNT(*) FROM messages WHERE session_id = ?", ("s1",)
    ).fetchone()[0]
    assert count == 1
    # One-shot: a second invocation refuses rather than looping.
    assert db._reconnect_after_wal_swap() is False
    db.close()


class _PoisonedBeginConnection(sqlite3.Connection):
    """Raises the incident's malformed error on BEGIN IMMEDIATE, once.

    ``sqlite3.Connection.execute`` is a C-level slot, so injection goes
    through a factory subclass (same pattern as test_hermes_state_wal_fallback).
    """

    fail_begins: int = 1

    def execute(self, sql, *args, **kwargs):  # type: ignore[override]
        if sql.strip().upper().startswith("BEGIN") and type(self).fail_begins > 0:
            type(self).fail_begins -= 1
            raise sqlite3.DatabaseError("database disk image is malformed")
        return super().execute(sql, *args, **kwargs)


def test_execute_write_selfheals_when_wal_swapped_under_poisoned_begin(tmp_path):
    db_path = tmp_path / "state.db"
    db = SessionDB(db_path=db_path)
    db.create_session("s1", source="cli")

    # The poison connection must hold the SAME (pre-swap) sidecar fds the
    # live one does — that is the production state: one connection, stale
    # descriptors AND a failing BEGIN. So open it BEFORE the swap, keep it
    # open through the swap, then make it the writer.
    poison = sqlite3.connect(str(db_path), factory=_PoisonedBeginConnection)
    poison.isolation_level = None
    poison.row_factory = sqlite3.Row
    _swap_wal_sidecars(db, db_path)
    db._conn = poison  # the real (also stale) connection stays open; unused

    db.append_message("s1", role="user", content="healed turn")

    assert db._walswap_reconnect_attempted is True
    assert db._wal_identity_changed() is False  # reattached to current sidecars
    row = db._conn.execute(
        "SELECT COUNT(*) FROM messages WHERE session_id = ?", ("s1",)
    ).fetchone()
    assert row[0] == 1
    # The heal must not damage the database: the old connection's close
    # (after the swap) runs its shutdown checkpoint against the current
    # files — the open-then-close order in _reopen_write_connection is
    # what keeps that harmless.
    assert db._conn.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
    db.close()


def test_execute_write_does_not_reconnect_when_sidecars_intact(tmp_path):
    """Identity gates the self-heal: intact sidecars never trigger a reconnect.

    A malformed BEGIN with the ORIGINAL sidecars in place is real on-disk
    corruption territory — the WAL-swap reconnect must not fire there (it
    would mask the error class the FTS/offline repair paths exist for).
    The write itself may land via the existing FTS fail-open degradation;
    this test pins only the gating contract.
    """
    db_path = tmp_path / "state.db"
    db = SessionDB(db_path=db_path)
    db.create_session("s1", source="cli")
    identity_before = db._wal_identity_at_connect

    db._conn.close()
    poison = sqlite3.connect(str(db_path), factory=_PoisonedBeginConnection)
    poison.isolation_level = None
    poison.row_factory = sqlite3.Row
    db._conn = poison

    db.append_message("s1", role="user", content="not a wal-swap case")

    assert db._walswap_reconnect_attempted is False
    # No reattach happened: the recorded identity is still the one from
    # the original (intact) open.
    assert db._wal_identity_at_connect == identity_before
    db.close()
