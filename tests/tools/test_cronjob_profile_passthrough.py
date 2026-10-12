"""Regression: registry-лямбда cronjob теряла profile/attach_to_session (ТЗ 12.10).

Схема инструмента объявляла параметры, функция cronjob() их принимала,
ядро хранило — но лямбда-мост registry.register(...) вручную перечисляла
аргументы и НЕ передавала profile и attach_to_session: джоба создавалась
успешной, но без профиля, и исполнялась бы под дефолтным. Тихий дрейф
слоёв schema↔handler. Тесты идут через registry.dispatch — ровно тот
путь, на котором аргументы терялись.
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

import tools.cronjob_tools  # noqa: F401 — импорт регистрирует инструмент в registry


@pytest.fixture()
def cron_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    home = tmp_path / ".hermes"
    home.mkdir()
    (home / "profiles" / "gerd").mkdir(parents=True)
    monkeypatch.setenv("HERMES_HOME", str(home))
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    monkeypatch.setattr("cron.jobs.CRON_DIR", tmp_path / "cron")
    monkeypatch.setattr("cron.jobs.JOBS_FILE", tmp_path / "cron" / "jobs.json")
    monkeypatch.setattr("cron.jobs.OUTPUT_DIR", tmp_path / "cron" / "output")
    return home


def _dispatch(args: dict) -> dict:
    from tools.registry import registry

    return json.loads(registry.dispatch("cronjob", args))


def test_create_with_nonexistent_profile_fails_loud(cron_env):
    """Дрейф воспроизводился именно так: несуществующий профиль молча
    давал success. С фиксом валидация в ядре обязана отработать."""
    out = _dispatch({
        "action": "create",
        "prompt": "тест",
        "schedule": "every 1h",
        "name": "drift-probe",
        "profile": "nosuchprofile123",
    })
    assert out.get("success") is False, out


def test_create_with_profile_stored(cron_env):
    from cron.jobs import get_job

    out = _dispatch({
        "action": "create",
        "prompt": "тест",
        "schedule": "every 1h",
        "name": "gerd-job",
        "profile": "gerd",
    })
    assert out.get("success") is True, out
    job = get_job(out["job_id"])
    assert job is not None
    assert job.get("profile") == "gerd"


def test_create_with_attach_to_session_stored(cron_env):
    from cron.jobs import get_job

    out = _dispatch({
        "action": "create",
        "prompt": "тест",
        "schedule": "every 1h",
        "name": "attach-job",
        "attach_to_session": True,
    })
    assert out.get("success") is True, out
    job = get_job(out["job_id"])
    assert job is not None
    assert job.get("attach_to_session") is True


def test_update_profile_through_registry(cron_env):
    from cron.jobs import get_job

    created = _dispatch({
        "action": "create", "prompt": "тест", "schedule": "every 1h",
        "name": "to-update",
    })
    job_id = created["job_id"]

    out = _dispatch({
        "action": "update", "job_id": job_id, "profile": "gerd",
    })
    assert out.get("success") is True, out
    assert get_job(job_id).get("profile") == "gerd"


def test_update_nonexistent_profile_fails(cron_env):
    created = _dispatch({
        "action": "create", "prompt": "тест", "schedule": "every 1h",
        "name": "keep-clean",
    })
    job_id = created["job_id"]

    out = _dispatch({
        "action": "update", "job_id": job_id, "profile": "nosuchprofile123",
    })
    assert out.get("success") is False, out
