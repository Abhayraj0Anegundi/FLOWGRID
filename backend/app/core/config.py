from functools import lru_cache

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    """Runtime configuration loaded from environment variables or .env."""

    model_config = SettingsConfigDict(
        env_file=".env", env_file_encoding="utf-8", extra="ignore"
    )

    app_name: str = "FLOWGRID"
    environment: str = "development"
    debug: bool = False
    database_url: str = Field(..., min_length=1)
    redis_url: str = Field(..., min_length=1)
    queue_stream: str = "flowgrid:tasks"
    queue_group: str = "flowgrid-workers"
    worker_name: str = "local-worker"
    # 0 turns dispatcher monitoring off.
    dispatcher_heartbeat_seconds: int = Field(default=5, ge=0, le=120)
    worker_heartbeat_seconds: int = Field(default=10, ge=2, le=120)
    worker_lease_seconds: int = Field(default=60, ge=10, le=3600)
    retry_base_seconds: int = Field(default=3, ge=1, le=300)
    cors_origins: str = "http://localhost:5173,http://127.0.0.1:5173"

    @property
    def cors_origin_list(self) -> list[str]:
        return [origin.strip() for origin in self.cors_origins.split(",") if origin.strip()]


@lru_cache
def get_settings() -> Settings:
    return Settings()
