from functools import lru_cache
from typing import TYPE_CHECKING

from app.core.config import get_settings

if TYPE_CHECKING:
    from redis import Redis


@lru_cache
def get_redis() -> "Redis":
    # Lazy import keeps API/unit-test imports independent of Redis availability.
    from redis import Redis

    # Without timeouts, an unresponsive Redis blocks callers indefinitely.
    # socket_timeout must stay longer than the worker's 5-second XREADGROUP block.
    return Redis.from_url(
        get_settings().redis_url,
        decode_responses=True,
        health_check_interval=30,
        socket_connect_timeout=3,
        socket_timeout=10,
    )
