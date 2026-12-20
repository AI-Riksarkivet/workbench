"""DI aliases for the viewer service — the lance-ns ``api/dependencies.py`` convention.

Annotated aliases over ``app.state`` come from the shared kernel; service-specific
deps live here beside them.
"""

from typing import Annotated

from fastapi import Depends

from viewer.api.security import SettingsDep
from viewer.core.config import DERIVE_READS
from workbench.build_slots import BuildSlots
from workbench.media.deps import DatasetParam, StateDep


async def derived_slots(state: StateDep, settings: SettingsDep) -> BuildSlots:
    """The pod's derived build slots (``VIEWER_DERIVED_BUILDS``), which every cold derived build takes one of: the plain
    table's views and the knowledge graph's engine alike. Made on the event loop, so two requests never make two."""
    if not isinstance(state.derived_slots, BuildSlots):
        state.derived_slots = BuildSlots("derived view", settings.derived_builds)
    return state.derived_slots


async def derive_slots(state: StateDep) -> BuildSlots:
    """The pod's slots for reading one of `derive`'s answers (`viewer.core.config.DERIVE_READS`), which every cold waveform,
    sample levels and spectrogram read takes one of. Made on the event loop, as the derived slots are."""
    if not isinstance(state.derive_slots, BuildSlots):
        state.derive_slots = BuildSlots("derive answer", DERIVE_READS)
    return state.derive_slots


DerivedSlotsDep = Annotated[BuildSlots, Depends(derived_slots)]


__all__ = ["DatasetParam", "DerivedSlotsDep", "StateDep", "derive_slots", "derived_slots"]
