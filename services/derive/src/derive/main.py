"""`derive`'s entry: ``uvicorn derive.main:app``.

Built by the app factory every workbench service is built by (`workbench.app.make_service_app`): its probes, drain,
body cap, request log, problem bodies and telemetry. Its lifespan starts the caller verifier's key-set refresher and
stops it; there is nothing else to open, because `derive` holds no session, no pool and no credential (ADR 0043).
"""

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
    """`derive` as the pod serves it; ``telemetry`` names other sinks than the OTLP exporters."""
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
    """``app``, built on first access from the environment, so importing this module reads no setting."""
    if name == "app":
        return build_app()
    raise AttributeError(name)
