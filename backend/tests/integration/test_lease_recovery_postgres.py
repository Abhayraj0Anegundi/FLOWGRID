"""Lease recovery against stale workers, on real PostgreSQL.

A worker is "stale" when its lease expired and recovery took the task back, but
the worker is still running and later tries to save its outcome.

Uses the same isolated schemas and deliberate transaction interleaving as
test_cancellation_postgres.py, and is skipped unless TEST_POSTGRES_URL is set.
"""

import threading
from datetime import datetime, timedelta, timezone
from uuid import uuid4

import pytest
from sqlalchemy import select

from app.core.config import get_settings
from app.models import OutboxMessage, Task, TaskAttempt, Worker
from app.workers import runner
from app.workers.heartbeat import TaskHeartbeat
from test_cancellation_postgres import (
    HANG_GUARD_SECONDS,
    OUTCOME_COMMIT,
    POSTGRES_URL,
    Background,
    FakeRedis,
    blocked_or_done,
    db,  # noqa: F401 - pytest fixture
    pause_at_commit,
)

pytestmark = pytest.mark.skipif(
    not POSTGRES_URL,
    reason="set TEST_POSTGRES_URL to run PostgreSQL integration tests",
)

LEASE_ERROR = "Worker lease expired before task completion."
OUTCOMES = ["success", "failure"]


@pytest.fixture(autouse=True)
def long_timings(monkeypatch):
    # Tests expire leases and make retries due by editing rows. These values stop
    # the background heartbeat or the clock from doing either on its own.
    monkeypatch.setattr(get_settings(), "worker_heartbeat_seconds", 120)
    monkeypatch.setattr(get_settings(), "worker_lease_seconds", 3600)
    monkeypatch.setattr(get_settings(), "retry_base_seconds", 300)


class Handlers:
    """Hold each attempt inside its handler until released, then succeed or fail."""

    def __init__(self, monkeypatch, outcomes):
        self.entered = {number: threading.Event() for number in outcomes}
        self.release = {number: threading.Event() for number in outcomes}

        def execute(task_type, payload, attempt):
            self.entered[attempt].set()
            assert self.release[attempt].wait(HANG_GUARD_SECONDS)
            if outcomes[attempt] == "failure":
                raise RuntimeError(f"attempt {attempt} failed")
            return {"from_attempt": attempt}

        monkeypatch.setattr(runner, "execute_task", execute)

    def start(self, db, task_id, attempt):
        worker = Background(lambda: db.deliver(task_id))
        assert self.entered[attempt].wait(HANG_GUARD_SECONDS)
        return worker


def expire_lease(db, task_id):
    with db.factory() as session:
        session.get(Task, task_id).lease_expires_at = datetime.now(timezone.utc) - timedelta(minutes=1)
        session.commit()


def recover(db):
    with db.factory() as session:
        return runner.recover_expired_tasks(session)


def make_retry_due(db, task_id):
    with db.factory() as session:
        for row in session.scalars(select(OutboxMessage).where(OutboxMessage.task_id == task_id)):
            row.available_at = datetime.now(timezone.utc) - timedelta(minutes=1)
        session.commit()


def state(db, task_id):
    task, attempts, retries = db.snapshot(task_id)
    return {
        "status": task.status,
        "result": task.result,
        "leased": task.lease_expires_at is not None,
        "attempts": [attempt.status for attempt in attempts],
        "retries": len(retries),
    }


def history(attempt):
    return attempt.status, attempt.completed_at, attempt.error_message


# --- Recovery locks the task before the stale worker does ---


@pytest.mark.parametrize("outcome", OUTCOMES)
def test_stale_outcome_waiting_on_recovery_is_discarded(db, monkeypatch, outcome):
    task_id = db.add_task()
    handlers = Handlers(monkeypatch, {1: outcome})
    worker = handlers.start(db, task_id, 1)
    expire_lease(db, task_id)
    seen = {}

    with db.factory() as session:

        def action(real_commit):
            # Recovery holds the lock. Now let the worker try to save its outcome.
            handlers.release[1].set()
            seen["worker_was"] = blocked_or_done(db, worker)
            real_commit()

        pause_at_commit(session, 1, action)
        assert runner.recover_expired_tasks(session) == 1

    assert worker.join() is False
    assert seen["worker_was"] == "blocked"
    assert state(db, task_id) == {
        "status": "RETRYING", "result": None, "leased": False, "attempts": ["FAILED"], "retries": 1,
    }
    _, [attempt], [retry] = db.snapshot(task_id)
    assert attempt.error_message == LEASE_ERROR
    assert retry.published_at is None


@pytest.mark.parametrize("outcome", OUTCOMES)
def test_stale_outcome_after_recovery_committed_is_discarded(db, monkeypatch, outcome):
    task_id = db.add_task()
    handlers = Handlers(monkeypatch, {1: outcome})
    worker = handlers.start(db, task_id, 1)
    expire_lease(db, task_id)
    assert recover(db) == 1
    _, [recovered], [retry] = db.snapshot(task_id)

    handlers.release[1].set()
    assert worker.join() is False

    assert state(db, task_id) == {
        "status": "RETRYING", "result": None, "leased": False, "attempts": ["FAILED"], "retries": 1,
    }
    _, [attempt], [retry_after] = db.snapshot(task_id)
    assert history(attempt) == history(recovered)
    assert retry_after.available_at == retry.available_at


