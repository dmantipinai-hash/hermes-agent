#!/usr/bin/env python3
"""desktop-pane backend for the browser_* verbs (фаза 4.1 — слияние тулов).

Один браузер у агента (план v1, проблема №9): в desktop-сессии, где живёт
мост к панели (``preview.act.request`` — тот же транспорт v2 BrowserHost,
тот же, что у annotate_preview), глаголы ``browser_*`` исполняются в панели
приложения; вне десктопа — прежние backend'ы (agent-browser CLI / облака)
без изменений. Этот модуль — резолвер backend'а и адаптер контрактов:
v2-ответ (verdict/path/events_since_last) переводится в форму browser_*,
не теряя вердиктов 4.0 (handoff / awaiting_confirmation приходят модели
как есть — success=False + reason/note).

Правила резолва (ТЗ «коррекция курса» 15.10 + план слияния):

- мост есть → navigate идёт в панель (auto); моста нет → headless. Кроны
  и чужие профили моста не имеют по построению — их агенты собираются без
  desktop-колбэков (``cron/scheduler.py`` строит AIAgent напрямую), так
  что отдельной проверки не нужно.
- ``backend='pane'|'headless'`` на browser_navigate залипает на задачу:
  явное слово агента/человека сильнее авто-детекта. Явный 'pane' без
  моста — честный отказ, НЕ тихий headless-фолбэк: молчаливое раздвоение
  браузера — тот самый баг, который фаза чинит.
- глаголы после navigate следуют липкому выбору задачи: пока задача не
  navigated в панель, click/snapshot идут прежним путём (совместимость).

Мост — блокирующий колбэк (45 c budget в tui_gateway), как у
панельный мост annotate_preview: тот же контракт, тот же actionId-паттерн идемпотентности.
"""

import json
import logging
import time
import uuid
from typing import Any, Callable, Dict, Optional

from tools import desktop_ui

logger = logging.getLogger(__name__)

# Липкий выбор backend'а на задачу: task_id -> 'pane' | 'headless'.
# Ставит browser_navigate (явный параметр или авто-детект моста).
_BACKEND_BY_TASK: Dict[str, str] = {}

VALID_BACKENDS = ("auto", "pane", "headless")

# Предел браузерных вкладок панели (решение Димы 28.11): каждая вкладка —
# отдельный процесс Chromium; Mac mini ограничен по железу. Зеркален
# MAX_BROWSER_TABS в apps/desktop/src/store/preview.ts.
MAX_BROWSER_TABS = 7

# Сколько ждать, что панель поднимет страницу (e2e ждёт guestReady до 20 c;
# запас на холодный старт вебвью). Поллинг инвентарём — тем же мостом.
NAV_PANE_TIMEOUT_S = 30.0
NAV_POLL_INTERVAL_S = 1.2

# Ответы, означающие «панель ещё едет» (регистрация гостя / холодный старт) —
# навигация поллит до таймаута; всё остальное (handoff, takeover, диалог)
# терминально и возвращается сразу.
# «tab closed» — панель пересоздаёт вкладку (ре-регистрация по dom-ready):
# честно подождать нового гостя, а не рапортовать о смерти вкладки (баг
# Локи 17.10 — реальная навигация больше вкладку не убивает, но другие
# пути пересоздания остались).
_RETRYABLE_PANE_ERRORS = (
    "no preview tab", "preview tab is not open", "tab closed", "timed out",
    # Блокер Б1 (прогон 6): гонка монтажа новой вкладки — честное «not mounted
    # yet» от main ДО создания гостя; опрос готовности обязан ЖДАТЬ, а не падать.
    "not mounted yet", "no live pane",
    # Прогон 3 Локи (28.11, П1): вкладка ещё монтируется — ждать и повторять.
    # «is gone» (закрыта человеком/агентом) сюда НЕ входит: терминально.
    "is mounting",
)

# Прогон 3 Локи (П1): вкладки нет — ретраить бессмысленно, звать browser_tabs.
_TERMINAL_PANE_ERRORS = ("is gone",)


