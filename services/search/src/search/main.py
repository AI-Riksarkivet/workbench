"""The search service's app, built from the environment's settings as this module is imported."""

from __future__ import annotations

import logging

from fastapi import FastAPI

from search.api.v1.router import router as api_router
from search.core.config import SearchSettings, get_search_settings
from search.core.rate_limit import limiter, register_rate_limiting
from workbench.media.app import build_media_app
from workbench.media.config import MediaSettings
from workbench.media.lifespan import make_media_lifespan
from workbench.media.state import AppState
from workbench.obs import configure_app_logging
from workbench.otel import TelemetrySinks


logger = logging.getLogger(__name__)

configure_app_logging(packages=("search", "workbench"))


def _settings() -> MediaSettings:
    """The settings a start runs on, looked up by name at each start so that a test can replace the getter."""
    return get_search_settings()


#: Puts the token verifier and the OpenFGA client on ``app.state``. With sign-in on, every route answers 503 without them.
lifespan = make_media_lifespan(
    _settings,
    service="search",
    closes=lambda state: (state.http, state.embedder, state.reranker),
)


def _with_rate_limiting(app: FastAPI) -> FastAPI:
    register_rate_limiting(app, limiter)
    return app


def build_app(settings: SearchSettings | None = None, *, telemetry: TelemetrySinks | None = None) -> FastAPI:
    """Search as the pod serves it, with its lifespan; ``telemetry`` names other sinks than the OTLP exporters."""
    return _with_rate_limiting(
        build_media_app(
            title="search", settings=settings or get_search_settings(), routers=[api_router], lifespan=lifespan, telemetry=telemetry, summarise_reads=True
        )
    )


app = build_app()


def create_search_app(state: AppState, settings: SearchSettings | None = None) -> FastAPI:
    """Search over ``state`` that the caller opens and closes, with no lifespan of its own."""
    test_app = _with_rate_limiting(build_media_app(title="search", settings=settings or get_search_settings(), routers=[api_router], summarise_reads=True))
    test_app.state.resources = state
    return test_app
