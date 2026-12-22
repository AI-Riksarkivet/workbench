"""The app a test builds around its own state answers errors as the deployed app does."""

from __future__ import annotations

from fastapi.testclient import TestClient
from lance_namespace import UnauthenticatedError

from search.main import create_search_app
from workbench.media.config import MediaSettings
from workbench.media.state import AppState


def test_the_test_seam_app_maps_the_same_errors_production_does() -> None:
    app = create_search_app(AppState(settings=MediaSettings()))

    @app.get("/_probe_unauthenticated")
    async def _raise() -> None:
        raise UnauthenticatedError("expired token")

    response = TestClient(app, raise_server_exceptions=False).get("/_probe_unauthenticated")
    assert response.status_code == 401, response.text
    assert response.headers["content-type"].startswith("application/problem+json"), response.headers
    assert response.json()["title"] == "UnauthenticatedError", response.json()
