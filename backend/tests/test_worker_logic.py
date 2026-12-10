from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from uuid import uuid4

import pytest

from app.core.config import get_settings
from app.models import OutboxMessage, Task, TaskAttempt, TaskStatus
from app.workers.runner import process_message, recover_expired_tasks


class FakeRedis:
    def __init__(self):
        self.acked = []

    def xack(self, stream, group, message_id):
        self.acked.append((stream, group, message_id))
        return 1


def set_retry_due(session, outbox_id, *, minutes_from_now):
    """Move a scheduled retry into the past or future instead of sleeping."""
    row = session.get(OutboxMessage, outbox_id)
    row.available_at = datetime.now(timezone.utc) + timedelta(minutes=minutes_from_now)
    session.commit()


def add_retrying_task(session, *, due_in_minutes, published=False):
    """A task that failed once and has a retry recorded in the outbox."""
    task_id, outbox_id = uuid4(), uuid4()
    session.add(Task(id=task_id, task_type="demo.echo", payload={}, status=TaskStatus.RETRYING.value, attempts=1, max_attempts=3))
    session.flush()
    session.add(OutboxMessage(
        id=outbox_id,
        task_id=task_id,
        payload={"task_id": str(task_id)},
        available_at=datetime.now(timezone.utc) + timedelta(minutes=due_in_minutes),
        published_at=datetime.now(timezone.utc) if published else None,
    ))
    session.commit()
    return task_id, outbox_id


def test_worker_executes_and_persists_task_and_attempt(db_session_factory):
    redis = FakeRedis()
    task_id = uuid4()
    with db_session_factory() as session:
        session.add(Task(id=task_id, task_type="demo.add", payload={"a": 20, "b": 22}, max_attempts=3))
        session.commit()
        assert process_message(session, redis, "worker-test", "1-0", {"task_id": str(task_id)}) is True

    with db_session_factory() as session:
        task = session.get(Task, task_id)
        attempts = session.query(TaskAttempt).filter_by(task_id=task_id).all()
        assert task.status == TaskStatus.COMPLETED.value
        assert task.result == {"a": 20, "b": 22, "sum": 42}
        assert task.attempts == 1
        assert len(attempts) == 1
        assert attempts[0].status == "COMPLETED"
    assert len(redis.acked) == 1


def test_worker_failure_schedules_retry_then_second_attempt_succeeds(db_session_factory):
    redis = FakeRedis()
    task_id = uuid4()
    with db_session_factory() as session:
        session.add(Task(id=task_id, task_type="demo.fail_once", payload={}, max_attempts=2))
        session.commit()
        assert process_message(session, redis, "worker-test", "2-0", {"task_id": str(task_id)}) is False

    with db_session_factory() as session:
        task = session.get(Task, task_id)
        assert task.status == TaskStatus.RETRYING.value
        assert task.attempts == 1
        retry = session.query(OutboxMessage).filter_by(task_id=task_id).one()
        set_retry_due(session, retry.id, minutes_from_now=-1)
        assert process_message(session, redis, "worker-test", "3-0", {"task_id": str(task_id)}) is True

    with db_session_factory() as session:
        task = session.get(Task, task_id)
        attempts = session.query(TaskAttempt).filter_by(task_id=task_id).order_by(TaskAttempt.attempt_number).all()
        assert task.status == TaskStatus.COMPLETED.value
        assert task.attempts == 2
        assert [attempt.status for attempt in attempts] == ["FAILED", "COMPLETED"]


def test_worker_recovery_requeues_expired_lease(db_session_factory):
    task_id = uuid4()
    with db_session_factory() as session:
        task = Task(
            id=task_id,
            task_type="demo.delay",
            payload={"seconds": 1},
            status=TaskStatus.RUNNING.value,
            attempts=1,
            max_attempts=3,
            lease_expires_at=datetime.now(timezone.utc) - timedelta(minutes=5),
        )
        session.add(task)
        session.flush()
        session.add(TaskAttempt(task_id=task_id, attempt_number=1, worker_id="dead-worker", status="RUNNING"))
        session.commit()
        assert recover_expired_tasks(session) == 1

    with db_session_factory() as session:
        task = session.get(Task, task_id)
        attempt = session.query(TaskAttempt).filter_by(task_id=task_id).one()
        outbox = session.query(OutboxMessage).filter_by(task_id=task_id).one()
        assert task.status == TaskStatus.RETRYING.value
        assert task.lease_expires_at is None
        assert attempt.status == "FAILED"
        assert "lease expired" in attempt.error_message.lower()
        assert outbox.published_at is None


