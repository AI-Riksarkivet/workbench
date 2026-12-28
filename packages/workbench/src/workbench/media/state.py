"""Shared, app-wide resources built in lifespan and read via DI.

``AppState`` lives on ``app.state.resources`` and is reached through the ``StateDep`` dependency — routers never touch
``app.state`` directly. Data resolution goes through :func:`dataset_handle` (the multi-dataset registry), which the
state opens when it is built, before the service reports ready.

What stays unbuilt until first use, and why: a dataset's handle is the CALLER's (opened on their token, cached for them
alone), so no handle can be opened before a caller asks; the model clients (``embedder``, ``reranker``) belong to model
servers a deployment may not run, and the embedder's query dimension is read from the caller's dataset.
"""

from __future__ import annotations

import logging
from typing import TYPE_CHECKING, Any, Protocol, runtime_checkable

import httpx
from pydantic import BaseModel, ConfigDict, Field

from workbench.lancekit.answers import Answers
from workbench.lancekit.registry import DatasetRegistry
from workbench.lancekit.timed_reads import TimedReads
from workbench.media.config import MediaSettings


if TYPE_CHECKING:
    from workbench.governed.token_exchange import LakehouseCaller
    from workbench.lancekit.registry import DatasetHandle

logger = logging.getLogger(__name__)


@runtime_checkable
class ModelClient(Protocol):
    """A model server's client as the media plane holds it: what the shared lifespan calls on it at shutdown.

    Search fills the slots with its own clients (`search.services.clients`) and reads them as their own types.
    """

    def close(self) -> None: ...


class AppState(BaseModel):
    """Per-app resource handles + lazy vLLM client cache.

    The Lance handles aren't Pydantic-validatable, hence
    ``arbitrary_types_allowed``. ``embedder``/``reranker`` are mutable slots that
    :mod:`search.services.clients` fills on first use and reuses thereafter. ``settings``
    carries the typed app config, read fresh per state.
    """

    model_config = ConfigDict(arbitrary_types_allowed=True)

    # Required, per state: there is no default catalog to read, and a default built from the process environment would
    # bind every state in the process to one configuration. A service passes its own (`make_media_state`).
    settings: MediaSettings
    #: The dataset registry, the one resolution path, built with the state from its settings: building it opens no source.
    registry: DatasetRegistry = Field(default_factory=lambda fields: DatasetRegistry(fields["settings"]))
    embedder: ModelClient | None = None
    reranker: ModelClient | None = None
    # One HTTP connection pool per process (health pings) — never per-request.
    http: httpx.Client | None = None
    #: Every data answer this app keeps, within its settings' one memory budget (`workbench.lancekit.answers`).
    answers: Answers = Field(default_factory=lambda fields: Answers(fields["settings"].answer_bytes))
    # The slots a derived view's build takes (workbench.build_slots.BuildSlots), made on the first build from the viewer's
    # settings: a count of builds under way, which opens nothing; only the app's event loop touches it.
    derived_slots: Any | None = None
    # The slots a sorted or filtered page takes (workbench.build_slots.BuildSlots, `workbench.lancekit.scans.SCAN_SLOTS`),
    # made on the first page of rows by the event loop, as the derived slots are.
    sort_slots: Any | None = None
    #: The text searches and the lists of like rows under way, each bounded in time (`workbench.lancekit.timed_reads`).
    searches: TimedReads = Field(default_factory=TimedReads)
    # The slots a read of `derive`'s answer takes (`viewer.core.config.DERIVE_READS`), made as the derived slots are.
    derive_slots: Any | None = None
    # The viewer's own opens of the tables its signed media URLs name (viewer.services.signed_media.ServiceReads), built
    # with the viewer's state (`viewer.main.create_viewer_state`).
    service_reads: Any | None = None
    # The viewer's signer of media links (viewer.services.signed_media.MediaLinks), on its secret store session; ``None``
    # where the viewer names no transit key, and in every other service.
    media_links: Any | None = None


def dataset_handle(
    state: AppState, dataset_id: str | None, caller: LakehouseCaller, *, known_revision: int | None = None, at: list[str] | None = None
) -> DatasetHandle:
    """Resolve a dataset by id, as the caller, through the registry (``None`` is the configured default). A
    ``known_revision`` is the revision of the dataset's person-set descriptor the caller saw a save or a clear answer
    (`workbench.lancekit.registry.DatasetRegistry.get`). ``at`` is the door's ``at=`` values
    (`workbench.lancekit.read_at`): where it names any, the handle answered reads each table at the version named
    (`workbench.lancekit.registry.PinnedHandle`): a malformed value is a 422, and versions that are not the dataset's any
    more (a version cleanup removed, a table made again or no longer listed, one its description names that they predate) a
    410.

    ``caller`` is the person the catalog reads the dataset for, on their own token; the handle is theirs alone.
    The one resolution path every media route shares; an unknown id or an invalid descriptor is a ``NotFoundError``, so
    the RFC 9457 handler renders a clean 404.
    """
    from workbench.exceptions import NotFoundError
    from workbench.lancekit.read_at import ReadAt
    from workbench.lancekit.registry import UnknownDatasetError

    read_at = ReadAt.parse(at)
    try:
        handle = state.registry.get(dataset_id, caller, known_revision=known_revision) if dataset_id else state.registry.default(caller)
    except UnknownDatasetError as exc:
        raise NotFoundError(str(exc)) from exc
    except ValueError as exc:  # invalid/missing descriptor — a config problem, not a 500
        raise NotFoundError(str(exc)) from exc
    return handle if read_at is None else handle.at(read_at)
