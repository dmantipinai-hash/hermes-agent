"""
Tests for the Telegram long-reply file handoff
(``plugins/platforms/telegram`` extra keys ``reply_as_file`` /
``reply_as_file_threshold`` — fork-derived port of #153476).

Behavior contract:

- A reply that needs more than ``reply_as_file_threshold`` messages delivers
  the first ``reply_as_file_threshold`` chunks as chat text plus the COMPLETE
  answer as one ``reply-<id>.md`` attachment (raw agent markdown, so the file
  reads standalone) — nothing cut off.
- An upload that fails or is refused delivers the remaining chunks as
  ordinary messages: exactly as many messages as with the handoff disabled,
  so no text is lost and no chat notice is posted for the failed file.
- A reply that fits the threshold keeps the ordinary all-chunks path.

Note: python-telegram-bot may not be installed in the test environment.
We mock the telegram module at import time to avoid collection errors
(same pattern as test_telegram_documents.py).
"""

import re
import sys
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest

from gateway.config import PlatformConfig

# ---------------------------------------------------------------------------
# Mock the telegram package if it's not installed
# ---------------------------------------------------------------------------


def _ensure_telegram_mock():
    """Install mock telegram modules so TelegramAdapter can be imported."""
    if "telegram" in sys.modules and hasattr(sys.modules["telegram"], "__file__"):
        # Real library is installed — no mocking needed.
        return

    import unittest.mock as _um

    telegram_mod = _um.MagicMock()
    telegram_mod.ext.ContextTypes.DEFAULT_TYPE = type(None)
    telegram_mod.constants.ParseMode.MARKDOWN_V2 = "MarkdownV2"
    telegram_mod.constants.ChatType.GROUP = "group"
    telegram_mod.constants.ChatType.SUPERGROUP = "supergroup"
    telegram_mod.constants.ChatType.CHANNEL = "channel"
    telegram_mod.constants.ChatType.PRIVATE = "private"

    for name in ("telegram", "telegram.ext", "telegram.constants", "telegram.request"):
        sys.modules.setdefault(name, telegram_mod)


_ensure_telegram_mock()

# Now we can safely import
from plugins.platforms.telegram.adapter import TelegramAdapter  # noqa: E402


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _make_bot():
    bot = MagicMock()
    bot.send_message = AsyncMock(return_value=SimpleNamespace(message_id=1))
    bot.send_document = AsyncMock(return_value=SimpleNamespace(message_id=99))
    bot.send_chat_action = AsyncMock()
    return bot


def _make_adapter(extra=None):
    config = PlatformConfig(
        enabled=True,
        token="fake-token",
        **({"extra": extra} if extra else {}),
    )
    adapter = TelegramAdapter(config)
    adapter._bot = _make_bot()
    return adapter


def _long_reply(lines: int = 80) -> str:
    """A reply whose MarkdownV2 form needs well over the default threshold
    (3) of MAX_MESSAGE_LENGTH (4096 UTF-16 units) chunks."""
    return "\n".join(f"{i:04d} " + "x" * 200 for i in range(lines))


# ---------------------------------------------------------------------------
# Long reply → head chunks + one .md attachment
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_long_reply_is_head_chunks_plus_one_file():
    adapter = _make_adapter()
    content = _long_reply(80)
    uploaded = {}

    async def _capture_document(**kwargs):
        # The file is open while the bot call runs — read it out here.
        uploaded["name"] = kwargs.get("filename")
        uploaded["caption"] = kwargs.get("caption")
        uploaded["bytes"] = kwargs["document"].read()
        # How many head chunks were already delivered as chat text.
        uploaded["head_so_far"] = adapter._bot.send_message.await_count
        return SimpleNamespace(message_id=9927)

    adapter._bot.send_document = AsyncMock(side_effect=_capture_document)

    result = await adapter.send("12345", content, metadata={"notify": True})

    assert result.success is True
    # Head = the threshold (default 3) chunks as chat text, then ONE file
    # instead of the remaining chunks.
    assert adapter._bot.send_message.await_count == 3
    assert adapter._bot.send_document.await_count == 1
    assert uploaded["head_so_far"] == 3
    # The file carries the COMPLETE raw agent markdown (not the MarkdownV2
    # escape), so it reads standalone.
    assert uploaded["bytes"].decode("utf-8") == content
    assert re.fullmatch(r"reply-[0-9a-f]{8}\.md", uploaded["name"])
    # Localized caption, within Telegram's 1024-char caption cap.
    assert isinstance(uploaded["caption"], str) and uploaded["caption"].strip()
    assert len(uploaded["caption"]) <= 1024
    # The first head chunk is the start of the answer.
    first_text = adapter._bot.send_message.await_args_list[0].kwargs["text"]
    assert "0000" in first_text
    # The result carries the head's message id and the file id; the file
    # handoff is visible in raw_response.
    assert result.raw_response["sent_as_file"] is True
    assert str(9927) in result.raw_response["message_ids"]


@pytest.mark.asyncio
async def test_threshold_overridable_via_extra():
    adapter = _make_adapter(extra={"reply_as_file_threshold": 2})
    await adapter.send("12345", _long_reply(80), metadata={"notify": True})

    assert adapter._bot.send_message.await_count == 2
    assert adapter._bot.send_document.await_count == 1


# ---------------------------------------------------------------------------
# Fallback: a failed upload never loses text
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_failed_upload_falls_back_to_all_chunks():
    adapter = _make_adapter()
    content = _long_reply(80)
    adapter._bot.send_document = AsyncMock(side_effect=RuntimeError("network down"))

    result = await adapter.send("12345", content, metadata={"notify": True})

    assert result.success is True
    assert result.raw_response["sent_as_file"] is False
    # The upload fell through: the reply goes out as ordinary messages —
    # exactly as many as with the handoff disabled, so no text is lost
    # and no chat notice is posted for the failed file.
    fallback_count = adapter._bot.send_message.await_count
    assert fallback_count > 3  # a long reply, all chunks delivered

    disabled = _make_adapter(extra={"reply_as_file": False})
    off_result = await disabled.send(
        "12345", content, metadata={"notify": True}
    )

    assert off_result.success is True
    assert disabled._bot.send_document.await_count == 0
    assert fallback_count == disabled._bot.send_message.await_count


# ---------------------------------------------------------------------------
# Short replies and the opt-out keep the ordinary path
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_short_reply_never_files():
    adapter = _make_adapter()
    content = "Короткий ответ.\n" * 30  # a single chunk

    result = await adapter.send("12345", content, metadata={"notify": True})

    assert result.success is True
    assert result.raw_response["sent_as_file"] is False
    adapter._bot.send_document.assert_not_awaited()
    assert adapter._bot.send_message.await_count == 1


@pytest.mark.asyncio
async def test_disabled_via_extra_never_files():
    adapter = _make_adapter(extra={"reply_as_file": False})
    result = await adapter.send(
        "12345", _long_reply(80), metadata={"notify": True}
    )

    assert result.success is True
    assert result.raw_response["sent_as_file"] is False
    # Rollback path: every chunk is delivered as chat text, as before.
    adapter._bot.send_document.assert_not_awaited()
    assert adapter._bot.send_message.await_count > 3