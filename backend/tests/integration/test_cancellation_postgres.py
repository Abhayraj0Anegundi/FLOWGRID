"""Cancellation against concurrent workers, on real PostgreSQL.

SQLite ignores row locks, so these cannot run there. They are skipped unless
TEST_POSTGRES_URL points at a database, for example:

    TEST_POSTGRES_URL=postgresql+psycopg://user:password@host:5432/dbname

Each test works in its own temporary schema and drops it afterwards.

Transactions are interleaved deliberately: one side is paused just before a
commit, and the test continues only once PostgreSQL reports that the other side
is blocked on a lock, or has finished. Nothing depends on how long anything takes.
"""

import os
import subprocess
import sys
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from uuid import uuid4

import pytest
from sqlalchemy import create_engine, select, text
from sqlalchemy.orm import sessionmaker

from app.db.session import Base
from app.models import OutboxMessage, Task, TaskAttempt
from app.services.tasks import cancel_task
from app.workers import runner

POSTGRES_URL = os.environ.get("TEST_POSTGRES_URL")

pytestmark = pytest.mark.skipif(
    not POSTGRES_URL,
    reason="set TEST_POSTGRES_URL to run PostgreSQL integration tests",
)

# Order of commits made by process_message on its own session.
CLAIM_COMMIT = 1
OUTCOME_COMMIT = 3
HANG_GUARD_SECONDS = 20


class FakeRedis:
    def __init__(self):
        self.acked = []

    def xack(self, stream, group, message_id):
        self.acked.append(message_id)

    def xclaim(self, *args, **kwargs):
        pass


class Database:
    def __init__(self, factory, admin, schema):
        self.factory = factory
        self.admin = admin
        self.schema = schema

    def has_blocked_transaction(self):
        with self.admin.connect() as connection:
            return connection.execute(
                text(
                    "SELECT count(*) FROM pg_stat_activity "
                    "WHERE application_name = :name "
                    "AND cardinality(pg_blocking_pids(pid)) > 0"
                ),
                {"name": self.schema},
            ).scalar() > 0

    def add_task(self, task_type="demo.echo"):
        task_id = uuid4()
        with self.factory() as session:
            session.add(Task(id=task_id, task_type=task_type, payload={}, max_attempts=3))
            session.commit()
        return task_id

    def snapshot(self, task_id):
        with self.factory() as session:
            task = session.get(Task, task_id)
            attempts = session.scalars(
                select(TaskAttempt)
                .where(TaskAttempt.task_id == task_id)
                .order_by(TaskAttempt.attempt_number)
            ).all()
            retries = session.scalars(
                select(OutboxMessage).where(OutboxMessage.task_id == task_id)
            ).all()
            return task, attempts, retries

    def cancel(self, task_id):
        with self.factory() as session:
            return cancel_task(session, task_id).status

    def deliver(self, task_id, redis=None):
        with self.factory() as session:
            return runner.process_message(
                session, redis or FakeRedis(), "pg-worker", "1-0", {"task_id": str(task_id)}
            )


@pytest.fixture
def db(monkeypatch):
    schema = f"cancel_test_{uuid4().hex[:12]}"
    admin = create_engine(POSTGRES_URL)
    with admin.begin() as connection:
        connection.execute(text(f'CREATE SCHEMA "{schema}"'))

    engine = create_engine(
        POSTGRES_URL,
        connect_args={
            # lock_timeout stops a broken test from hanging forever.
            "options": f"-csearch_path={schema} -clock_timeout=15s",
            "application_name": schema,
        },
    )
    Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    monkeypatch.setattr("app.workers.heartbeat.get_session_factory", lambda: factory)

    try:
        yield Database(factory, admin, schema)
    finally:
        engine.dispose()
        with admin.begin() as connection:
            connection.execute(text(f'DROP SCHEMA "{schema}" CASCADE'))
        admin.dispose()


class Background:
    """Run a function in a thread and surface its result or exception."""

    def __init__(self, function):
        self.result = None
        self.error = None

        def run():
            try:
                self.result = function()
            except BaseException as exc:
                self.error = exc

        self.thread = threading.Thread(target=run, daemon=True)
        self.thread.start()

    def join(self):
        self.thread.join(HANG_GUARD_SECONDS)
        assert not self.thread.is_alive(), "background transaction never finished"
        if self.error:
            raise self.error
        return self.result


