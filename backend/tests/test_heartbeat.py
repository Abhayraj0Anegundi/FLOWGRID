
from datetime import datetime, timedelta, timezone
from uuid import uuid4

from app.models import Task, TaskAttempt, TaskStatus, Worker
from app.workers.heartbeat import TaskHeartbeat


def as_utc(value: datetime) -> datetime:
    """Normalize SQLite's naive timestamps to UTC."""
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc)


def test_heartbeat_renews_active_task_and_worker(
    db_session_factory,
    monkeypatch,
):
    worker_id = "heartbeat-test-worker"
    task_id = uuid4()

    old_time = datetime.now(timezone.utc) - timedelta(minutes=2)
    old_lease = datetime.now(timezone.utc) + timedelta(seconds=5)

    with db_session_factory() as session:
        session.add(
            Task(
                id=task_id,
                task_type="demo.delay",
                payload={"seconds": 1},
                status=TaskStatus.RUNNING.value,
                attempts=1,
                max_attempts=3,
                lease_expires_at=old_lease,
            )
        )
        session.add(
            TaskAttempt(
                task_id=task_id,
                attempt_number=1,
                worker_id=worker_id,
                status="RUNNING",
            )
        )
        session.add(
            Worker(
                worker_id=worker_id,
                status="ONLINE",
                current_task_id=str(task_id),
                hostname="test-host",
                processed_tasks=0,
                last_heartbeat_at=old_time,
                started_at=old_time,
            )
        )
        session.commit()

    monkeypatch.setattr(
        "app.workers.heartbeat.get_session_factory",
        lambda: db_session_factory,
    )

    heartbeat = TaskHeartbeat(worker_id, task_id, 1)
    heartbeat._renew()

    with db_session_factory() as session:
        task = session.get(Task, task_id)
        worker = session.get(Worker, worker_id)

        assert task is not None
        assert worker is not None
        assert task.status == TaskStatus.RUNNING.value
        assert task.attempts == 1
        assert as_utc(task.lease_expires_at) > as_utc(old_lease)
        assert as_utc(worker.last_heartbeat_at) > as_utc(old_time)


def test_heartbeat_stops_renewing_superseded_attempt(
    db_session_factory,
    monkeypatch,
):
    worker_id = "heartbeat-test-worker"
    task_id = uuid4()

    old_time = datetime.now(timezone.utc) - timedelta(minutes=2)
    old_lease = datetime.now(timezone.utc) + timedelta(seconds=5)

    with db_session_factory() as session:
        session.add(
            Task(
                id=task_id,
                task_type="demo.delay",
                payload={"seconds": 1},
                status=TaskStatus.RUNNING.value,
                attempts=2,
                max_attempts=3,
                lease_expires_at=old_lease,
            )
        )
        session.add(
            TaskAttempt(
                task_id=task_id,
                attempt_number=1,
                worker_id=worker_id,
                status="FAILED",
            )
        )
        session.add(
            Worker(
                worker_id=worker_id,
                status="ONLINE",
                current_task_id=str(task_id),
                hostname="test-host",
                processed_tasks=0,
                last_heartbeat_at=old_time,
                started_at=old_time,
            )
        )
        session.commit()

    monkeypatch.setattr(
        "app.workers.heartbeat.get_session_factory",
        lambda: db_session_factory,
    )

    heartbeat = TaskHeartbeat(worker_id, task_id, 1)
    heartbeat._renew()

    assert heartbeat._stop_event.is_set()

    with db_session_factory() as session:
        task = session.get(Task, task_id)
        worker = session.get(Worker, worker_id)

        assert task is not None
        assert worker is not None
        assert task.status == TaskStatus.RUNNING.value
        assert task.attempts == 2

        # SQLite removes timezone information when reading DateTime values.
        # Normalize both values before comparing them.
        assert as_utc(task.lease_expires_at) == as_utc(old_lease)

        # The worker is alive even though this attempt is no longer current.
        assert as_utc(worker.last_heartbeat_at) > as_utc(old_time)