def _pane_answer_retryable(answer: Dict[str, Any]) -> bool:
    verdict = answer.get("verdict")
    if verdict in ("done", "handoff", "awaiting_confirmation"):
        return False
    error = str(answer.get("error") or "")
    if any(marker in error for marker in _TERMINAL_PANE_ERRORS):
        return False
    if verdict == "failed" and not any(marker in error for marker in _RETRYABLE_PANE_ERRORS):
        return False
    return True


def normalize_backend(value: Optional[str]) -> Optional[str]:
    """'pane'/'headless'/'auto' → каноничное значение; мусор → None."""
    if not isinstance(value, str):
        return None
    backed = value.strip().lower()
    return backed if backed in VALID_BACKENDS else None


def resolve_navigate_backend(
    task_id: str, bridge: Optional[Callable], override: Optional[str] = None
) -> str:
    """Выбор backend'а для browser_navigate + залипание на задачу.

    Порядок силы: явный override > липкий выбор задачи > авто (мост жив →
    pane). Возвращает 'pane' | 'headless' и ЗАПОМИНАЕТ выбор — остальные
    глаголы задачи следуют ему.
    """
    effective_override = normalize_backend(override)

    if effective_override == "pane":
        backend = "pane"
    elif effective_override == "headless":
        backend = "headless"
    else:
        backend = _BACKEND_BY_TASK.get(task_id) or ("pane" if bridge else "headless")

    _BACKEND_BY_TASK[task_id] = backend
    return backend


def pane_selected(task_id: str, bridge: Optional[Callable]) -> bool:
    """Идёт ли задача в панель СЕЙЧАС (для глаголов после navigate).

    Липкий выбор должен ещё и иметь живой мост: мост исчез (окно закрыли)
    — честный отказ ниже, а не молчаливый уход в CLI.
    """
    return bool(bridge) and _BACKEND_BY_TASK.get(task_id) == "pane"


def _pane_error(message: str, **extra: Any) -> str:
    return json.dumps({"success": False, "backend": "desktop-pane", "error": message, **extra}, ensure_ascii=False)


def pane_act(action: str, bridge: Callable, **fields: Any) -> Dict[str, Any]:
    """Один глагол в панель через мост; ответ v2 — dict'ом.

    Бюджет и очередь — в main (BrowserHost); здесь только payload. Ключи
    поля — контракт рендерерного реле (gateway-event.ts): action/ref/
    selector/text/key/submit/to/amount/max/confirmed/engine/full/probe.
    """
    payload: Dict[str, Any] = {"actionId": f"pane_{uuid.uuid4().hex[:12]}", "action": action}
    payload.update({k: v for k, v in fields.items() if v is not None})

    try:
        raw = bridge(payload)
    except Exception as exc:  # мост кинул — значит окно отвечать не может
        logger.debug("pane_act: bridge threw for %s: %s", action, exc)
        return {"success": False, "backend": "desktop-pane", "error": f"desktop bridge failed: {exc}"}

    if not raw:
        return {
            "success": False,
            "backend": "desktop-pane",
            "error": "The desktop pane did not answer in time — the window may be busy or closed.",
        }

    if isinstance(raw, dict):
        return raw

    try:
        parsed = json.loads(raw)
    except (TypeError, ValueError):
        return {"success": False, "backend": "desktop-pane", "error": f"unexpected pane answer: {str(raw)[:200]}"}

    return parsed if isinstance(parsed, dict) else {"success": False, "backend": "desktop-pane", "error": str(parsed)[:200]}


def pane_tab_field(tab_id: Optional[str]) -> Dict[str, Any]:
    """tabId-поле моста для действия в конкретной вкладке (фаза 5.2-3).

    Пустой id → пустой dict (цель — активная вкладка панели, прежняя
    семантика). Реле читает payload.tabId и передаёт в main отдельным
    аргументом act.
    """
    return {"tabId": tab_id} if tab_id else {}