# --- The worker locks the task before recovery does ---


@pytest.mark.parametrize("flush_first", [False, True], ids=["before-update-sent", "after-update-sent"])
@pytest.mark.parametrize("outcome", OUTCOMES)
def test_outcome_that_locks_first_is_not_recovered(db, monkeypatch, outcome, flush_first):
    task_id = db.add_task()

    def execute(*args):
        expire_lease(db, task_id)
        if outcome == "failure":
            raise RuntimeError("handler failed")
        return {"ok": True}

    monkeypatch.setattr(runner, "execute_task", execute)
    seen = {}

    with db.factory() as session:

        def action(real_commit):
            if flush_first:
                session.flush()
            recovery = Background(lambda: recover(db))
            seen["recovery_was"] = blocked_or_done(db, recovery)
            seen["recovery"] = recovery
            real_commit()

        pause_at_commit(session, OUTCOME_COMMIT, action)
        runner.process_message(session, FakeRedis(), "pg-worker", "1-0", {"task_id": str(task_id)})

    assert seen["recovery_was"] == "blocked"
    assert seen["recovery"].join() == 0
    if outcome == "success":
        assert state(db, task_id) == {
            "status": "COMPLETED", "result": {"ok": True}, "leased": False,
            "attempts": ["COMPLETED"], "retries": 0,
        }
    else:
        assert state(db, task_id) == {
            "status": "RETRYING", "result": None, "leased": False, "attempts": ["FAILED"], "retries": 1,
        }


# --- Heartbeat renewal against recovery ---


class RecordingRedis(FakeRedis):
    def __init__(self):
        super().__init__()
        self.claims = 0

    def xclaim(self, *args, **kwargs):
        self.claims += 1


def add_expired_running_task(db):
    task_id = uuid4()
    worker_id = f"hb-{task_id.hex[:8]}"
    old = datetime.now(timezone.utc) - timedelta(minutes=5)
    with db.factory() as session:
        session.add(Task(id=task_id, task_type="demo.echo", payload={}, status="RUNNING",
                         attempts=1, max_attempts=3, lease_expires_at=old))
        session.flush()
        session.add(TaskAttempt(task_id=task_id, attempt_number=1, worker_id=worker_id, status="RUNNING"))
        session.add(Worker(worker_id=worker_id, status="ONLINE", hostname="test-host",
                           last_heartbeat_at=old, started_at=old))
        session.commit()
    return task_id, worker_id, old


def last_seen(db, worker_id):
    with db.factory() as session:
        return session.get(Worker, worker_id).last_heartbeat_at


def test_heartbeat_that_locks_first_prevents_recovery(db, monkeypatch):
    task_id, worker_id, old = add_expired_running_task(db)
    redis = RecordingRedis()
    seen = {}

    def factory_with_paused_commit():
        session = db.factory()

        def action(real_commit):
            recovery = Background(lambda: recover(db))
            seen["recovery_was"] = blocked_or_done(db, recovery)
            seen["recovery"] = recovery
            real_commit()

        pause_at_commit(session, 1, action)
        return session

    monkeypatch.setattr("app.workers.heartbeat.get_session_factory", lambda: factory_with_paused_commit)
    heartbeat = TaskHeartbeat(worker_id, task_id, 1, redis, "1-0")
    heartbeat._renew()

    assert seen["recovery_was"] == "blocked"
    assert seen["recovery"].join() == 0
    assert state(db, task_id) == {
        "status": "RUNNING", "result": None, "leased": True, "attempts": ["RUNNING"], "retries": 0,
    }
    assert db.snapshot(task_id)[0].lease_expires_at > datetime.now(timezone.utc)
    assert not heartbeat._stop_event.is_set()
    assert redis.claims == 1
    assert last_seen(db, worker_id) > old


def test_recovery_that_locks_first_prevents_renewal(db):
    task_id, worker_id, old = add_expired_running_task(db)
    redis = RecordingRedis()
    heartbeat = TaskHeartbeat(worker_id, task_id, 1, redis, "1-0")
    seen = {}

    with db.factory() as session:

        def action(real_commit):
            beat = Background(heartbeat._renew)
            seen["heartbeat_was"] = blocked_or_done(db, beat)
            seen["heartbeat"] = beat
            real_commit()

        pause_at_commit(session, 1, action)
        assert runner.recover_expired_tasks(session) == 1

    seen["heartbeat"].join()
    assert seen["heartbeat_was"] == "blocked"
    assert state(db, task_id) == {
        "status": "RETRYING", "result": None, "leased": False, "attempts": ["FAILED"], "retries": 1,
    }
    assert heartbeat._stop_event.is_set()
    assert redis.claims == 0
    # The process is still alive, even though it lost the task.
    assert last_seen(db, worker_id) > old


