"""Settings and helpers that only matter on a hosted deployment."""
import sys
import threading
import time

import pytest

from app import all_in_one
from app.api import rate_limit
from app.core.config import Settings, get_settings


def settings_with(url: str) -> Settings:
    return Settings(database_url=url, redis_url="redis://localhost:6379/0")


@pytest.mark.parametrize("scheme", ["postgres://", "postgresql://"])
def test_provider_database_urls_use_the_installed_driver(scheme):
    url = settings_with(f"{scheme}user:p%40ss@host:5432/db?sslmode=require").database_url
    assert url == "postgresql+psycopg://user:p%40ss@host:5432/db?sslmode=require"


@pytest.mark.parametrize("url", ["postgresql+psycopg://u:p@host/db", "sqlite+pysqlite://"])
def test_explicit_database_drivers_are_left_alone(url):
    assert settings_with(url).database_url == url


@pytest.fixture
def submit_limit(monkeypatch):
    def apply(limit: int):
        monkeypatch.setattr(get_settings(), "submit_limit_per_minute", limit)

    rate_limit._recent.clear()
    yield apply
    rate_limit._recent.clear()


def submit(client):
    return client.post("/api/v1/tasks", json={"task_type": "demo.echo", "payload": {}})


def test_submissions_are_unlimited_by_default(client, submit_limit):
    submit_limit(0)
    assert [submit(client).status_code for _ in range(5)] == [202] * 5


def test_submissions_over_the_limit_are_refused(client, submit_limit):
    submit_limit(2)
    assert [submit(client).status_code for _ in range(2)] == [202, 202]

    refused = submit(client)

    assert refused.status_code == 429
    assert refused.headers["Retry-After"] == "60"
    assert client.get("/api/v1/tasks").json()["total"] == 2


def test_the_limit_clears_after_a_minute(client, submit_limit, monkeypatch):
    submit_limit(1)
    clock = [1000.0]
    monkeypatch.setattr(rate_limit.time, "monotonic", lambda: clock[0])
    assert submit(client).status_code == 202
    assert submit(client).status_code == 429

    clock[0] += 60

    assert submit(client).status_code == 202


def test_api_rejects_write_request_bodies_over_64_kibibytes(client):
    response = client.post(
        "/api/v1/tasks",
        content=b"x" * (64 * 1024 + 1),
        headers={
            "Content-Type": "application/json",
            "Origin": "http://localhost:5173",
        },
    )

    assert response.status_code == 413
    assert response.headers["Access-Control-Allow-Origin"] == "http://localhost:5173"


def test_api_adds_security_headers_and_hsts_for_https_requests(client):
    response = client.get("/health", headers={"x-forwarded-proto": "https"})

    assert response.status_code == 200
    assert response.headers["X-Content-Type-Options"] == "nosniff"
    assert response.headers["X-Frame-Options"] == "DENY"
    assert response.headers["Referrer-Policy"] == "strict-origin-when-cross-origin"
    assert "camera=()" in response.headers["Permissions-Policy"]
    assert response.headers["Strict-Transport-Security"] == "max-age=31536000; includeSubDomains"


def test_all_in_one_runs_one_of_each_service_and_the_requested_workers():
    commands = all_in_one.service_commands(3, "10000")
    assert list(commands) == ["api", "dispatcher", "worker-1", "worker-2", "worker-3"]
    assert commands["api"][-1] == "10000"


def test_all_in_one_restarts_a_process_that_exits_and_stops_cleanly(tmp_path):
    starts = tmp_path / "starts"
    record = f"open({str(starts)!r}, 'a').write('x')"
    stop = threading.Event()
    thread = threading.Thread(
        target=all_in_one.supervise,
        args=({"short-lived": [sys.executable, "-c", record]}, stop, 0.05),
    )
    thread.start()

    deadline = time.monotonic() + 20
    while time.monotonic() < deadline and not (starts.exists() and len(starts.read_text()) >= 2):
        time.sleep(0.05)
    stop.set()
    thread.join(timeout=20)

    assert len(starts.read_text()) >= 2
    assert not thread.is_alive()
