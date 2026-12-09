"""Safe, deterministic handlers used to demonstrate task execution."""
import time
from typing import Any


class TaskExecutionError(Exception):
    pass


def execute_task(task_type: str, payload: dict[str, Any], attempt: int) -> dict[str, Any]:
    if task_type == "demo.echo":
        return {"echo": payload, "message": "Task executed successfully."}
    if task_type == "demo.add":
        left, right = payload.get("a"), payload.get("b")
        if isinstance(left, bool) or isinstance(right, bool) or not isinstance(left, (int, float)) or not isinstance(right, (int, float)):
            raise TaskExecutionError("demo.add requires numeric payload fields 'a' and 'b'.")
        return {"a": left, "b": right, "sum": left + right}
    if task_type == "demo.delay":
        seconds = payload.get("seconds", 2)
        if isinstance(seconds, bool) or not isinstance(seconds, (int, float)) or not 0 <= seconds <= 10:
            raise TaskExecutionError("demo.delay seconds must be a number between 0 and 10.")
        time.sleep(seconds)
        return {"delayed_seconds": seconds, "message": "Delay completed."}
    if task_type == "demo.fail":
        raise TaskExecutionError("Controlled demo failure requested by demo.fail.")
    if task_type == "demo.fail_once":
        if attempt == 1:
            raise TaskExecutionError("Controlled first-attempt failure; retry should succeed.")
        return {"message": "Succeeded after a controlled first-attempt failure.", "attempt": attempt}
    raise TaskExecutionError(f"Unsupported task type: {task_type}")
