"""Publish committed PostgreSQL outbox records to Redis Streams."""
import logging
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


def run_forever() -> None:
    redis_client = get_redis()
    factory = get_session_factory()
    logger.info("Dispatcher started for stream %s", get_settings().queue_stream)
    while True:
        try:
            with factory() as session:
                count = dispatch_batch(session, redis_client)
            if count:
                logger.info("Published %s task message(s)", count)
        except Exception:
            logger.exception("Dispatcher loop failed")
        time.sleep(1)


if __name__ == "__main__":
    run_forever()
