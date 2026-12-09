from functools import lru_cache
from typing import TYPE_CHECKING

from app.core.config import get_settings

if TYPE_CHECKING:
    from redis import Redis


@lru_cache
def get_redis() -> "Redis":
    # Lazy import keeps API/unit-test imports independent of Redis availability.
    from redis import Redis

    return Redis.from_url(get_settings().redis_url, decode_responses=True, health_check_interval=30)
