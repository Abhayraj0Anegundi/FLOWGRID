import json
from datetime import datetime
from typing import Any
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, field_validator


def _contains_nul(value: Any) -> bool:
    """Search keys and values for U+0000, which PostgreSQL JSONB cannot store."""
    pending = [value]
    while pending:
        item = pending.pop()
        if isinstance(item, str):
            if "\x00" in item:
                return True
        elif isinstance(item, dict):
            pending.extend(item.keys())
            pending.extend(item.values())
        elif isinstance(item, list):
            pending.extend(item)
    return False


class TaskCreate(BaseModel):
    task_type: str = Field(min_length=3, max_length=100, examples=["demo.echo"])
    payload: dict[str, Any] = Field(default_factory=dict)
    max_attempts: int = Field(default=3, ge=1, le=5)

    @field_validator("payload")
    @classmethod
    def payload_must_be_bounded_json(cls, value: dict[str, Any]) -> dict[str, Any]:
        try:
            encoded = json.dumps(value, allow_nan=False, separators=(",", ":"))
            # Fails on unpaired surrogates, which are not valid Unicode text.
            json.dumps(value, ensure_ascii=False).encode("utf-8")
        except (TypeError, ValueError, RecursionError) as exc:
            raise ValueError("payload must contain valid JSON values") from exc
        if len(encoded.encode("utf-8")) > 32_768:
            raise ValueError("payload must be 32 KB or smaller")
        if _contains_nul(value):
            raise ValueError("payload must not contain null characters")
        return value


class TaskRead(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: UUID
    task_type: str
    status: str
    payload: dict[str, Any]
    result: dict[str, Any] | None
    attempts: int
    max_attempts: int
    error_message: str | None
    created_at: datetime
    updated_at: datetime
    started_at: datetime | None
    completed_at: datetime | None


class TaskList(BaseModel):
    items: list[TaskRead]
    total: int
    limit: int
    offset: int
