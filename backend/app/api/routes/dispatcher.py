import logging

from fastapi import APIRouter, Depends
from sqlalchemy.orm import Session

from app.db.session import get_db
from app.schemas.health import DispatcherHealthResponse
from app.services.dispatcher_health import dispatcher_health, stale_after_seconds

logger = logging.getLogger("flowgrid.api.dispatcher")

router = APIRouter(prefix="/api/v1", tags=["operations"])


@router.get("/dispatcher", response_model=DispatcherHealthResponse)
def get_dispatcher_health(session: Session = Depends(get_db)) -> DispatcherHealthResponse:
    """Dispatcher health, judged from the heartbeat it writes to PostgreSQL."""
    try:
        return dispatcher_health(session)
    except Exception:
        logger.exception("Could not read the dispatcher heartbeat")
        return DispatcherHealthResponse(
            status="unhealthy",
            detail="Heartbeat could not be read",
            last_heartbeat_at=None,
            stale_after_seconds=stale_after_seconds(),
        )