def pane_navigate(url: str, bridge: Callable, label: str = "", new_tab: bool = False) -> str:
    """browser_navigate на desktop-бэкенде: открыть страницу в панели.

    Панель открывает ``preview.open`` (тот же механизм, что open_preview —
    единый реестр вкладок), затем инвентарь опрашивает до готовности:
    ответ содержит url/title/snapshot в контракте browser_navigate.

    Фаза 5.2-3 (вкладки): ``new_tab=True`` открывает ВТОРУЮ браузерную
    вкладку с явным id (``url:t<uid6>``) — панель переезжает на неё, кроме
    чужого руля (тогда вкладка фоновая, покажет browser_tab_focus). Опрос
    готовности в этом случае идёт с ЯВНЫМ tabId: активная вкладка панели —
    не обязательно наша. Ответ несёт ``tab_id``.
    """
    if not desktop_ui.available():
        return _pane_error(
            "backend 'pane' was chosen, but this session has no desktop pane "
            "(open the Hermes desktop app or use backend='headless')."
        )

    tab_id = ""
    open_payload: Dict[str, Any] = {"url": url, "label": label}

    if new_tab:
        # Предел вкладок (решение Димы 28.11: 7 — процессы Chromium, Mac mini).
        # Проверяем ДО preview.open: вкладка-сирота не создаётся, отказ честный
        # и мгновенный, с инструкцией. Считаем url-гостей реестра (url:...),
        # sender-псевдовкладки не в счёт.
        try:
            tabs_answer = pane_act("tabs", bridge)
            live = tabs_answer.get("tabs") if isinstance(tabs_answer, dict) else None
            url_tabs = [
                t for t in (live or [])
                if isinstance(t, dict) and str(t.get("tabId") or "").startswith("url:")
            ]
        except Exception:
            url_tabs = []

        if len(url_tabs) >= MAX_BROWSER_TABS:
            return _pane_error(
                f"browser tab limit reached ({MAX_BROWSER_TABS} tabs — memory); "
                "close one first: browser_tabs -> browser_tab_close(<id>)",
            )

        tab_id = f"url:t{uuid.uuid4().hex[:6]}"
        open_payload.update({"newTab": True, "tabId": tab_id})

    try:
        emitted = desktop_ui.emit("preview.open", open_payload)
    except Exception as exc:
        return _pane_error(f"failed to open the preview pane: {exc}")

    if not emitted:
        return _pane_error("the desktop pane did not accept the page.")

    deadline = time.monotonic() + NAV_PANE_TIMEOUT_S
    last: Dict[str, Any] = {}
    terminal: Optional[Dict[str, Any]] = None
    # Свежесть снимка (хвост D1, Локи 17.10): сразу после смены адреса
    # location.href уже новый, а AX-дерево ещё старое — ответ приходит
    # СМЕШАННЫЙ (url новой страницы + тело прежней), и клик по таким рефам
    # ушёл бы в прошлое. Ждём ДВА успешных инвентаря подряд с одним url:
    # редирект-цепочки (/cart → /my/cart) тоже досматриваются до оседания.
    last_success: Optional[Dict[str, Any]] = None
    stable_url: Optional[str] = None
    stable_count = 0

    while time.monotonic() < deadline:
        # Рывок 5.1.1 (приёмка Локи, прогон 2): каждое чтение — пробное. Все
        # они полные и не двигают базу дельты: прежде второе чтение
        # возвращало модели ПУСТУЮ дельту на устоявшейся странице (Заглавная
        # Википедии, главная Ozon, корзина — 0 интерактивных элементов), а
        # первый, полный снимок модель не видела вовсе.
        answer = pane_act("elements", bridge, probe=True, **pane_tab_field(tab_id))
        last = answer

        if answer.get("success") or answer.get("verdict") == "done":
            answer_url = str(_field(answer, "url") or "")

            if answer_url and answer_url == stable_url:
                stable_count += 1
            else:
                stable_url = answer_url or None
                stable_count = 1
            last_success = answer

            if stable_count >= 2:
                adapted = _adapt_snapshot_like(answer)

                if tab_id:
                    adapted["tab_id"] = tab_id

                return json.dumps(adapted, ensure_ascii=False)
        elif not _pane_answer_retryable(answer):
            # handoff / takeover / диалог — приговор 4.0, ждать смысла нет.
            terminal = answer
            break

        time.sleep(NAV_POLL_INTERVAL_S)

    if terminal is not None:
        adapted = _adapt_action(terminal)
        adapted.setdefault("url", url)
        return json.dumps(adapted, ensure_ascii=False)

    if last_success is not None:
        # Не осел за бюджет (тяжёлая страница/долгий редирект) — честный
        # поздний снимок с пометкой лучше молчаливого таймаута.
        adapted = _adapt_snapshot_like(last_success)
        adapted["note"] = (
            "the page kept navigating past the settle budget — the snapshot is the latest stable read; "
            "call browser_snapshot again before acting on refs"
        )

        if tab_id:
            adapted["tab_id"] = tab_id

        return json.dumps(adapted, ensure_ascii=False)

    return _pane_error(
        "the pane did not finish loading the page in time",
        detail=str(last.get("error") or last.get("note") or "")[:200],
    )


