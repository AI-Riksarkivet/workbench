"""DI aliases for the viewer service — the lance-ns ``api/dependencies.py`` convention.

Annotated aliases over ``app.state`` come from the shared kernel; service-specific
deps live here beside them.
"""

from typing import Annotated

from fastapi import Depends

from viewer.api.security import SettingsDep
from workbench.build_slots import BuildSlots
from workbench.media.deps import DatasetParam, StateDep


async def derived_slots(state: StateDep, settings: SettingsDep) -> BuildSlots:
    """The pod's derived build slots (``VIEWER_DERIVED_BUILDS``), which every cold derived build takes one of: the plain
    table's views and the knowledge graph's engine alike. Made on the event loop, so two requests never make two."""
    if not isinstance(state.derived_slots, BuildSlots):
        state.derived_slots = BuildSlots("derived view", settings.derived_builds)
    return state.derived_slots


DerivedSlotsDep = Annotated[BuildSlots, Depends(derived_slots)]


__all__ = ["DatasetParam", "DerivedSlotsDep", "StateDep", "derived_slots"]