def blocked_or_done(db, background):
    """Wait until the other transaction is blocked on a lock, or has finished."""
    give_up = time.monotonic() + HANG_GUARD_SECONDS
    while background.thread.is_alive():
        if db.has_blocked_transaction():
            return "blocked"
        assert time.monotonic() < give_up, "transaction neither blocked nor finished"
        background.thread.join(0.01)
    return "done"


def pause_at_commit(session, number, action):
    """Call action(real_commit) in place of the session's Nth commit."""
    real_commit = session.commit
    count = 0

    def commit():
        nonlocal count
        count += 1
        if count == number:
            action(real_commit)
        else:
            real_commit()

    session.commit = commit


def pause_handler(monkeypatch):
    """Hold the worker inside its handler until the test releases it."""
    entered, release = threading.Event(), threading.Event()
    real_execute = runner.execute_task

    def handler(*args):
        entered.set()
        assert release.wait(HANG_GUARD_SECONDS)
        return real_execute(*args)

    monkeypatch.setattr(runner, "execute_task", handler)
    return entered, release


def run_worker_with_cancel_at_outcome(db, task_id, *, flush_first):
    """Send a cancel while the worker has decided the outcome but not committed it."""
    seen = {}

    with db.factory() as session:

        def action(real_commit):
            if flush_first:
                session.flush()
            cancel = Background(lambda: db.cancel(task_id))
            seen["cancel_was"] = blocked_or_done(db, cancel)
            seen["cancel"] = cancel
            real_commit()

        pause_at_commit(session, OUTCOME_COMMIT, action)
        runner.process_message(session, FakeRedis(), "pg-worker", "1-0", {"task_id": str(task_id)})

    return seen["cancel_was"], seen["cancel"].join()


@pytest.mark.parametrize("flush_first", [False, True], ids=["before-update-sent", "after-update-sent"])
def test_completion_that_locks_first_wins_and_cancel_reports_it(db, flush_first):
    task_id = db.add_task("demo.echo")

    cancel_was, cancel_returned = run_worker_with_cancel_at_outcome(db, task_id, flush_first=flush_first)

    assert cancel_was == "blocked"
    assert cancel_returned == "COMPLETED"
    task, attempts, _ = db.snapshot(task_id)
    assert task.status == "COMPLETED"
    assert task.result is not None
    assert [a.status for a in attempts] == ["COMPLETED"]


def test_failure_that_locks_first_is_saved_and_its_retry_is_then_cancelled(db):
    task_id = db.add_task("demo.fail")

    cancel_was, cancel_returned = run_worker_with_cancel_at_outcome(db, task_id, flush_first=False)

    assert cancel_was == "blocked"
    assert cancel_returned == "CANCELLED"
    task, attempts, retries = db.snapshot(task_id)
    assert task.status == "CANCELLED"
    assert [a.status for a in attempts] == ["FAILED"]
    assert len(retries) == 1

    # The retry row left behind must not cause another execution once due.
    with db.factory() as session:
        session.get(OutboxMessage, retries[0].id).available_at = datetime.now(timezone.utc) - timedelta(minutes=1)
        session.commit()
    redis = FakeRedis()
    assert db.deliver(task_id, redis) is False
    assert redis.acked == ["1-0"]
    assert len(db.snapshot(task_id)[1]) == 1


@pytest.mark.parametrize("task_type", ["demo.echo", "demo.fail"], ids=["success", "failure"])
def test_cancel_that_locks_first_is_never_overwritten(db, monkeypatch, task_type):
    task_id = db.add_task(task_type)
    entered, release = pause_handler(monkeypatch)
    worker = Background(lambda: db.deliver(task_id))
    assert entered.wait(HANG_GUARD_SECONDS)
    seen = {}

    with db.factory() as session:

        def action(real_commit):
            # Cancel holds the lock. Now let the worker try to save its outcome.
            release.set()
            seen["worker_was"] = blocked_or_done(db, worker)
            real_commit()

        pause_at_commit(session, 1, action)
        cancel_returned = cancel_task(session, task_id).status

    worker.join()
    assert seen["worker_was"] == "blocked"
    assert cancel_returned == "CANCELLED"
    task, attempts, retries = db.snapshot(task_id)
    assert task.status == "CANCELLED"
    assert task.result is None
    assert task.lease_expires_at is None
    assert [a.status for a in attempts] == ["CANCELLED"]
    assert retries == []


