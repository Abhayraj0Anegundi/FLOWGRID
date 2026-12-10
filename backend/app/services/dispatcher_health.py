"""Record the dispatcher's heartbeat and judge its health from it."""
from datetime import datetime, timedelta, timezone

from sqlalchemy.orm import Session

from app.core.config import get_settings
from app.models import ServiceHeartbeat
from app.schemas.health import DispatcherHealthResponse

SERVICE_NAME = "dispatcher"
# Matches the worker rule: stale after three missed heartbeats.
MISSED_HEARTBEATS_ALLOWED = 3


def record_heartbeat(session: Session, now: datetime | None = None) -> None:
    now = now or datetime.now(timezone.utc)
    row = session.get(ServiceHeartbeat, SERVICE_NAME)
    if row is None:
        session.add(ServiceHeartbeat(service_name=SERVICE_NAME, last_heartbeat_at=now))
    else:
        row.last_heartbeat_at = now
        row.stopped_at = None
    session.commit()


def record_stop(session: Session, now: datetime | None = None) -> None:
    """Stop an earlier heartbeat from vouching for a dispatcher that is not running."""
    row = session.get(ServiceHeartbeat, SERVICE_NAME)
    if row is not None:
        row.stopped_at = now or datetime.now(timezone.utc)
        session.commit()


def stale_after_seconds() -> int | None:
    """Heartbeat age at which the dispatcher counts as unhealthy; None if not monitored."""
    interval = get_settings().dispatcher_heartbeat_seconds
    return interval * MISSED_HEARTBEATS_ALLOWED if interval else None


def dispatcher_health(session: Session, now: datetime | None = None) -> DispatcherHealthResponse:
    threshold = stale_after_seconds()
    if threshold is None:
        return DispatcherHealthResponse(
            status="not_monitored",
            detail="Heartbeat monitoring is disabled",
            last_heartbeat_at=None,
            stale_after_seconds=None,
        )

    def result(status: str, detail: str, last: datetime | None) -> DispatcherHealthResponse:
        return DispatcherHealthResponse(
            status=status, detail=detail, last_heartbeat_at=last, stale_after_seconds=threshold
        )

    row = session.get(ServiceHeartbeat, SERVICE_NAME)
    if row is None:
        return result("unhealthy", "No heartbeat received yet", None)

    last = row.last_heartbeat_at
    if last.tzinfo is None:  # SQLite drops the timezone
        last = last.replace(tzinfo=timezone.utc)
    if row.stopped_at is not None:
        return result("unhealthy", "Dispatcher has shut down", last)

    age = (now or datetime.now(timezone.utc)) - last
    limit = timedelta(seconds=threshold)
    if age > limit:
        return result("unhealthy", f"No heartbeat for over {threshold} seconds", last)
    if age < -limit:
        return result("unhealthy", "Heartbeat time is in the future", last)
    return result("healthy", "Recent heartbeat received", last)
