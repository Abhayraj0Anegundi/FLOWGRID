from datetime import datetime, timezone
from uuid import UUID

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.models import OutboxMessage, Task, TaskStatus
from app.schemas.task import TaskCreate

ALLOWED_TASK_TYPES = {"demo.echo", "demo.add", "demo.delay", "demo.fail", "demo.fail_once"}


def create_task(session: Session, data: TaskCreate) -> Task:
    if data.task_type not in ALLOWED_TASK_TYPES:
        raise ValueError(f"Unsupported task_type. Choose one of: {', '.join(sorted(ALLOWED_TASK_TYPES))}")
    task = Task(
        task_type=data.task_type,
        status=TaskStatus.PENDING.value,
        payload=data.payload,
        max_attempts=data.max_attempts,
    )
    session.add(task)
    session.flush()
    # Transactional outbox: task and dispatch intent commit atomically.
    session.add(OutboxMessage(task_id=task.id, payload={"task_id": str(task.id)}))
    session.commit()
    session.refresh(task)
    return task


def list_tasks(
    session: Session, *, limit: int, offset: int, status: str | None, task_type: str | None
) -> tuple[list[Task], int]:
    query = select(Task)
    count_query = select(func.count()).select_from(Task)
    if status:
        query = query.where(Task.status == status)
        count_query = count_query.where(Task.status == status)
    if task_type:
        query = query.where(Task.task_type == task_type)
        count_query = count_query.where(Task.task_type == task_type)
    items = list(session.scalars(query.order_by(Task.created_at.desc(), Task.id.desc()).limit(limit).offset(offset)))
    total = int(session.scalar(count_query) or 0)
    return items, total


def cancel_task(session: Session, task_id: UUID) -> Task | None:
    task = session.get(Task, task_id)
    if task is None:
        return None
    if task.status in {TaskStatus.PENDING.value, TaskStatus.RETRYING.value}:
        task.status = TaskStatus.CANCELLED.value
        task.completed_at = datetime.now(timezone.utc)
        task.lease_expires_at = None
        session.commit()
        session.refresh(task)
    elif task.status == TaskStatus.RUNNING.value:
        # A running task is not force-killed. Worker checks this state before persisting its result.
        task.status = TaskStatus.CANCELLED.value
        task.completed_at = datetime.now(timezone.utc)
        session.commit()
        session.refresh(task)
    return task
