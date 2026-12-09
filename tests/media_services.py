"""Each media service's real app (the viewer, search, the annotator), run on settings a test names.

`running` builds the app the pod serves (`<service>.main.build_app`) on those settings, and points the two places that
read the service's settings outside the app at them too: its lifespan, which reads them when it starts
(`<service>.main._settings`), and its doors' settings dependency. ``telemetry`` names the sinks the service exports to,
the SDK's in-memory ones in a test (`tests.telemetry_sinks.MemorySinks`). Its DPoP proofs are kept in this process
(`proofs_in_memory`): a service with sign-in on is given no store by default and refuses to start.
"""

from __future__ import annotations

from collections.abc import Callable, Generator, Mapping
from contextlib import contextmanager
from typing import Final

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from annotator import main as annotator_main
from annotator.core.config import AnnotatorSettings, get_annotator_settings
from search import main as search_main
from search.core.config import SearchSettings, get_search_settings
from viewer import main as viewer_main
from viewer.core.config import ViewerSettings, get_viewer_settings
from workbench.governed.dpop import DEFAULT_WINDOW_SECONDS, ReplayStore
from workbench.media.config import MediaSettings
from workbench.otel import TelemetrySinks


#: The media services, by the name each exports its telemetry under.
SERVICES: Final = ("viewer", "search", "annotator")


class _Service:
    def __init__(self, settings: type[MediaSettings], getter: Callable[[], MediaSettings], module: object, build: Callable[..., FastAPI]) -> None:
        self.settings, self.getter, self.module, self.build = settings, getter, module, build


_SERVICES: Final = {
    "viewer": _Service(ViewerSettings, get_viewer_settings, viewer_main, viewer_main.build_app),
    "search": _Service(SearchSettings, get_search_settings, search_main, search_main.build_app),
    "annotator": _Service(AnnotatorSettings, get_annotator_settings, annotator_main, annotator_main.build_app),
}


@contextmanager
def proofs_in_memory(app: FastAPI) -> Generator[ReplayStore]:
    """Hand ``app``'s lifespan a DPoP proofs record kept in this process alone, where the pod's names the shared
    database; taken back after, since a service's module-level app outlives one test."""
    store = ReplayStore(window_seconds=DEFAULT_WINDOW_SECONDS)
    app.state.proof_replays = store
    try:
        yield store
    finally:
        del app.state.proof_replays


def built(service: str, env: Mapping[str, object], monkeypatch: pytest.MonkeyPatch, *, telemetry: TelemetrySinks | None = None) -> FastAPI:
    """``service``'s app on the settings ``env`` names, its lifespan not yet entered and given no proofs store."""
    chosen = _SERVICES[service]
    settings = chosen.settings.model_validate(dict(env))
    monkeypatch.setattr(chosen.module, f"get_{service}_settings", lambda: settings)
    app = chosen.build(settings, telemetry=telemetry)
    app.dependency_overrides[chosen.getter] = lambda: settings
    return app


@contextmanager
def running(service: str, env: Mapping[str, object], monkeypatch: pytest.MonkeyPatch, *, telemetry: TelemetrySinks | None = None) -> Generator[TestClient]:
    """``service``'s app on the settings ``env`` names, its lifespan entered, its DPoP proofs kept in memory."""
    app = built(service, env, monkeypatch, telemetry=telemetry)
    with proofs_in_memory(app), TestClient(app) as client:
        yield client