def _field(answer: Dict[str, Any], key: str) -> Any:
    """Поле глагола из ответа v2.

    CDP-глагол разворачивает свой результат на ВЕРХНИЙ уровень ответа
    (wrapCdp: ``{...result, v, verdict, ...}``) — так шлёт прод. Вложенный
    ``result`` — прежняя форма; при расхождении верхний уровень свежее.
    До рывка 5.1.1 адаптер читал только ``result`` — ``element_count``
    был всегда 0, что бы ни снимала панель.
    """
    result = answer.get("result") if isinstance(answer.get("result"), dict) else {}

    return answer[key] if answer.get(key) is not None else result.get(key)


def _adapt_snapshot_like(answer: Dict[str, Any]) -> Dict[str, Any]:
    """elements-ответ v2 → форма browser_navigate / browser_snapshot."""
    snapshot = _field(answer, "snapshot") or ""
    elements = _field(answer, "elements") or []
    response: Dict[str, Any] = {
        "success": True,
        "backend": "desktop-pane",
        "url": _field(answer, "url"),
        "title": _field(answer, "title"),
        "snapshot": snapshot,
        "element_count": len(elements) if isinstance(elements, list) else 0,
    }

    # Фаза 5.0: челлендж человека в снимке и недогруженность SPA едут
    # моделью как есть — по ним она выбирает handoff/wait_for, не повтор.
    for flag in ("challenge", "still_loading"):
        if _field(answer, flag):
            response[flag] = True

    # Фаза 5.1: дельта — счётчик неизменных и список исчезнувших.
    for key in ("delta_unchanged", "gone", "note", "truncated"):
        value = _field(answer, key)
        if value is not None:
            response[key] = value

    return response


def _adapt_action(answer: Dict[str, Any]) -> Dict[str, Any]:
    """Глагольный ответ v2 → форма browser_* (dict; звонящий серализует).

    Вердикты 4.0 едут без потерь: handoff/awaiting_confirmation —
    success=False + verdict/reason/note (модель читает их и действует по
    ТЗ); uncertain — success=False с тем же вердиктом.
    """
    verdict = answer.get("verdict", "failed")
    response: Dict[str, Any] = {
        "success": verdict == "done",
        "backend": "desktop-pane",
        "verdict": verdict,
    }

    # Рывок 5.1.1: элементы едут на верхнем уровне ответа (см. _field) —
    # раньше element_count у глаголов не было вовсе, у снимков — всегда 0.
    elements = _field(answer, "elements")
    for key in ("url", "title", "snapshot", "truncated", "waited_ms", "still_loading", "challenge", "delta_unchanged", "gone", "note", "tab_id"):
        value = _field(answer, key)
        if value is not None:
            response[key] = value

    if isinstance(elements, list):
        response["element_count"] = len(elements)

    for key in ("acted", "note", "reason", "error"):
        if answer.get(key) is not None:
            response[key] = answer[key]

    events = answer.get("events_since_last")

    if events:
        response["events"] = events

    return response


