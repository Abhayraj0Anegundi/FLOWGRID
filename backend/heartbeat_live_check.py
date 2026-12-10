
import socket
import time
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from uuid import uuid4

from redis import Redis
from sqlalchemy import select

from app.core.config import get_settings
from app.db.session import get_session_factory
from app.models import Task, TaskAttempt, TaskStatus, Worker
from app.workers import heartbeat as heartbeat_module
from app.workers.heartbeat import TaskHeartbeat


def main():
    original_settings = get_settings()

    test_id = uuid4().hex
    task_id = uuid4()
    worker_id = f"heartbeat-live-{test_id}"
    stream = f"flowgrid:heartbeat-test:{test_id}"
    group = f"heartbeat-test-{test_id}"

    test_settings = SimpleNamespace(
        worker_heartbeat_seconds=2,
        worker_lease_seconds=12,
        queue_stream=stream,
        queue_group=group,
    )

    heartbeat_module.get_settings = lambda: test_settings

    redis_client = Redis.from_url(
        original_settings.redis_url,
        decode_responses=True,
    )
    factory = get_session_factory()

    heartbeat = None
    message_id = None
    group_created = False

    old_time = datetime.now(timezone.utc) - timedelta(minutes=2)
    old_lease = datetime.now(timezone.utc) + timedelta(seconds=3)

    try:
        # Create an isolated Redis stream and consumer group.
        redis_client.xgroup_create(
            stream,
            group,
            id="0",
            mkstream=True,
        )
        group_created = True

        message_id = redis_client.xadd(
            stream,
            {"task_id": str(task_id)},
        )

        claimed = redis_client.xreadgroup(
            group,
            worker_id,
            {stream: ">"},
            count=1,
            block=1000,
        )

        assert claimed, "Test message was not claimed by Redis."

        # Insert the parent Task first, then its dependent TaskAttempt.
        with factory() as session:
            test_task = Task(
                id=task_id,
                task_type="demo.echo",
                payload={},
                status=TaskStatus.RUNNING.value,
                attempts=1,
                max_attempts=3,
                lease_expires_at=old_lease,
            )

            session.add(test_task)
            session.flush()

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
                    hostname=socket.gethostname(),
                    processed_tasks=0,
                    last_heartbeat_at=old_time,
                    started_at=old_time,
                )
            )

            session.commit()

        # Exercise the actual production heartbeat class.
        heartbeat = TaskHeartbeat(
            worker_id=worker_id,
            task_id=task_id,
            attempt_number=1,
            redis_client=redis_client,
            message_id=message_id,
        )

        heartbeat.start()
        time.sleep(4.5)
        heartbeat.stop()

        # Verify PostgreSQL updates.
        with factory() as session:
            task = session.get(Task, task_id)
            worker = session.get(Worker, worker_id)

            assert task is not None, "Test task disappeared."
            assert worker is not None, "Test worker disappeared."

            assert task.status == TaskStatus.RUNNING.value
            assert task.lease_expires_at > old_lease
            assert worker.last_heartbeat_at > old_time

        # Verify Redis pending ownership and idle-time refresh.
        pending = redis_client.xpending_range(
            stream,
            group,
            "-",
            "+",
            10,
        )

        assert pending, "Redis message is no longer pending."
        assert pending[0]["consumer"] == worker_id
        assert pending[0]["time_since_delivered"] < 3500

        print("PASS: PostgreSQL task lease renewed.")
        print("PASS: Worker heartbeat timestamp updated.")
        print("PASS: Redis message remains with original consumer.")
        print("PASS: Redis pending idle timer refreshed.")

    finally:
        if heartbeat is not None:
            heartbeat.stop()

        # Remove only the uniquely identified test database records.
        try:
            with factory() as session:
                attempt = session.scalar(
                    select(TaskAttempt).where(
                        TaskAttempt.task_id == task_id,
                        TaskAttempt.attempt_number == 1,
                    )
                )

                task = session.get(Task, task_id)
                worker = session.get(Worker, worker_id)

                if attempt is not None:
                    session.delete(attempt)

                if task is not None:
                    session.delete(task)

                if worker is not None:
                    session.delete(worker)

                session.commit()

        except Exception as cleanup_error:
            print(f"WARNING: Database test cleanup failed: {cleanup_error}")

        # Clean up only this test's Redis stream and group.
        try:
            if message_id is not None and group_created:
                redis_client.xack(stream, group, message_id)
                redis_client.xdel(stream, message_id)
        except Exception as cleanup_error:
            print(f"WARNING: Redis message cleanup failed: {cleanup_error}")

        try:
            if group_created:
                redis_client.xgroup_destroy(stream, group)
        except Exception as cleanup_error:
            print(f"WARNING: Redis group cleanup failed: {cleanup_error}")

        try:
            redis_client.delete(stream)
        except Exception as cleanup_error:
            print(f"WARNING: Redis stream cleanup failed: {cleanup_error}")

        redis_client.close()
        heartbeat_module.get_settings = get_settings


if __name__ == "__main__":
    main()
