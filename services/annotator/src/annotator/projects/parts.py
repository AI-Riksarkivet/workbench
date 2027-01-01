"""A project's items read a part at a time: what a publish and an export build their rows from (ADR 0038, 0039).

A run reads the project twice and never holds it. The first read takes every item once and keeps only what the whole
says (`annotator.projects.publish.Planner`): its counts, its sources and where each batch of rows starts. The second
reads one batch's items, makes them the Arrow table that batch is sent as, and lets them go. So what a run holds is a part
of the project's items and one batch, whatever the project's size.

A part is a transaction of its own (`AnnotatorStore.publish_part`), ended before its items are parsed, so none is open
while the lakehouse or a store is waited for. Parsing and building rows runs in a thread: a part is some ten thousand
labels, and the requests beside the run are served meanwhile.
"""

from __future__ import annotations

import asyncio
import time
from collections import deque
from collections.abc import AsyncGenerator, Awaitable, Callable
from datetime import datetime
from typing import TYPE_CHECKING, Final

import pyarrow as pa

from annotator.projects.models import AnnotationProject, Draft, PublishBatch, Task
from annotator.projects.publish import BatchRows, Planner, PublishPlan
from workbench.media.memory import release_memory


if TYPE_CHECKING:
    from annotator.state.store import AnnotatorStore, StoredItem


#: The most stored bytes of items one part holds, an item past it being a part of its own. Cut by bytes and not by items:
#: one item's labels may be 8 MiB (`annotator.state.store.MAX_DRAFT_BYTES`).
PART_BYTES: Final = 4 * 1024 * 1024


async def _parts(store: AnnotatorStore, project_id: str, first_task: str, part_bytes: int) -> AsyncGenerator[deque[StoredItem]]:
    """The project's items from ``first_task`` on, in task-id order, a part at a time."""
    start, inclusive = first_task, True
    while part := await store.publish_part(project_id, start, inclusive=inclusive, budget=part_bytes):
        start, inclusive = part[-1].task_id, False
        yield part


def _take(part: deque[StoredItem], take: Callable[[Task, Draft | None], None], enough: Callable[[], bool]) -> None:
    """Give the part's items to ``take`` one after another, each let go of once it was taken."""
    while part and not enough():
        take(*part.popleft().read())
    let_go()


#: How often the first read says how many items it took: as often as an open page asks.
SAID_EVERY_S: Final = 2.0


async def plan_items(
    store: AnnotatorStore,
    project: AnnotationProject,
    *,
    publish_id: str,
    published_at: datetime,
    batch_bytes: int,
    part_bytes: int = PART_BYTES,
    took: Callable[[int], Awaitable[None]] | None = None,
) -> PublishPlan:
    """The first read: every item once, ``took`` told every :data:`SAID_EVERY_S` how many that is so far.

    Raises:
        PublishRefusal: The items cannot be published.
    """
    planner = Planner(project, publish_id=publish_id, published_at=published_at, batch_bytes=batch_bytes)
    read, said = 0, time.monotonic()
    async for part in _parts(store, project.project_id, "", part_bytes):
        read += len(part)
        await asyncio.to_thread(_take, part, planner.take, lambda: False)
        if took is not None and time.monotonic() - said >= SAID_EVERY_S:
            await took(read)
            said = time.monotonic()
    return planner.plan()


async def batch_table(
    store: AnnotatorStore,
    project: AnnotationProject,
    batch: PublishBatch,
    *,
    publish_id: str,
    published_at: datetime,
    metadata: dict[str, str],
    part_bytes: int = PART_BYTES,
) -> pa.Table | None:
    """The second read: one batch's rows, from the item that holds its first. None where the project's items no longer
    hold as many as were planned."""
    rows = BatchRows(project, batch, publish_id=publish_id, published_at=published_at)
    async for part in _parts(store, project.project_id, batch.first_task, part_bytes):
        await asyncio.to_thread(_take, part, rows.take, lambda: rows.whole)
        if rows.whole:
            break
    return await asyncio.to_thread(rows.table, metadata) if rows.whole else None


def let_go() -> None:
    """Give back what a part or a batch freed. The allocators keep it otherwise, in each thread that parsed one, so that a run
    weighed what its parts held together."""
    pa.default_memory_pool().release_unused()
    release_memory()