def test_concurrent_recoveries_create_one_retry(db):
    task_id, _, _ = add_expired_running_task(db)
    seen = {}

    with db.factory() as session:

        def action(real_commit):
            other = Background(lambda: recover(db))
            seen["other_was"] = blocked_or_done(db, other)
            seen["other"] = other
            real_commit()

        pause_at_commit(session, 1, action)
        assert runner.recover_expired_tasks(session) == 1

    assert seen["other_was"] == "blocked"
    assert seen["other"].join() == 0
    assert state(db, task_id) == {
        "status": "RETRYING", "result": None, "leased": False, "attempts": ["FAILED"], "retries": 1,
    }


# --- A stale attempt against the attempt that replaced it ---


@pytest.mark.parametrize("outcome", OUTCOMES)
def test_stale_worker_cannot_modify_a_running_newer_attempt(db, monkeypatch, outcome):
    task_id = db.add_task()
    handlers = Handlers(monkeypatch, {1: outcome, 2: "success"})
    first = handlers.start(db, task_id, 1)
    expire_lease(db, task_id)
    assert recover(db) == 1
    make_retry_due(db, task_id)
    second = handlers.start(db, task_id, 2)

    handlers.release[1].set()
    assert first.join() is False
    assert state(db, task_id) == {
        "status": "RUNNING", "result": None, "leased": True,
        "attempts": ["FAILED", "RUNNING"], "retries": 1,
    }

    handlers.release[2].set()
    assert second.join() is True
    assert state(db, task_id) == {
        "status": "COMPLETED", "result": {"from_attempt": 2}, "leased": False,
        "attempts": ["FAILED", "COMPLETED"], "retries": 1,
    }


@pytest.mark.parametrize("outcome", OUTCOMES)
def test_stale_worker_cannot_modify_a_completed_newer_attempt(db, monkeypatch, outcome):
    task_id = db.add_task()
    handlers = Handlers(monkeypatch, {1: outcome, 2: "success"})
    first = handlers.start(db, task_id, 1)
    expire_lease(db, task_id)
    assert recover(db) == 1
    make_retry_due(db, task_id)
    second = handlers.start(db, task_id, 2)
    handlers.release[2].set()
    assert second.join() is True
    before = [history(attempt) for attempt in db.snapshot(task_id)[1]]

    handlers.release[1].set()
    assert first.join() is False

    assert state(db, task_id) == {
        "status": "COMPLETED", "result": {"from_attempt": 2}, "leased": False,
        "attempts": ["FAILED", "COMPLETED"], "retries": 1,
    }
    assert [history(attempt) for attempt in db.snapshot(task_id)[1]] == before


@pytest.mark.parametrize("outcome", OUTCOMES)
def test_stale_worker_cannot_revive_a_task_with_no_retries_left(db, monkeypatch, outcome):
    task_id = db.add_task()
    with db.factory() as session:
        session.get(Task, task_id).max_attempts = 1
        session.commit()
    handlers = Handlers(monkeypatch, {1: outcome})
    worker = handlers.start(db, task_id, 1)
    expire_lease(db, task_id)
    assert recover(db) == 1

    handlers.release[1].set()
    assert worker.join() is False

    assert state(db, task_id) == {
        "status": "FAILED", "result": None, "leased": False, "attempts": ["FAILED"], "retries": 0,
    }


# --- Recovered, then cancelled, then the stale worker returns ---


@pytest.mark.parametrize("outcome", OUTCOMES)
def test_cancel_while_retrying_keeps_the_recovered_attempt_failed(db, monkeypatch, outcome):
    task_id = db.add_task()
    handlers = Handlers(monkeypatch, {1: outcome})
    worker = handlers.start(db, task_id, 1)
    expire_lease(db, task_id)
    assert recover(db) == 1
    _, [recovered], _ = db.snapshot(task_id)
    assert db.cancel(task_id) == "CANCELLED"

    handlers.release[1].set()
    assert worker.join() is False

    assert state(db, task_id) == {
        "status": "CANCELLED", "result": None, "leased": False, "attempts": ["FAILED"], "retries": 1,
    }
    _, [attempt], _ = db.snapshot(task_id)
    assert attempt.error_message == LEASE_ERROR
    assert history(attempt) == history(recovered)


@pytest.mark.parametrize("outcome", OUTCOMES)
def test_cancel_of_a_newer_attempt_keeps_the_recovered_attempt_failed(db, monkeypatch, outcome):
    task_id = db.add_task()
    handlers = Handlers(monkeypatch, {1: outcome, 2: "success"})
    first = handlers.start(db, task_id, 1)
    expire_lease(db, task_id)
    assert recover(db) == 1
    _, [recovered], _ = db.snapshot(task_id)
    make_retry_due(db, task_id)
    second = handlers.start(db, task_id, 2)
    assert db.cancel(task_id) == "CANCELLED"

    handlers.release[1].set()
    assert first.join() is False
    handlers.release[2].set()
    assert second.join() is False

    assert state(db, task_id) == {
        "status": "CANCELLED", "result": None, "leased": False,
        "attempts": ["FAILED", "CANCELLED"], "retries": 1,
    }
    assert history(db.snapshot(task_id)[1][0]) == history(recovered)
