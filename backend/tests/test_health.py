def test_health_returns_ok(client):
    response = client.get("/health")
    assert response.status_code == 200
    body = response.json()
    assert body["status"] == "ok"
    assert body["app"] == "FLOWGRID"


def test_health_is_liveness_only(client):
    response = client.get("/health")
    assert response.json()["environment"] == "development"