def pane_tabs(bridge: Callable) -> str:
    """browser_tabs (фаза 5.2-3): список вкладок из реестра main.

    Ответ: tabs[{id, url, title, owner, attached}] — гость = панельная
    вкладка; url/title у живых гостей, owner — руль (agent/user/paused).
    Работает и когда вкладок нет (пустой список — валидный ответ).
    """
    answer = pane_act("tabs", bridge)
    tabs = answer.get("tabs") if isinstance(answer, dict) else None

    if not isinstance(tabs, list):
        adapted = _adapt_action(answer)

        if not adapted.get("success"):
            return json.dumps(adapted, ensure_ascii=False)
        # done без списка (не должно случиться) — честный пустой ответ.
        tabs = []

    normalized = []

    for item in tabs:
        if not isinstance(item, dict):
            continue
        last_event = item.get("last_event") if isinstance(item.get("last_event"), dict) else None
        normalized.append({
            "id": str(item.get("tabId") or item.get("id") or ""),
            "url": item.get("url") or "",
            "title": item.get("title") or "",
            "owner": item.get("owner") or "",
            "attached": bool(item.get("attached")),
            # Прогон 3 Локи (П2): последняя активность вкладки — виден дрейф
            # руля и живость одним вызовом browser_tabs.
            "last_event": {
                "kind": str(last_event.get("kind") or "") if last_event else "",
                "age_s": int(last_event.get("age_s") or 0) if last_event else None,
            } if last_event else None,
        })

    return json.dumps({"success": True, "backend": "desktop-pane", "tabs": normalized}, ensure_ascii=False)


def pane_tab_focus(bridge: Callable, tab_id: str) -> str:
    """browser_tab_focus (фаза 5.2-3): показать вкладку человеку в панели.

    Показ, не ввод: страницу не трогает, при чужом руле разрешён. Панель
    переезжает на вкладку (событие main→окно).
    """
    answer = pane_act("tab_focus", bridge, **pane_tab_field(tab_id))
    return json.dumps(_adapt_action(answer), ensure_ascii=False)


def pane_tab_close(bridge: Callable, tab_id: str) -> str:
    """browser_tab_close (фаза 5.2-3): закрыть вкладку панели.

    Гость вычищается из реестра main, панель закрывает свою вкладку.
    Закрытие последней — панель пустеет (не ошибка; открыть снова —
    browser_navigate).
    """
    answer = pane_act("tab_close", bridge, **pane_tab_field(tab_id))
    return json.dumps(_adapt_action(answer), ensure_ascii=False)


def pane_snapshot(bridge: Callable, full: bool = False, tabId: Optional[str] = None) -> str:
    """browser_snapshot → инвентарь панели (AX-снимок в том же формате).

    tabId (фаза 5.2-3): снимок конкретной вкладки; None — активная панель.
    """
    # full=True: полный снимок — с текстом узлов (StaticText/paragraph, как
    # полный snapshot headless CLI) и капом рефов 1000. Коденрок-фидбек 20.10:
    # раньше full только поднимал кап — текст карточек не приезжал вовсе.
    fields: Dict[str, Any] = {"max": 1000, "full": True} if full else {}
    fields.update(pane_tab_field(tabId))
    answer = pane_act("elements", bridge, **fields)
    verdict = answer.get("verdict")

    if verdict in ("handoff", "awaiting_confirmation") or not (
        answer.get("success") or verdict == "done"
    ):
        return json.dumps(_adapt_action(answer), ensure_ascii=False)

    return json.dumps(_adapt_snapshot_like(answer), ensure_ascii=False)


