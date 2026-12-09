from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from uuid import uuid4

from app.models import OutboxMessage, Task, TaskAttempt, TaskStatus
from app.workers.runner import process_message, recover_expired_tasks


class FakeRedis:
    def __init__(self):
        self.acked = []

    def xack(self, stream, group, message_id):
        self.acked.append((stream, group, message_id))
        return 1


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
        assert session.query(OutboxMessage).filter_by(task_id=task_id).count() == 1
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
