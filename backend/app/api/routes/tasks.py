from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, status
from sqlalchemy.orm import Session

from app.api.rate_limit import limit_submissions
from app.db.session import get_db
from app.models import Task
from app.schemas.task import TaskCreate, TaskList, TaskRead
from app.services.tasks import ALLOWED_TASK_TYPES, cancel_task, create_task, list_tasks

router = APIRouter(prefix="/api/v1/tasks", tags=["tasks"])


@router.post(
    "",
    response_model=TaskRead,
    status_code=status.HTTP_202_ACCEPTED,
    dependencies=[Depends(limit_submissions)],
)
def submit_task(data: TaskCreate, session: Session = Depends(get_db)) -> Task:
    try:
        return create_task(session, data)
    except ValueError as exc:
        session.rollback()
        raise HTTPException(status_code=422, detail=str(exc)) from exc


@router.get("", response_model=TaskList)
def get_tasks(
    limit: int = Query(default=20, ge=1, le=100),
    offset: int = Query(default=0, ge=0, le=1_000_000_000),
    task_status: str | None = Query(default=None, alias="status"),
    task_type: str | None = Query(default=None),
    session: Session = Depends(get_db),
) -> TaskList:
    valid_statuses = {"PENDING", "RUNNING", "RETRYING", "COMPLETED", "FAILED", "CANCELLED"}
    if task_status and task_status not in valid_statuses:
        raise HTTPException(status_code=422, detail="Invalid task status filter")
    if task_type and task_type not in ALLOWED_TASK_TYPES:
        raise HTTPException(status_code=422, detail="Invalid task type filter")
    items, total = list_tasks(session, limit=limit, offset=offset, status=task_status, task_type=task_type)
    return TaskList(items=items, total=total, limit=limit, offset=offset)


@router.get("/{task_id}", response_model=TaskRead)
def get_task(task_id: UUID, session: Session = Depends(get_db)) -> Task:
    task = session.get(Task, task_id)
    if task is None:
        raise HTTPException(status_code=404, detail="Task not found")
    return task


@router.post("/{task_id}/cancel", response_model=TaskRead)
def request_cancel(
    task_id: UUID,
    session: Session = Depends(get_db),
    _rate_limit: None = Depends(limit_submissions),
) -> Task:
    task = cancel_task(session, task_id)
    if task is None:
        raise HTTPException(status_code=404, detail="Task not found")
    return task
