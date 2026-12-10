
"""Redis Streams consumer that executes tasks using independent worker processes."""

import logging
import os
import signal
import socket
import time
from datetime import datetime, timedelta, timezone
from typing import TYPE_CHECKING
from uuid import UUID

if TYPE_CHECKING:
    from redis import Redis

from sqlalchemy import func, select, update
from sqlalchemy.orm import Session

from app.core.config import get_settings
from app.db.session import get_session_factory
from app.models import OutboxMessage, Task, TaskAttempt, TaskStatus, Worker
from app.queue.redis_client import get_redis
from app.workers.handlers import execute_task
from app.workers.heartbeat import TaskHeartbeat


logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s %(name)s %(message)s",
)
logger = logging.getLogger("flowgrid.worker")

CLAIMABLE_STATUSES = (TaskStatus.PENDING.value, TaskStatus.RETRYING.value)


def ensure_consumer_group(redis_client: "Redis") -> None:
    from redis.exceptions import ResponseError

    settings = get_settings()

    try:
        redis_client.xgroup_create(
            settings.queue_stream,
            settings.queue_group,
            id="0",
            mkstream=True,
        )
    except ResponseError as exc:
        if "BUSYGROUP" not in str(exc):
            raise


def register_worker(
    session: Session,
    worker_id: str,
    current_task_id: str | None = None,
    processed: bool = False,
) -> None:
    now = datetime.now(timezone.utc)
    worker = session.get(Worker, worker_id)

    if worker is None:
        worker = Worker(
            worker_id=worker_id,
            status="ONLINE",
            current_task_id=current_task_id,
            hostname=socket.gethostname(),
            processed_tasks=0,
            last_heartbeat_at=now,
            started_at=now,
        )
        session.add(worker)
    else:
        worker.status = "ONLINE"
        worker.current_task_id = current_task_id
        worker.last_heartbeat_at = now

        if processed:
            worker.processed_tasks += 1

    session.commit()


def recover_expired_tasks(session: Session) -> int:
    """Requeue tasks whose worker lease expired; terminally fail exhausted tasks."""

    now = datetime.now(timezone.utc)

    stale = list(
        session.scalars(
            select(Task)
            .where(
                Task.status == TaskStatus.RUNNING.value,
                Task.lease_expires_at.is_not(None),
                Task.lease_expires_at < now,
            )
            # A fixed lock order, so two workers recovering at once cannot deadlock.
            .order_by(Task.id)
            .with_for_update()
        )
    )

    recovered = 0

    for task in stale:
        current_attempt = session.scalar(
            select(TaskAttempt).where(
                TaskAttempt.task_id == task.id,
                TaskAttempt.attempt_number == task.attempts,
            )
        )

        if current_attempt is not None and current_attempt.status == "RUNNING":
            current_attempt.status = "FAILED"
            current_attempt.error_message = (
                "Worker lease expired before task completion."
            )
            current_attempt.completed_at = now

        task.lease_expires_at = None
        task.error_message = "Worker lease expired before task completion."

        if task.attempts >= task.max_attempts:
            task.status = TaskStatus.FAILED.value
            task.completed_at = now
        else:
            task.status = TaskStatus.RETRYING.value

            delay = min(
                60,
                get_settings().retry_base_seconds
                * (2 ** max(0, task.attempts - 1)),
            )

            session.add(
                OutboxMessage(
                    task_id=task.id,
                    payload={"task_id": str(task.id)},
                    available_at=now + timedelta(seconds=delay),
                )
            )

        recovered += 1

    session.commit()
    return recovered


def find_retries_not_yet_due(session: Session, task_id: UUID) -> set[str]:
    """Return the outbox ids of this task's retries that are still in the future.

    Due time is compared using the database clock. published_at is deliberately
    ignored: publishing a retry does not make it due.
    """

    return {
        str(outbox_id)
        for outbox_id in session.scalars(
            select(OutboxMessage.id).where(
                OutboxMessage.task_id == task_id,
                OutboxMessage.available_at > func.now(),
            )
        )
    }


