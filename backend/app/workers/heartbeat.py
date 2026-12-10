
"""Background heartbeat and lease renewal for active workers."""

from __future__ import annotations

import logging
import threading
from datetime import datetime, timedelta, timezone
from typing import TYPE_CHECKING
from uuid import UUID

from sqlalchemy import select, update

from app.core.config import get_settings
from app.db.session import get_session_factory
from app.models import Task, TaskAttempt, TaskStatus, Worker

if TYPE_CHECKING:
    from redis import Redis


logger = logging.getLogger("flowgrid.worker.heartbeat")


class TaskHeartbeat:
    """Refresh worker liveness, task leases, and Redis pending-message idle time."""

    def __init__(
        self,
        worker_id: str,
        task_id: UUID,
        attempt_number: int,
        redis_client: Redis | None = None,
        message_id: str | None = None,
    ) -> None:
        if (redis_client is None) != (message_id is None):
            raise ValueError(
                "redis_client and message_id must either both be provided "
                "or both be omitted."
            )

        settings = get_settings()

        self.worker_id = worker_id
        self.task_id = task_id
        self.attempt_number = attempt_number
        self.redis_client = redis_client
        self.message_id = message_id

        self.interval = min(
            settings.worker_heartbeat_seconds,
            settings.worker_lease_seconds / 3,
        )
        self.lease_seconds = settings.worker_lease_seconds

        self._stop_event = threading.Event()
        self._started = False

        self._thread = threading.Thread(
            target=self._run,
            name=f"heartbeat-{worker_id}",
            daemon=True,
        )

    def start(self) -> None:
        if self._started:
            raise RuntimeError("Task heartbeat has already been started.")

        self._thread.start()
        self._started = True

    def stop(self) -> None:
        self._stop_event.set()

        if self._started and self._thread.is_alive():
            self._thread.join(timeout=5.0)

            if self._thread.is_alive():
                logger.warning(
                    "Heartbeat thread did not stop within 5 seconds "
                    "for worker %s, task %s",
                    self.worker_id,
                    self.task_id,
                )

    def _run(self) -> None:
        while not self._stop_event.wait(self.interval):
            try:
                self._renew()
            except Exception:
                logger.exception(
                    "Heartbeat renewal failed for worker %s, task %s, attempt %s",
                    self.worker_id,
                    self.task_id,
                    self.attempt_number,
                )

    def _renew(self) -> None:
        now = datetime.now(timezone.utc)

        active_attempt = (
            select(TaskAttempt.id)
            .where(
                TaskAttempt.task_id == self.task_id,
                TaskAttempt.attempt_number == self.attempt_number,
                TaskAttempt.worker_id == self.worker_id,
                TaskAttempt.status == "RUNNING",
            )
            .exists()
        )

        with get_session_factory()() as session:
            result = session.execute(
                update(Task)
                .where(
                    Task.id == self.task_id,
                    Task.status == TaskStatus.RUNNING.value,
                    Task.attempts == self.attempt_number,
                    active_attempt,
                )
                .values(
                    lease_expires_at=now
                    + timedelta(seconds=self.lease_seconds),
                    updated_at=now,
                )
            )

            lease_renewed = result.rowcount == 1

            session.execute(
                update(Worker)
                .where(
                    Worker.worker_id == self.worker_id,
                    Worker.status == "ONLINE",
                )
                .values(last_heartbeat_at=now)
            )

            session.commit()

        if not lease_renewed:
            logger.info(
                "Stopping heartbeat: task %s attempt %s is no longer owned "
                "by worker %s",
                self.task_id,
                self.attempt_number,
                self.worker_id,
            )
            self._stop_event.set()
            return

        # Keep the Redis Streams pending entry alive while this worker
        # legitimately owns the active database task attempt.
        if self.redis_client is not None and self.message_id is not None:
            try:
                self.redis_client.xclaim(
                    get_settings().queue_stream,
                    get_settings().queue_group,
                    self.worker_id,
                    min_idle_time=0,
                    message_ids=[self.message_id],
                    idle=0,
                    justid=True,
                )
            except Exception:
                logger.exception(
                    "Could not refresh Redis pending-message timer for "
                    "worker %s, task %s, message %s",
                    self.worker_id,
                    self.task_id,
                    self.message_id,
                )