@pytest.mark.parametrize("task_type", ["demo.echo", "demo.fail"], ids=["success", "failure"])
def test_cancel_while_handler_is_running(db, monkeypatch, task_type):
    task_id = db.add_task(task_type)
    entered, release = pause_handler(monkeypatch)
    worker = Background(lambda: db.deliver(task_id))
    assert entered.wait(HANG_GUARD_SECONDS)

    assert db.cancel(task_id) == "CANCELLED"

    # Both rows are consistent immediately, before the worker does anything.
    task, attempts, _ = db.snapshot(task_id)
    assert task.status == "CANCELLED"
    assert task.completed_at is not None
    assert task.lease_expires_at is None
    assert [a.status for a in attempts] == ["CANCELLED"]
    assert attempts[0].completed_at is not None

    release.set()
    assert worker.join() is False
    task, attempts, retries = db.snapshot(task_id)
    assert task.status == "CANCELLED"
    assert task.result is None
    assert [a.status for a in attempts] == ["CANCELLED"]
    assert retries == []


def test_cancel_during_claim_waits_then_closes_the_new_attempt(db, monkeypatch):
    task_id = db.add_task()
    seen = {}

    with db.factory() as session:

        def action(real_commit):
            session.flush()  # claim written and row locked, not yet committed
            cancel = Background(lambda: db.cancel(task_id))
            seen["cancel_was"] = blocked_or_done(db, cancel)
            real_commit()
            seen["cancel_returned"] = cancel.join()
            seen["attempts"] = [a.status for a in db.snapshot(task_id)[1]]

        pause_at_commit(session, CLAIM_COMMIT, action)
        runner.process_message(session, FakeRedis(), "pg-worker", "1-0", {"task_id": str(task_id)})

    assert seen["cancel_was"] == "blocked"
    assert seen["cancel_returned"] == "CANCELLED"
    assert seen["attempts"] == ["CANCELLED"]
    task, attempts, _ = db.snapshot(task_id)
    assert task.status == "CANCELLED"
    assert task.result is None


def test_pending_task_cannot_be_claimed_while_it_is_being_cancelled(db):
    task_id = db.add_task()
    redis = FakeRedis()
    seen = {}

    with db.factory() as session:

        def action(real_commit):
            worker = Background(lambda: db.deliver(task_id, redis))
            seen["executed"] = worker.join()
            real_commit()

        pause_at_commit(session, 1, action)
        assert cancel_task(session, task_id).status == "CANCELLED"

    assert seen["executed"] is False
    task, attempts, _ = db.snapshot(task_id)
    assert task.status == "CANCELLED"
    assert attempts == []


DOOMED_WORKER = """
import sys, threading
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from app.workers import heartbeat, runner

url, schema, task_id = sys.argv[1:]
engine = create_engine(url, connect_args={"options": f"-csearch_path={schema}"})
factory = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
heartbeat.get_session_factory = lambda: factory

class FakeRedis:
    def xack(self, *args): pass
    def xclaim(self, *args, **kwargs): pass

def hang(*args):
    print("EXECUTING", flush=True)
    threading.Event().wait()

runner.execute_task = hang
with factory() as session:
    runner.process_message(session, FakeRedis(), "doomed-worker", "1-0", {"task_id": task_id})
"""


def test_killed_worker_leaves_no_running_attempt(db):
    task_id = db.add_task()
    worker = subprocess.Popen(
        [sys.executable, "-c", DOOMED_WORKER, POSTGRES_URL, db.schema, str(task_id)],
        cwd=Path(__file__).resolve().parents[2],
        stdout=subprocess.PIPE,
        text=True,
    )
    hang_guard = threading.Timer(HANG_GUARD_SECONDS, worker.kill)
    hang_guard.start()
    try:
        assert worker.stdout.readline().strip() == "EXECUTING"
        assert db.cancel(task_id) == "CANCELLED"
    finally:
        hang_guard.cancel()
        worker.kill()
        worker.wait()

    with db.factory() as session:
        assert runner.recover_expired_tasks(session) == 0
    task, attempts, _ = db.snapshot(task_id)
    assert task.status == "CANCELLED"
    assert [a.status for a in attempts] == ["CANCELLED"]
    assert attempts[0].completed_at is not None


def test_delivery_after_cancellation_is_acknowledged_without_executing(db):
    task_id = db.add_task()
    assert db.cancel(task_id) == "CANCELLED"
    redis = FakeRedis()

    assert db.deliver(task_id, redis) is False

    assert redis.acked == ["1-0"]
    task, attempts, _ = db.snapshot(task_id)
    assert task.status == "CANCELLED"
    assert attempts == []