def process_message(
    session: Session,
    redis_client: "Redis",
    worker_id: str,
    message_id: str,
    fields: dict[str, str],
) -> bool:
    settings = get_settings()

    try:
        task_id = UUID(fields["task_id"])
    except (KeyError, ValueError):
        logger.error("Discarding malformed queue message %s", message_id)
        redis_client.xack(
            settings.queue_stream,
            settings.queue_group,
            message_id,
        )
        return False

    now = datetime.now(timezone.utc)

    # Lock the task so competing consumers cannot claim the same attempt.
    task = session.scalar(
        select(Task)
        .where(
            Task.id == task_id,
            Task.status.in_(CLAIMABLE_STATUSES),
        )
        .with_for_update(skip_locked=True)
    )

    if task is None:
        # Either the task is not claimable, or another transaction has its row
        # locked. In the second case leave the message pending: it may be the
        # only delivery of a due retry, and XAUTOCLAIM will redeliver it.
        status = session.scalar(select(Task.status).where(Task.id == task_id))
        session.rollback()

        if status not in CLAIMABLE_STATUSES:
            redis_client.xack(
                settings.queue_stream,
                settings.queue_group,
                message_id,
            )

        return False

    if task.status == TaskStatus.RETRYING.value:
        # A separate query after taking the lock, so it sees the outbox row that
        # was committed together with the RETRYING status.
        not_yet_due = find_retries_not_yet_due(session, task_id)

        if not_yet_due:
            session.rollback()

            # If this message is the scheduled retry itself, leave it pending so
            # XAUTOCLAIM redelivers it later. Any other message is an old one and
            # can be discarded, because the retry has its own outbox record.
            if fields.get("outbox_id") not in not_yet_due:
                redis_client.xack(
                    settings.queue_stream,
                    settings.queue_group,
                    message_id,
                )

            logger.info(
                "Not running task %s from message %s: its retry is not due yet",
                task_id,
                message_id,
            )
            return False

    task.status = TaskStatus.RUNNING.value
    task.attempts += 1

    attempt_number = task.attempts

    task.started_at = now
    task.updated_at = now
    task.lease_expires_at = now + timedelta(
        seconds=settings.worker_lease_seconds
    )
    task.error_message = None

    attempt = TaskAttempt(
        task_id=task_id,
        attempt_number=attempt_number,
        worker_id=worker_id,
        status="RUNNING",
    )

    session.add(attempt)
    session.commit()

    register_worker(session, worker_id, str(task_id))

    heartbeat = TaskHeartbeat(
        worker_id=worker_id,
        task_id=task_id,
        attempt_number=attempt_number,
        redis_client=redis_client,
        message_id=message_id,
    )

    try:
        heartbeat.start()

        result = execute_task(
            task.task_type,
            task.payload,
            attempt_number,
        )

        # Lock the task, then read the attempt, so a cancellation cannot slip in
        # between this decision and the commit.
        session.refresh(task, with_for_update=True)
        session.refresh(attempt)

        is_current_attempt = (
            task.status == TaskStatus.RUNNING.value
            and task.attempts == attempt_number
        )

        now = datetime.now(timezone.utc)

        if task.status == TaskStatus.CANCELLED.value:
            task.lease_expires_at = None
            # A FAILED attempt was already closed by lease recovery; keep it.
            if attempt.status != "FAILED":
                attempt.status = TaskStatus.CANCELLED.value
                attempt.completed_at = now

        elif is_current_attempt:
            task.result = result
            task.status = TaskStatus.COMPLETED.value
            task.completed_at = now
            task.lease_expires_at = None
            task.error_message = None

            attempt.status = TaskStatus.COMPLETED.value
            attempt.result = result
            attempt.completed_at = now

        else:
            # Do not let a stale worker overwrite a newer attempt.
            if attempt.status == "RUNNING":
                attempt.status = "SUPERSEDED"
                attempt.completed_at = now

        session.commit()

        register_worker(
            session,
            worker_id,
            None,
            processed=True,
        )

        if is_current_attempt:
            logger.info("Task %s completed", task_id)

        return is_current_attempt

    except Exception as exc:
        session.rollback()

        # Same lock order as above. populate_existing is required: without it the
        # session can return the copies it cached when the task was claimed.
        task = session.get(Task, task_id, with_for_update=True, populate_existing=True)
        attempt = session.get(TaskAttempt, attempt.id, populate_existing=True)

        now = datetime.now(timezone.utc)

        is_current_attempt = (
            task is not None
            and task.status == TaskStatus.RUNNING.value
            and task.attempts == attempt_number
        )

        if task is not None and task.status == TaskStatus.CANCELLED.value:
            # A FAILED attempt was already closed by lease recovery; keep it.
            if attempt.status != "FAILED":
                attempt.status = TaskStatus.CANCELLED.value
                attempt.completed_at = now

        elif is_current_attempt:
            attempt.status = "FAILED"
            attempt.error_message = str(exc)[:2000]
            attempt.completed_at = now

            task.error_message = str(exc)[:2000]
            task.lease_expires_at = None

            if task.attempts >= task.max_attempts:
                task.status = TaskStatus.FAILED.value
                task.completed_at = now

            else:
                task.status = TaskStatus.RETRYING.value

                delay = min(
                    60,
                    settings.retry_base_seconds
                    * (2 ** max(0, attempt_number - 1)),
                )

                session.add(
                    OutboxMessage(
                        task_id=task.id,
                        payload={"task_id": str(task.id)},
                        available_at=now + timedelta(seconds=delay),
                    )
                )

        else:
            if attempt.status == "RUNNING":
                attempt.status = "SUPERSEDED"
                attempt.completed_at = now

        session.commit()

        register_worker(
            session,
            worker_id,
            None,
            processed=True,
        )

        logger.warning(
            "Task %s attempt %s ended with: %s",
            task_id,
            attempt_number,
            exc,
        )

        return False

    finally:
        # Stop the heartbeat before acknowledging the Redis message.
        # Even if heartbeat shutdown has a problem, still attempt XACK.
        try:
            heartbeat.stop()
        except Exception:
            logger.exception(
                "Could not stop heartbeat for task %s",
                task_id,
            )
        finally:
            try:
                redis_client.xack(
                    settings.queue_stream,
                    settings.queue_group,
                    message_id,
                )
            except Exception:
                logger.exception(
                    "Could not acknowledge queue message %s",
                    message_id,
                )


