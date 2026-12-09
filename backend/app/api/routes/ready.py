from fastapi import APIRouter, HTTPException
from sqlalchemy import text

from app.db.session import get_session_factory
from app.queue.redis_client import get_redis

router = APIRouter(tags=["health"])


@router.get("/ready")
def readiness() -> dict[str, str]:
    checks: dict[str, str] = {}
    try:
        with get_session_factory()() as session:
            session.execute(text("SELECT 1"))
        checks["postgres"] = "ok"
    except Exception:
        checks["postgres"] = "error"
    try:
        get_redis().ping()
        checks["redis"] = "ok"
    except Exception:
        checks["redis"] = "error"
    if any(value != "ok" for value in checks.values()):
        raise HTTPException(status_code=503, detail={"status": "not_ready", "checks": checks})
    return {"status": "ready", **checks}
