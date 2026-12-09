from fastapi import APIRouter

from app.core.config import get_settings
from app.schemas.health import HealthResponse

router = APIRouter(tags=["health"])


@router.get("/health", response_model=HealthResponse)
def health() -> HealthResponse:
    """Liveness check: confirms the API process is up (no dependency checks)."""
    settings = get_settings()
    return HealthResponse(
        status="ok", app=settings.app_name, environment=settings.environment
    )
