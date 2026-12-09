from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Depends
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.core.config import get_settings
from app.db.session import get_db
from app.models import Task, Worker

router = APIRouter(prefix="/api/v1", tags=["operations"])


def _is_fresh_utc(value: datetime, fresh_after: datetime) -> bool:
    """Compare timestamps consistently across PostgreSQL and SQLite.

    PostgreSQL preserves timezone-aware DateTime values. SQLite's DateTime
    implementation returns naïve values even when the column is declared
    timezone-aware, so treat those values as UTC for local tests.
    """
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value >= fresh_after


@router.get("/stats")
def get_stats(session: Session = Depends(get_db)) -> dict[str, int]:
    rows = session.execute(select(Task.status, func.count(Task.id)).group_by(Task.status)).all()
    counts = {status: count for status, count in rows}
    fresh_after = datetime.now(timezone.utc) - timedelta(seconds=get_settings().worker_heartbeat_seconds * 3)
    online_workers = int(session.scalar(
        select(func.count()).select_from(Worker).where(
            Worker.status == "ONLINE",
            Worker.last_heartbeat_at >= fresh_after,
        )
    ) or 0)
    return {
        "total_tasks": sum(counts.values()),
        "pending_tasks": counts.get("PENDING", 0),
        "running_tasks": counts.get("RUNNING", 0),
        "retrying_tasks": counts.get("RETRYING", 0),
        "completed_tasks": counts.get("COMPLETED", 0),
        "failed_tasks": counts.get("FAILED", 0),
        "cancelled_tasks": counts.get("CANCELLED", 0),
        "active_workers": online_workers,
    }


@router.get("/workers")
def get_workers(session: Session = Depends(get_db)) -> list[dict]:
    workers = session.scalars(select(Worker).order_by(Worker.worker_id)).all()
    fresh_after = datetime.now(timezone.utc) - timedelta(seconds=get_settings().worker_heartbeat_seconds * 3)
    return [
        {
            "worker_id": worker.worker_id,
            "status": "ONLINE"
            if worker.status == "ONLINE" and _is_fresh_utc(worker.last_heartbeat_at, fresh_after)
            else "OFFLINE",
            "current_task_id": worker.current_task_id,
            "hostname": worker.hostname,
            "processed_tasks": worker.processed_tasks,
            "last_heartbeat_at": worker.last_heartbeat_at,
            "started_at": worker.started_at,
        }
        for worker in workers
    ]
