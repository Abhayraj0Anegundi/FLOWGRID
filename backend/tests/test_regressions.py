"""Regression tests for defects found by running the deployed stack."""
import pytest
from sqlalchemy.exc import OperationalError

from app.queue.redis_client import get_redis
from app.workers import runner


@pytest.mark.parametrize(
    "payload_json",
    [
        r'{"message": "a\u0000b"}',
        r'{"a\u0000": 1}',
        r'{"nested": [{"message": "\u0000"}]}',
        r'{"message": "\ud800"}',
        '{"value": NaN}',
        '{"value": 1e999}',
    ],
    ids=["nul-value", "nul-key", "nul-nested", "lone-surrogate", "nan", "infinity"],
)
def test_unstorable_payload_is_rejected_not_a_server_error(client, payload_json):
    response = client.post(
        "/api/v1/tasks",
        content=f'{{"task_type": "demo.echo", "payload": {payload_json}}}',
        headers={"Content-Type": "application/json"},
    )

    assert response.status_code == 422
    assert response.json()["detail"][0]["loc"] == ["body", "payload"]
    assert client.get("/api/v1/tasks").json()["total"] == 0


def test_ordinary_unicode_and_backslash_text_is_still_accepted(client):
    payload = {"emoji": "✓ 🚀", "literal": "\\u0000"}

    response = client.post("/api/v1/tasks", json={"task_type": "demo.echo", "payload": payload})

    assert response.status_code == 202
    assert response.json()["payload"] == payload


def test_oversized_offset_is_rejected(client):
    assert client.get("/api/v1/tasks?offset=100000000000000000000").status_code == 422


def test_redis_client_has_timeouts():
    options = get_redis().connection_pool.connection_kwargs

    assert options["socket_connect_timeout"]
    # Must outlast the worker's 5-second blocking read.
    assert options["socket_timeout"] > 5


def test_worker_loop_survives_a_database_outage(db_session_factory, monkeypatch):
    calls = []

    def register_worker(session, worker_id):
        calls.append(worker_id)
        if len(calls) == 1:
            raise OperationalError("SELECT 1", {}, Exception("database is down"))

    def stop_after_recovering(redis_client, worker_id):
        raise KeyboardInterrupt

    monkeypatch.setattr(runner.signal, "signal", lambda *args: None)
    monkeypatch.setattr(runner.time, "sleep", lambda seconds: None)
    monkeypatch.setattr(runner, "get_redis", lambda: object())
    monkeypatch.setattr(runner, "ensure_consumer_group", lambda redis_client: None)
    monkeypatch.setattr(runner, "get_session_factory", lambda: db_session_factory)
    monkeypatch.setattr(runner, "register_worker", register_worker)
    monkeypatch.setattr(runner, "claim_abandoned_messages", stop_after_recovering)

    runner.run_forever()

    assert len(calls) == 2
