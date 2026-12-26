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
from search.api import security as search_security
from search.core.config import SearchSettings, get_search_settings
from viewer import main as viewer_main
from viewer.api import security as viewer_security
from viewer.core.config import ViewerSettings, get_viewer_settings
from workbench.governed.dpop import DEFAULT_WINDOW_SECONDS, ReplayStore
from workbench.governed.token_exchange import LakehouseCaller
from workbench.lancekit.registry import DatasetRegistry
from workbench.media.config import MediaSettings
from workbench.media.lifespan import make_media_state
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


class Clock:
    """A registry's clock, which a test moves."""

    def __init__(self) -> None:
        self.now = 1_000.0

    def __call__(self) -> float:
        return self.now


#: Search's model servers for a test that searches by words alone: none is asked, so nothing answers at them.
_NO_MODELS: Final = {"WORKBENCH_EMBED_URL": "http://127.0.0.1:9", "WORKBENCH_RERANK_URL": "http://127.0.0.1:9"}


@contextmanager
def read_as(caller: LakehouseCaller | Callable[[], LakehouseCaller], env: Mapping[str, object], clock: Clock) -> Generator[tuple[TestClient, TestClient]]:
    """The viewer and search over the sources ``env`` declares, every request of theirs read as ``caller`` and their
    datasets held on ``clock``; ``caller`` may be who each request is read as, asked at each. A failure neither names is answered 500, as their pods answer it, and not raised."""
    viewing, searching = ViewerSettings.model_validate(dict(env)), SearchSettings.model_validate({**env, **_NO_MODELS})
    seen, searched = viewer_main.create_viewer_state(viewing), make_media_state(searching)
    seen.registry, searched.registry = DatasetRegistry(viewing, clock=clock), DatasetRegistry(searching, clock=clock)
    viewer, search = viewer_main.create_viewer_app(viewing, seen), search_main.create_search_app(searched, searching)
    reads = (lambda: caller) if isinstance(caller, LakehouseCaller) else caller
    viewer.dependency_overrides[viewer_security._deps.lakehouse_caller] = reads
    search.dependency_overrides[search_security._deps.lakehouse_caller] = reads
    with TestClient(viewer, raise_server_exceptions=False) as views, TestClient(search, raise_server_exceptions=False) as searches:
        yield views, searches
