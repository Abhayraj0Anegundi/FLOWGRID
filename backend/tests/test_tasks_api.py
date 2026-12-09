from datetime import datetime, timedelta, timezone
from uuid import UUID, uuid4


def test_create_task_persists_task_and_outbox(client, db_session_factory):
    from app.models import OutboxMessage, Task

    response = client.post("/api/v1/tasks", json={"task_type": "demo.echo", "payload": {"message": "hello"}})
    assert response.status_code == 202
    body = response.json()
    assert body["status"] == "PENDING"
    assert body["task_type"] == "demo.echo"
    assert body["attempts"] == 0
    with db_session_factory() as session:
        assert session.get(Task, UUID(body["id"])) is not None
        outbox = session.query(OutboxMessage).filter_by(task_id=UUID(body["id"])).one()
        assert outbox.published_at is None


def test_rejects_unknown_task_type(client):
    response = client.post("/api/v1/tasks", json={"task_type": "shell.execute", "payload": {"cmd": "whoami"}})
    assert response.status_code == 422
    assert "Unsupported task_type" in response.json()["detail"]


def test_retrieves_task_and_returns_404_for_unknown_id(client):
    created = client.post("/api/v1/tasks", json={"task_type": "demo.add", "payload": {"a": 2, "b": 3}})
    task_id = created.json()["id"]
    assert client.get(f"/api/v1/tasks/{task_id}").json()["id"] == task_id
    assert client.get(f"/api/v1/tasks/{uuid4()}").status_code == 404


def test_lists_tasks_with_pagination_and_filters(client):
    for value in range(3):
        response = client.post("/api/v1/tasks", json={"task_type": "demo.echo", "payload": {"n": value}})
        assert response.status_code == 202
    page = client.get("/api/v1/tasks?limit=2&offset=1")
    assert page.status_code == 200
    assert page.json()["total"] == 3
    assert len(page.json()["items"]) == 2
    filtered = client.get("/api/v1/tasks?status=PENDING&task_type=demo.echo")
    assert filtered.json()["total"] == 3
    invalid = client.get("/api/v1/tasks?limit=101")
    assert invalid.status_code == 422


def test_cancels_pending_task(client):
    created = client.post("/api/v1/tasks", json={"task_type": "demo.echo", "payload": {}})
    task_id = created.json()["id"]
    cancelled = client.post(f"/api/v1/tasks/{task_id}/cancel")
    assert cancelled.status_code == 200
    assert cancelled.json()["status"] == "CANCELLED"


def test_task_attempt_history_is_empty_before_execution(client):
    created = client.post("/api/v1/tasks", json={"task_type": "demo.echo", "payload": {}})
    task_id = created.json()["id"]
    response = client.get(f"/api/v1/tasks/{task_id}/attempts")
    assert response.status_code == 200
    assert response.json() == []


def test_stats_are_database_backed(client):
    client.post("/api/v1/tasks", json={"task_type": "demo.echo", "payload": {}})
    stats = client.get("/api/v1/stats").json()
    assert stats["total_tasks"] == 1
    assert stats["pending_tasks"] == 1
    assert stats["completed_tasks"] == 0


def test_rejects_payload_larger_than_32_kb(client):
    response = client.post(
        "/api/v1/tasks",
        json={"task_type": "demo.echo", "payload": {"message": "x" * 33_000}},
    )
    assert response.status_code == 422


def test_cancel_unknown_task_returns_404(client):
    assert client.post(f"/api/v1/tasks/{uuid4()}/cancel").status_code == 404


def test_worker_monitoring_handles_timezone_naive_sqlite_timestamps(client, db_session_factory):
    from app.models import Worker

    with db_session_factory() as session:
        session.add_all([
            Worker(worker_id="online-worker", status="ONLINE", hostname="host-a"),
            Worker(worker_id="stopped-worker", status="OFFLINE", hostname="host-b"),
            Worker(
                worker_id="stale-worker",
                status="ONLINE",
                hostname="host-c",
                last_heartbeat_at=datetime.now(timezone.utc) - timedelta(minutes=5),
            ),
        ])
        session.commit()

    workers = client.get("/api/v1/workers")
    assert workers.status_code == 200
    statuses = {worker["worker_id"]: worker["status"] for worker in workers.json()}
    assert statuses == {
        "online-worker": "ONLINE",
        "stopped-worker": "OFFLINE",
        "stale-worker": "OFFLINE",
    }

    stats = client.get("/api/v1/stats")
    assert stats.status_code == 200
    assert stats.json()["active_workers"] == 1
