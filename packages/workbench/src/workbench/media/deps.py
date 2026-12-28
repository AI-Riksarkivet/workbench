"""FastAPI dependency wrappers — the seam between the app and the routers.

Routers depend on these instead of capturing closures or touching ``app.state``.
``StateDep`` hands a router the per-app :class:`AppState`; the search group's
encoder deps live in ``search.api.dependencies`` (each group carries its own).
Tests override via ``app.dependency_overrides``.
"""

from __future__ import annotations

from typing import Annotated

from fastapi import Depends, Query, Request

from workbench.build_slots import BuildSlots
from workbench.lancekit.scans import SCAN_SLOTS
from workbench.lancekit.timed_reads import TimedRead
from workbench.media.state import AppState
from workbench.signals import Bound


def get_state(request: Request) -> AppState:
    """The resources built in lifespan, stashed on ``app.state``."""
    return request.app.state.resources


StateDep = Annotated[AppState, Depends(get_state)]


async def scan_slots(state: StateDep) -> BuildSlots:
    """The pod's slots for a sort and for a read that may scan (`workbench.lancekit.scans.SCAN_SLOTS`): a filter's and an
    item's neighbours' alike. Made on the event loop, so two requests never make two."""
    if not isinstance(state.sort_slots, BuildSlots):
        state.sort_slots = BuildSlots("sort or filter", SCAN_SLOTS, Bound.SORT_OR_FILTER)
    return state.sort_slots


ScanSlotsDep = Annotated[BuildSlots, Depends(scan_slots)]


async def timed_read(state: StateDep) -> TimedRead:
    """The request's one timed read (`workbench.lancekit.timed_reads`), begun once though its route is run once more
    (`workbench.media.read_route`)."""
    return state.searches.of("this search")


TimedReadDep = Annotated[TimedRead, Depends(timed_read)]

#: Optional ``?dataset=`` query param addressing a registry dataset (None = default).
DatasetParam = Annotated[str | None, Query(description="Dataset id (default DB when omitted).")]


# `get_author` / `AuthorDep` (the trusted `X-User` header) lived here and are DELETED. The
# docstring's own promise — "at merge, lance-ns's auth swaps this for the VERIFIED token subject" —
# is the change that removed them: a media service's write routes take `CurrentSubject`, which is
# `anon` with OIDC off and the verified `sub` with it on, with deliberately no header fallback. No service reads `x-user`, so the header means nothing
# anywhere.
