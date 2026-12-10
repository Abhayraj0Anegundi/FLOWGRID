from datetime import datetime
from typing import Literal

from pydantic import BaseModel


class HealthResponse(BaseModel):
    status: str
    app: str
    environment: str


class DispatcherHealthResponse(BaseModel):
    status: Literal["healthy", "unhealthy", "not_monitored"]
    detail: str
    last_heartbeat_at: datetime | None
    stale_after_seconds: int | None
