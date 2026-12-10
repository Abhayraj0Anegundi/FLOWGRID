"""A cap on task submissions, for deployments where anyone can reach the API."""
import threading
import time
from collections import deque

from fastapi import HTTPException

from app.core.config import get_settings

WINDOW_SECONDS = 60

# One shared counter, not one per client: client addresses arrive in headers that
# can be forged. It lives in memory, so each API process counts separately.
_recent: deque[float] = deque()
_lock = threading.Lock()


def limit_submissions() -> None:
    limit = get_settings().submit_limit_per_minute
    if not limit:
        return
    now = time.monotonic()
    with _lock:
        while _recent and now - _recent[0] >= WINDOW_SECONDS:
            _recent.popleft()
        if len(_recent) >= limit:
            raise HTTPException(
                status_code=429,
                detail="Too many tasks submitted. Try again in a minute.",
                headers={"Retry-After": str(WINDOW_SECONDS)},
            )
        _recent.append(now)
