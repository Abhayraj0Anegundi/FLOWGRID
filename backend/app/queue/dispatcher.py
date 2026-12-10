"""Publish committed PostgreSQL outbox records to Redis Streams."""
import logging
import signal
import threading
import time
from datetime import datetime, timezone

from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from redis import Redis
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.config import get_settings
from app.db.session import get_session_factory
from app.models import OutboxMessage
from app.queue.redis_client import get_redis
from app.services.dispatcher_health import record_heartbeat, record_stop

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
logger = logging.getLogger("flowgrid.dispatcher")


def dispatch_batch(session: Session, redis_client: "Redis", batch_size: int = 50) -> int:
    settings = get_settings()
    now = datetime.now(timezone.utc)
    messages = list(
        session.scalars(
            select(OutboxMessage)
            .where(OutboxMessage.published_at.is_(None), OutboxMessage.available_at <= now)
            .order_by(OutboxMessage.created_at)
            .limit(batch_size)
            .with_for_update(skip_locked=True)
        )
    )
    published = 0
    for message in messages:
        try:
            # A crash after XADD and before commit can publish a duplicate. Workers
            # claim tasks with a conditional DB update, making duplicate delivery safe.
            redis_client.xadd(
                settings.queue_stream,
                {"outbox_id": str(message.id), "task_id": str(message.task_id)},
            )
            message.published_at = now
            message.publish_attempts += 1
            message.last_error = None
            published += 1
        except Exception as exc:  # keep the durable outbox row for the next pass
            message.publish_attempts += 1
            message.last_error = str(exc)[:1000]
            logger.exception("Could not publish outbox message %s", message.id)
    session.commit()
    return published


def send_heartbeat(factory, redis_client: "Redis") -> bool:
    """Report healthy only if both services the dispatcher needs are reachable."""
    try:
        redis_client.ping()
        with factory() as session:
            record_heartbeat(session)
        return True
    except Exception:
        logger.exception("Dispatcher heartbeat failed")
        return False


def mark_stopped(factory) -> None:
    try:
        with factory() as session:
            record_stop(session)
    except Exception:
        # The last heartbeat will still go stale on its own.
        logger.exception("Could not record that the dispatcher stopped")


def run_forever(stop: threading.Event | None = None) -> None:
    stop = stop or threading.Event()
    settings = get_settings()
    redis_client = get_redis()
    factory = get_session_factory()
    interval = settings.dispatcher_heartbeat_seconds
    logger.info("Dispatcher started for stream %s", settings.queue_stream)
    if interval:
        # A heartbeat left by a previous run says nothing about this one.
        mark_stopped(factory)

    next_heartbeat = 0.0
    while not stop.is_set():
        try:
            with factory() as session:
                count = dispatch_batch(session, redis_client)
            if count:
                logger.info("Published %s task message(s)", count)
            # Sent only after a successful pass, so a failing or stuck loop goes stale.
            if interval and time.monotonic() >= next_heartbeat:
                if send_heartbeat(factory, redis_client):
                    next_heartbeat = time.monotonic() + interval
        except Exception:
            logger.exception("Dispatcher loop failed")
        stop.wait(1)

    if interval:
        mark_stopped(factory)
    logger.info("Dispatcher stopped")


def main() -> None:
    stop = threading.Event()
    # Finish the current batch, then record the shutdown.
    for signum in (signal.SIGTERM, signal.SIGINT):
        signal.signal(signum, lambda *_: stop.set())
    run_forever(stop)


if __name__ == "__main__":
    main()
