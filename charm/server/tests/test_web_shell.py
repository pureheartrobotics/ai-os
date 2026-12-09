from __future__ import annotations

from fastapi.testclient import TestClient

from charm_agent.main import WEB_DIR, app


def test_web_dir_exists() -> None:
    assert WEB_DIR.is_dir()
    assert (WEB_DIR / "index.html").is_file()
    assert (WEB_DIR / "app.js").is_file()
    assert (WEB_DIR / "styles.css").is_file()


def test_shell_and_health_routes() -> None:
    client = TestClient(app)
    health = client.get("/health")
    assert health.status_code == 200
    assert health.json()["ok"] is True

    page = client.get("/")
    assert page.status_code == 200
    assert "Charm" in page.text
    assert 'id="holdBtn"' in page.text

    css = client.get("/styles.css")
    assert css.status_code == 200
    assert "--brass" in css.text
