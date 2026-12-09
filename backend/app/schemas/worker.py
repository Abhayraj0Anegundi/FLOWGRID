from datetime import datetime

from pydantic import BaseModel, ConfigDict


class WorkerRead(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    worker_id: str
    status: str
    current_task_id: str | None
    hostname: str
    processed_tasks: int
    last_heartbeat_at: datetime
    started_at: datetime
