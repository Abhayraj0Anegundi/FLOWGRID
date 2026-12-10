"""Dispatcher heartbeat: persistence, health rules, API and loop behaviour."""

import threading
from datetime import datetime, timedelta, timezone

import pytest

from app.core.config import get_settings
from app.db.session import get_db
from app.main import app
from app.models import ServiceHeartbeat
from app.queue import dispatcher
from app.services.dispatcher_health import dispatcher_health, record_heartbeat, record_stop

NOW = datetime(2026, 1, 1, 12, 0, tzinfo=timezone.utc)
FIELDS = {"status", "detail", "last_heartbeat_at", "stale_after_seconds"}


@pytest.fixture(autouse=True)
def interval(monkeypatch):
    monkeypatch.setattr(get_settings(), "dispatcher_heartbeat_seconds", 5)


def health_at(factory, now):
    with factory() as session:
        return dispatcher_health(session, now)


def beat(factory, now=None):
    with factory() as session:
        record_heartbeat(session, now)


def stored(factory):
    with factory() as session:
        return session.query(ServiceHeartbeat).all()


def test_recent_heartbeat_is_healthy(db_session_factory):
    beat(db_session_factory, NOW)
    result = health_at(db_session_factory, NOW + timedelta(seconds=15))
    assert result.status == "healthy"
    assert result.last_heartbeat_at == NOW
    assert result.stale_after_seconds == 15


def test_stale_heartbeat_is_unhealthy(db_session_factory):
    beat(db_session_factory, NOW)
    result = health_at(db_session_factory, NOW + timedelta(seconds=16))
    assert result.status == "unhealthy"
    assert result.detail == "No heartbeat for over 15 seconds"
    assert result.last_heartbeat_at == NOW


def test_missing_heartbeat_is_unhealthy(db_session_factory):
    result = health_at(db_session_factory, NOW)
    assert result.status == "unhealthy"
    assert result.detail == "No heartbeat received yet"
    assert result.last_heartbeat_at is None


def test_heartbeat_far_in_the_future_is_not_trusted(db_session_factory):
    beat(db_session_factory, NOW + timedelta(hours=1))
    assert health_at(db_session_factory, NOW).status == "unhealthy"


def test_disabled_monitoring_is_not_monitored_even_with_a_heartbeat(db_session_factory, monkeypatch):
    beat(db_session_factory, NOW)
    monkeypatch.setattr(get_settings(), "dispatcher_heartbeat_seconds", 0)
    result = health_at(db_session_factory, NOW)
    assert result.status == "not_monitored"
    assert result.stale_after_seconds is None


def test_heartbeat_is_persisted_in_a_single_row(db_session_factory):
    beat(db_session_factory, NOW)
    beat(db_session_factory, NOW + timedelta(seconds=5))
    rows = stored(db_session_factory)
    assert len(rows) == 1
    assert rows[0].last_heartbeat_at.replace(tzinfo=timezone.utc) == NOW + timedelta(seconds=5)


def test_shutdown_is_unhealthy_at_once_and_a_new_heartbeat_recovers(db_session_factory):
    beat(db_session_factory, NOW)
    with db_session_factory() as session:
        record_stop(session, NOW)
    stopped = health_at(db_session_factory, NOW)
    assert stopped.status == "unhealthy"
    assert stopped.detail == "Dispatcher has shut down"

    beat(db_session_factory, NOW + timedelta(seconds=1))
    assert health_at(db_session_factory, NOW + timedelta(seconds=1)).status == "healthy"


def test_api_reports_healthy_with_all_fields(client, db_session_factory):
    beat(db_session_factory)
    response = client.get("/api/v1/dispatcher")
    assert response.status_code == 200
    body = response.json()
    assert set(body) == FIELDS
    assert body["status"] == "healthy"
    assert body["last_heartbeat_at"] is not None
    assert body["stale_after_seconds"] == 15


def test_api_without_a_heartbeat_is_unhealthy(client):
    body = client.get("/api/v1/dispatcher").json()
    assert set(body) == FIELDS
    assert body["status"] == "unhealthy"


def test_api_database_error_is_unhealthy_not_healthy(client):
    class BrokenSession:
        def get(self, *_args):
            raise ConnectionError("simulated database outage")

    app.dependency_overrides[get_db] = lambda: BrokenSession()
    response = client.get("/api/v1/dispatcher")
    assert response.status_code == 200
    assert response.json()["status"] == "unhealthy"
    assert response.json()["detail"] == "Heartbeat could not be read"


class FakeRedis:
    def __init__(self, reachable=True):
        self.reachable = reachable

    def ping(self):
        if not self.reachable:
            raise ConnectionError("simulated Redis outage")
        return True


class OnePass(threading.Event):
    """Let the dispatcher loop run once, then ask it to stop."""

    def __init__(self, after_pass=lambda: None):
        super().__init__()
        self.after_pass = after_pass

    def wait(self, timeout=None):
        self.after_pass()
        self.set()
        return True


def run_one_pass(monkeypatch, factory, redis_client=None, batch=lambda *_: 0):
    """Run the loop once and return the health seen while it was still running."""
    monkeypatch.setattr(dispatcher, "get_session_factory", lambda: factory)
    monkeypatch.setattr(dispatcher, "get_redis", lambda: redis_client or FakeRedis())
    monkeypatch.setattr(dispatcher, "dispatch_batch", batch)
    seen = []

    def observe():
        with factory() as session:
            seen.append(dispatcher_health(session))

    dispatcher.run_forever(OnePass(observe))
    return seen[0]


def test_running_dispatcher_is_healthy_and_stopped_one_is_not(monkeypatch, db_session_factory):
    assert run_one_pass(monkeypatch, db_session_factory).status == "healthy"
    after = health_at(db_session_factory, datetime.now(timezone.utc))
    assert after.status == "unhealthy"
    assert after.detail == "Dispatcher has shut down"


def test_old_heartbeat_does_not_vouch_for_a_starting_dispatcher(monkeypatch, db_session_factory):
    beat(db_session_factory)

    def failing_batch(*_):
        raise RuntimeError("cannot initialise")

    assert run_one_pass(monkeypatch, db_session_factory, batch=failing_batch).status == "unhealthy"


def test_no_heartbeat_when_the_dispatch_pass_fails(monkeypatch, db_session_factory):
    def failing_batch(*_):
        raise RuntimeError("database query failed")

    assert run_one_pass(monkeypatch, db_session_factory, batch=failing_batch).status == "unhealthy"
    assert stored(db_session_factory) == []


def test_no_heartbeat_when_redis_is_unreachable(monkeypatch, db_session_factory, caplog):
    result = run_one_pass(monkeypatch, db_session_factory, redis_client=FakeRedis(reachable=False))
    assert result.status == "unhealthy"
    assert "Dispatcher heartbeat failed" in caplog.text


def test_failed_heartbeat_write_is_logged_and_never_healthy(monkeypatch, db_session_factory, caplog):
    def broken_write(_session):
        raise ConnectionError("simulated write failure")

    monkeypatch.setattr(dispatcher, "record_heartbeat", broken_write)
    assert run_one_pass(monkeypatch, db_session_factory).status == "unhealthy"
    assert "Dispatcher heartbeat failed" in caplog.text


def test_disabled_monitoring_writes_nothing(monkeypatch, db_session_factory):
    monkeypatch.setattr(get_settings(), "dispatcher_heartbeat_seconds", 0)
    assert run_one_pass(monkeypatch, db_session_factory).status == "not_monitored"
    assert stored(db_session_factory) == []
