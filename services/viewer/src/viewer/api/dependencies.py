"""DI aliases for the viewer service — the lance-ns ``api/dependencies.py`` convention.

Annotated aliases over ``app.state`` come from the shared kernel; service-specific
deps live here beside them.
"""

from typing import Annotated

from fastapi import Depends, Query

from viewer.api.security import SettingsDep
from viewer.core.config import DERIVE_READS
from viewer.services.plain_rows import SORT_SLOTS
from workbench.build_slots import BuildSlots
from workbench.media.deps import DatasetParam, StateDep
from workbench.signals import Bound


async def derived_slots(state: StateDep, settings: SettingsDep) -> BuildSlots:
    """The pod's derived build slots (``VIEWER_DERIVED_BUILDS``), which every cold derived build takes one of: the plain
    table's views, the knowledge graph and a person's query alike. Made on the event loop, so two requests never make two."""
    if not isinstance(state.derived_slots, BuildSlots):
        state.derived_slots = BuildSlots("derived view", settings.derived_builds, Bound.DERIVED_BUILDS)
    return state.derived_slots


async def derive_slots(state: StateDep) -> BuildSlots:
    """The pod's slots for reading one of `derive`'s answers (`viewer.core.config.DERIVE_READS`), which every cold waveform,
    sample levels and spectrogram read takes one of. Made on the event loop, as the derived slots are."""
    if not isinstance(state.derive_slots, BuildSlots):
        state.derive_slots = BuildSlots("derive answer", DERIVE_READS, Bound.DERIVE_READS)
    return state.derive_slots


async def scan_slots(state: StateDep) -> BuildSlots:
    """The pod's slots for a sort and for a read no index answers (`viewer.services.plain_rows.SORT_SLOTS`): a filter's
    and an item's neighbours' alike. Made on the event loop, as the derived slots are."""
    if not isinstance(state.sort_slots, BuildSlots):
        state.sort_slots = BuildSlots("sort or filter", SORT_SLOTS, Bound.SORT_OR_FILTER)
    return state.sort_slots


ScanSlotsDep = Annotated[BuildSlots, Depends(scan_slots)]
DerivedSlotsDep = Annotated[BuildSlots, Depends(derived_slots)]

#: A document's key, which the dataset's identity then judges (`workbench.lancekit.keys.validate_doc_key`). In the query,
#: never in a path: a key is any text, and a slash ends a path's segment however it is written, since a server decodes
#: ``%2F`` before it routes and a gateway may refuse it outright (Traefik answers 404).
DocKeyParam = Annotated[str, Query(alias="key", min_length=1, description="The document's key, as text.")]


__all__ = ["DatasetParam", "DerivedSlotsDep", "DocKeyParam", "ScanSlotsDep", "StateDep", "derive_slots", "derived_slots", "scan_slots"]
