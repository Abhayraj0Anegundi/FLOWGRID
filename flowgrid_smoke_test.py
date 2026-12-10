#!/usr/bin/env python3
"""Run FLOWGRID end-to-end smoke tests against a running local deployment.

Uses only Python's standard library. Does not delete data or modify existing tasks.
"""
from __future__ import annotations

import json
import os
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime

BASE_URL = os.environ.get("FLOWGRID_URL", "http://localhost:8000")
POLL_INTERVAL_SECONDS = 1
TASK_TIMEOUT_SECONDS = 90


def request_json(method: str, path: str, body: dict | None = None) -> dict:
    data = None if body is None else json.dumps(body).encode("utf-8")
    req = urllib.request.Request(
        BASE_URL + path,
        data=data,
        method=method,
        headers={"Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=10) as response:
            raw = response.read().decode("utf-8")
            return json.loads(raw) if raw else {}
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"{method} {path} returned HTTP {exc.code}: {detail}") from exc
    except urllib.error.URLError as exc:
        raise RuntimeError(f"Cannot reach {BASE_URL}: {exc.reason}") from exc


def submit_and_wait(task_type: str, payload: dict, max_attempts: int, expected_status: str,
                    expected_attempts: int) -> tuple[bool, dict]:
    created = request_json("POST", "/api/v1/tasks", {
        "task_type": task_type,
        "payload": payload,
        "max_attempts": max_attempts,
    })
    task_id = created.get("id")
    if not task_id:
        raise RuntimeError(f"{task_type}: API did not return a task ID: {created}")

    deadline = time.monotonic() + TASK_TIMEOUT_SECONDS
    latest = created
    while time.monotonic() < deadline:
        latest = request_json("GET", f"/api/v1/tasks/{task_id}")
        status = latest.get("status")
        if status in {"COMPLETED", "FAILED", "CANCELLED"}:
            break
        time.sleep(POLL_INTERVAL_SECONDS)
    else:
        return False, {
            "task_type": task_type,
            "id": task_id,
            "status": latest.get("status"),
            "attempts": latest.get("attempts"),
            "reason": f"Timed out after {TASK_TIMEOUT_SECONDS}s",
        }

    passed = (
        latest.get("status") == expected_status
        and latest.get("attempts") == expected_attempts
    )
    return passed, {
        "task_type": task_type,
        "id": task_id,
        "status": latest.get("status"),
        "attempts": latest.get("attempts"),
        "result": latest.get("result"),
        "error_message": latest.get("error_message"),
        "expected_status": expected_status,
        "expected_attempts": expected_attempts,
    }


def main() -> int:
    print("FLOWGRID automated smoke tests")
    print(f"Target: {BASE_URL}")
    print(f"Started: {datetime.now().astimezone().isoformat()}")
    print("-" * 60)

    try:
        openapi = request_json("GET", "/openapi.json")
        print(f"API preflight: reachable (OpenAPI paths: {len(openapi.get('paths', {}))})")
    except Exception as exc:
        print(f"API preflight failed: {exc}")
        print("No test tasks were submitted.")
        return 1

    tests = [
        ("demo.echo", {"message": "FLOWGRID automated smoke test"}, 3, "COMPLETED", 1),
        ("demo.fail_once", {}, 3, "COMPLETED", 2),
        ("demo.fail", {}, 3, "FAILED", 3),
    ]

    results = []
    for task_type, payload, max_attempts, expected_status, expected_attempts in tests:
        print(f"\nRunning {task_type} ...")
        try:
            passed, result = submit_and_wait(
                task_type, payload, max_attempts, expected_status, expected_attempts
            )
            results.append(passed)
            print(("PASS" if passed else "FAIL") + ": " + json.dumps(result, indent=2))
        except Exception as exc:
            results.append(False)
            print(f"FAIL: {task_type}: {exc}")

    print("\n" + "=" * 60)
    print(f"RESULT: {sum(results)}/{len(results)} tests passed")
    print("Existing tasks and database records were not deleted or reset.")
    return 0 if all(results) else 1


if __name__ == "__main__":
    sys.exit(main())
