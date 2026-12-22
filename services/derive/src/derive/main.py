"""The app that ``uvicorn derive.main:app`` serves."""

from __future__ import annotations

from collections.abc import AsyncGenerator
from contextlib import asynccontextmanager

from fastapi import FastAPI

from derive.api import router
from derive.callers import caller_verifier
from derive.config import DeriveSettings, get_derive_settings
from derive.decodes import Decodes
from workbench.app import make_service_app
from workbench.obs import configure_app_logging
from workbench.otel import TelemetrySinks


configure_app_logging(packages=("derive", "workbench"))


def build_app(settings: DeriveSettings | None = None, *, telemetry: TelemetrySinks | None = None) -> FastAPI:
    """`derive` as its pod serves it; ``telemetry`` names other sinks than the OTLP exporters."""
    resolved = settings or get_derive_settings()

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncGenerator[None]:
        app.state.decodes = Decodes(resolved)
        app.state.callers = verifier = caller_verifier(resolved)
        if verifier is not None:
            verifier.start()
        try:
            yield
        finally:
            if verifier is not None:
                verifier.close()

    return make_service_app(title="derive", routers=[], root_routers=[router], lifespan=lifespan, settings=resolved, telemetry=telemetry)


def __getattr__(name: str) -> FastAPI:
    """Build ``app`` when it is first asked for, so that importing this module reads no setting."""
    if name == "app":
        return build_app()
    raise AttributeError(name)
