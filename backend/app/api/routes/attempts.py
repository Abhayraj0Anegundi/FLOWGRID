from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.db.session import get_db
from app.models import Task, TaskAttempt

router = APIRouter(prefix="/api/v1/tasks", tags=["tasks"])


@router.get("/{task_id}/attempts")
def get_task_attempts(task_id: UUID, session: Session = Depends(get_db)) -> list[dict]:
    if session.get(Task, task_id) is None:
        raise HTTPException(status_code=404, detail="Task not found")
    attempts = session.scalars(
        select(TaskAttempt).where(TaskAttempt.task_id == task_id).order_by(TaskAttempt.attempt_number)
    ).all()
    return [
        {
            "id": str(attempt.id),
            "attempt_number": attempt.attempt_number,
            "worker_id": attempt.worker_id,
            "status": attempt.status,
            "result": attempt.result,
            "error_message": attempt.error_message,
            "started_at": attempt.started_at,
            "completed_at": attempt.completed_at,
        }
        for attempt in attempts
    ]
