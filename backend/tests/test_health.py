from fastapi.testclient import TestClient

from app.core.config import get_settings
from app.main import create_app


def test_health_returns_ok(client):
    response = client.get("/health")
    assert response.status_code == 200
    body = response.json()
    assert body["status"] == "ok"
    assert body["app"] == "FLOWGRID"


def test_health_is_liveness_only(client):
    response = client.get("/health")
    assert response.json()["environment"] == "development"


def test_the_dashboard_on_another_origin_can_read_health(monkeypatch):
    # In production the dashboard and API are different sites. The dashboard shows
    # the API as healthy only if it can read this exact body.
    dashboard = "https://dashboard.example"
    monkeypatch.setattr(get_settings(), "cors_origins", dashboard)
    monkeypatch.setattr(get_settings(), "environment", "production")
    client = TestClient(create_app())

    preflight = client.options(
        "/health",
        headers={
            "Origin": dashboard,
            "Access-Control-Request-Method": "GET",
            "Access-Control-Request-Headers": "content-type",
        },
    )
    response = client.get("/health", headers={"Origin": dashboard})

    assert preflight.status_code == 200
    assert preflight.headers["access-control-allow-origin"] == dashboard
    assert response.headers["access-control-allow-origin"] == dashboard
    assert response.json() == {"status": "ok", "app": "FLOWGRID", "environment": "production"}