def test_duplicate_delivery_does_not_execute_completed_task(db_session_factory):
    redis = FakeRedis()
    task_id = uuid4()
    with db_session_factory() as session:
        session.add(Task(id=task_id, task_type="demo.echo", payload={"safe": True}, status=TaskStatus.COMPLETED.value, attempts=1, max_attempts=3))
        session.commit()
        assert process_message(session, redis, "worker-test", "4-0", {"task_id": str(task_id)}) is False
        assert session.query(TaskAttempt).filter_by(task_id=task_id).count() == 0
    assert len(redis.acked) == 1


def test_permanent_failure_stops_at_max_attempts(db_session_factory):
    redis = FakeRedis()
    task_id = uuid4()
    with db_session_factory() as session:
        session.add(Task(id=task_id, task_type="demo.fail", payload={}, max_attempts=1))
        session.commit()
        assert process_message(session, redis, "worker-test", "5-0", {"task_id": str(task_id)}) is False

    with db_session_factory() as session:
        task = session.get(Task, task_id)
        assert task.status == TaskStatus.FAILED.value
        assert task.attempts == 1
        assert session.query(OutboxMessage).filter_by(task_id=task_id).count() == 0
        attempt = session.query(TaskAttempt).filter_by(task_id=task_id).one()
        assert attempt.status == "FAILED"
        assert attempt.error_message


@pytest.mark.parametrize("published", [False, True], ids=["unpublished", "published"])
def test_early_stale_delivery_does_not_execute_retrying_task(db_session_factory, published):
    redis = FakeRedis()
    with db_session_factory() as session:
        task_id, outbox_id = add_retrying_task(session, due_in_minutes=5, published=published)
        stale = {"task_id": str(task_id), "outbox_id": str(uuid4())}
        assert process_message(session, redis, "worker-test", "6-0", stale) is False

    with db_session_factory() as session:
        task = session.get(Task, task_id)
        assert task.status == TaskStatus.RETRYING.value
        assert task.attempts == 1
        assert task.lease_expires_at is None
        assert session.query(TaskAttempt).filter_by(task_id=task_id).count() == 0
        # The scheduled retry is untouched, so acking the old message loses nothing.
        retry = session.get(OutboxMessage, outbox_id)
        assert (retry.published_at is not None) is published
    assert [ack[2] for ack in redis.acked] == ["6-0"]


def test_retrying_task_executes_once_scheduled_time_has_passed(db_session_factory):
    redis = FakeRedis()
    with db_session_factory() as session:
        task_id, outbox_id = add_retrying_task(session, due_in_minutes=5)
        fields = {"task_id": str(task_id)}
        assert process_message(session, redis, "worker-test", "7-0", fields) is False
        set_retry_due(session, outbox_id, minutes_from_now=-1)
        assert process_message(session, redis, "worker-test", "8-0", fields) is True

    with db_session_factory() as session:
        task = session.get(Task, task_id)
        assert task.status == TaskStatus.COMPLETED.value
        assert task.attempts == 2