def claim_abandoned_messages(
    redis_client: "Redis",
    worker_id: str,
) -> list[tuple[str, dict[str, str]]]:
    """Reclaim stream entries left pending by a worker that disappeared."""

    from redis.exceptions import ResponseError

    settings = get_settings()

    try:
        response = redis_client.xautoclaim(
            settings.queue_stream,
            settings.queue_group,
            worker_id,
            min_idle_time=settings.worker_lease_seconds * 1000,
            start_id="0-0",
            count=10,
        )

        return response[1] if response and len(response) > 1 else []

    except ResponseError as exc:
        if "NOGROUP" in str(exc):
            ensure_consumer_group(redis_client)
            return []

        raise


def _handle_sigterm(_signum: int, _frame: object) -> None:
    """Route Docker's SIGTERM through the worker's cleanup path."""
    raise KeyboardInterrupt


def run_forever() -> None:
    signal.signal(signal.SIGTERM, _handle_sigterm)

    settings = get_settings()
    redis_client = get_redis()

    ensure_consumer_group(redis_client)

    worker_id = (
        settings.worker_name
        if settings.worker_name != "local-worker"
        else f"worker-{socket.gethostname()}-{os.getpid()}"
    )

    factory = get_session_factory()

    logger.info(
        "Worker %s consuming %s",
        worker_id,
        settings.queue_stream,
    )

    last_recovery = 0.0

    try:
        while True:
            try:
                # Inside the try, so a database outage is retried like a Redis
                # one instead of ending the process.
                with factory() as session:
                    register_worker(session, worker_id)

                    if (
                        time.monotonic() - last_recovery
                        >= settings.worker_lease_seconds / 2
                    ):
                        recover_expired_tasks(session)
                        last_recovery = time.monotonic()

                reclaimed = claim_abandoned_messages(
                    redis_client,
                    worker_id,
                )

                for message_id, fields in reclaimed:
                    with factory() as session:
                        process_message(
                            session,
                            redis_client,
                            worker_id,
                            message_id,
                            fields,
                        )

                entries = redis_client.xreadgroup(
                    settings.queue_group,
                    worker_id,
                    {settings.queue_stream: ">"},
                    count=1,
                    block=5000,
                )

                for _stream, messages in entries:
                    for message_id, fields in messages:
                        with factory() as session:
                            process_message(
                                session,
                                redis_client,
                                worker_id,
                                message_id,
                                fields,
                            )

            except Exception:
                logger.exception(
                    "Worker loop failed; retrying shortly"
                )
                time.sleep(2)

    except KeyboardInterrupt:
        logger.info("Worker shutting down")

    finally:
        try:
            with factory() as session:
                worker = session.get(Worker, worker_id)

                if worker:
                    worker.status = "OFFLINE"
                    worker.current_task_id = None
                    worker.last_heartbeat_at = datetime.now(timezone.utc)
                    session.commit()
        except Exception:
            # The heartbeat goes stale, so the worker still shows as offline.
            logger.exception("Could not mark worker %s offline", worker_id)


if __name__ == "__main__":
    run_forever()