def pane_eval(expression: str, bridge: Callable, tabId: Optional[str] = None) -> Dict[str, Any]:
    """browser_console(expression=…) → eval в панели (main world, CDP).

    Коденрок-фидбек 20.10 (№2): раньше expression молча уходил в headless-CLI
    — ДРУГОЙ браузер с пустой страницей; symptom «document.body.innerText
    пуст» читался как изолированный мир. Возвращаем dict в форме
    browser_console-eval; редакцию/сериализацию делает вызывающий (там живёт
    _redact_browser_output).
    """
    answer = pane_act("eval", bridge, text=expression, **pane_tab_field(tabId))

    if answer.get("verdict") != "done":
        return _adapt_action(answer)

    raw = answer.get("eval_result")
    # Контракт headless: строка, парсящаяся как JSON, → структура.
    parsed: Any = raw
    if isinstance(raw, str):
        try:
            parsed = json.loads(raw)
        except (json.JSONDecodeError, ValueError):
            pass

    return {
        "success": True,
        "backend": "desktop-pane",
        "result": parsed,
        "result_type": type(parsed).__name__,
    }


def pane_console(clear: bool, bridge: Callable, tabId: Optional[str] = None) -> Dict[str, Any]:
    """browser_console() без expression → буфер консоли вкладки панели.

    Копится main'ом из Runtime.consoleAPICalled/exceptionThrown. Форма — как у
    headless-пути; редакцию текстов делает вызывающий.
    """
    answer = pane_act("console", bridge, **({"clear": True} if clear else {}), **pane_tab_field(tabId))

    if answer.get("verdict") != "done":
        return _adapt_action(answer)

    entries = answer.get("console_messages") or []
    errors = answer.get("js_errors") or []

    return {
        "success": True,
        "backend": "desktop-pane",
        "console_messages": [
            {"type": str(e.get("type", "log")), "text": str(e.get("text", "")), "source": "console"}
            for e in entries
        ],
        "js_errors": [
            {"message": str(e.get("text", "")), "source": "exception"} for e in errors
        ],
        "total_messages": len(entries),
        "total_errors": len(errors),
    }


def pane_screenshot(path, bridge: Callable, full: bool = True, tabId: Optional[str] = None) -> Dict[str, Any]:
    """browser_vision → скриншот панели (CDP Page.captureScreenshot в main).

    Коденрок-фидбек 20.10 (№1): раньше vision скриншотил headless-браузер с
    пустой страницей — «чёрный прямоугольник» при формальном успехе. Кадр
    пишется в ``path`` (каталог вызывающего); форма ответа — как у
    _run_browser_command("screenshot"), чтобы хвост browser_vision был общим.
    Фолбэка в headless НЕТ: молчаливый скриншот чужой страницы — тот класс
    бага, который чиним.
    """
    answer = pane_act("screenshot", bridge, **({"full": True} if full else {}), **pane_tab_field(tabId))
    b64 = answer.get("screenshot_b64")

    if answer.get("verdict") != "done" or not isinstance(b64, str) or not b64:
        return {
            "success": False,
            "error": str(
                answer.get("error")
                or "the desktop pane returned no frame — is the browser pane visible?"
            ),
        }

    import base64

    try:
        path.write_bytes(base64.b64decode(b64))
    except Exception as exc:  # декодирование/диск — честный отказ
        return {"success": False, "error": f"failed to save the pane screenshot: {exc}"}

    return {"success": True, "data": {"path": str(path)}, "backend": "desktop-pane"}


def pane_verb(
    action: str,
    bridge: Callable,
    extra_keys: Optional[Dict[str, Any]] = None,
    ok_fields: Optional[Dict[str, Any]] = None,
) -> str:
    """Клик/тайп/press/scroll/history → мост, ответ — формой browser_*.

    ``ok_fields`` — verb-специфичные ключи успеха (clicked/typed/…),
    вписываются только при done-вердикте, как у CLI-глаголов.
    """
    answer = pane_act(action, bridge, **(extra_keys or {}))
    adapted = _adapt_action(answer)

    if ok_fields and adapted["success"]:
        adapted.update({k: v for k, v in ok_fields.items() if k not in adapted})

    return json.dumps(adapted, ensure_ascii=False)