def test_recovered_task_cannot_be_run_early_by_the_abandoned_message(db_session_factory, monkeypatch):
    monkeypatch.setattr(get_settings(), "retry_base_seconds", 300)
    redis = FakeRedis()
    task_id, original_outbox_id = uuid4(), uuid4()
    abandoned = {"task_id": str(task_id), "outbox_id": str(original_outbox_id)}
    with db_session_factory() as session:
        session.add(Task(
            id=task_id,
            task_type="demo.echo",
            payload={},
            status=TaskStatus.RUNNING.value,
            attempts=1,
            max_attempts=3,
            lease_expires_at=datetime.now(timezone.utc) - timedelta(minutes=5),
        ))
        session.flush()
        session.add(OutboxMessage(
            id=original_outbox_id,
            task_id=task_id,
            payload={"task_id": str(task_id)},
            published_at=datetime.now(timezone.utc) - timedelta(minutes=6),
        ))
        session.add(TaskAttempt(task_id=task_id, attempt_number=1, worker_id="dead-worker", status="RUNNING"))
        session.commit()

        assert recover_expired_tasks(session) == 1
        assert process_message(session, redis, "worker-test", "9-0", abandoned) is False

    with db_session_factory() as session:
        task = session.get(Task, task_id)
        assert task.status == TaskStatus.RETRYING.value
        assert task.attempts == 1
        retry = session.query(OutboxMessage).filter_by(task_id=task_id, published_at=None).one()
        set_retry_due(session, retry.id, minutes_from_now=-1)
        delivery = {"task_id": str(task_id), "outbox_id": str(retry.id)}
        assert process_message(session, redis, "worker-test", "10-0", delivery) is True


@pytest.mark.parametrize("published", [False, True], ids=["unpublished", "published"])
def test_own_retry_arriving_early_is_neither_executed_nor_acknowledged(db_session_factory, published):
    redis = FakeRedis()
    with db_session_factory() as session:
        task_id, outbox_id = add_retrying_task(session, due_in_minutes=5, published=published)
        own_delivery = {"task_id": str(task_id), "outbox_id": str(outbox_id)}
        assert process_message(session, redis, "worker-test", "11-0", own_delivery) is False

    with db_session_factory() as session:
        task = session.get(Task, task_id)
        assert task.status == TaskStatus.RETRYING.value
        assert task.attempts == 1
        assert task.lease_expires_at is None
        assert session.query(TaskAttempt).filter_by(task_id=task_id).count() == 0
    # Still pending in Redis: this may be the only delivery of the retry.
    assert redis.acked == []


# published=False is the window between the dispatcher's XADD and its commit.
@pytest.mark.parametrize("published", [False, True], ids=["unpublished", "published"])
def test_own_retry_arriving_after_due_time_is_executed(db_session_factory, published):
    redis = FakeRedis()
    with db_session_factory() as session:
        task_id, outbox_id = add_retrying_task(session, due_in_minutes=-1, published=published)
        own_delivery = {"task_id": str(task_id), "outbox_id": str(outbox_id)}
        assert process_message(session, redis, "worker-test", "12-0", own_delivery) is True

    with db_session_factory() as session:
        task = session.get(Task, task_id)
        assert task.status == TaskStatus.COMPLETED.value
        assert task.attempts == 2
    assert [ack[2] for ack in redis.acked] == ["12-0"]


def test_early_own_retry_runs_when_redelivered_after_due_time(db_session_factory):
    redis = FakeRedis()
    with db_session_factory() as session:
        task_id, outbox_id = add_retrying_task(session, due_in_minutes=5, published=True)
        own_delivery = {"task_id": str(task_id), "outbox_id": str(outbox_id)}
        assert process_message(session, redis, "worker-test", "13-0", own_delivery) is False
        set_retry_due(session, outbox_id, minutes_from_now=-1)
        assert process_message(session, redis, "worker-test", "13-0", own_delivery) is True

    assert [ack[2] for ack in redis.acked] == ["13-0"]


def test_message_stays_pending_when_claimable_task_is_locked_elsewhere(db_session_factory, monkeypatch):
    redis = FakeRedis()
    with db_session_factory() as session:
        task_id, _ = add_retrying_task(session, due_in_minutes=-1)
        real_scalar = session.scalar
        calls = []

        def scalar_with_locked_row(statement, *args, **kwargs):
            calls.append(statement)
            # SQLite has no row locks: mimic SKIP LOCKED returning nothing.
            return None if len(calls) == 1 else real_scalar(statement, *args, **kwargs)

        monkeypatch.setattr(session, "scalar", scalar_with_locked_row)
        assert process_message(session, redis, "worker-test", "14-0", {"task_id": str(task_id)}) is False

    assert redis.acked == []
