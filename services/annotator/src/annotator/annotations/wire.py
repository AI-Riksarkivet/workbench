"""Arrow-IPC serving — the canvas's READ of a unit's work.

The canvas's engine consumes Arrow IPC directly (zero-copy geometry views), so the task's draft, the one store of its
work in progress, is served as an Arrow IPC stream of rows (`annotator.annotations.work.wire_table`), the same wire
format the atlas's ``/points`` uses, every timed row in its item's time base, which the metadata names
(`annotator.annotations.work.wire_table`). ``X-Annotations-Version`` is the draft's revision (0 before the first save), which
a save echoes as its ``base_version``.

``since`` answers only the rows that changed after a revision the reader holds, and the ids gone since it, so a canvas
moves its rows to the revision a save wrote (or another person's) without reading the whole work again
(`docs/design/data-path.md` §7, the label layer).
"""

from __future__ import annotations

import json
from typing import TYPE_CHECKING, Annotated

from fastapi import APIRouter, Query, Response
from starlette.concurrency import run_in_threadpool

from annotator.annotations.access import ReadableUnit, UnitKey
from annotator.annotations.unit import parse_unit
from annotator.annotations.work import wire_table
from annotator.api.dependencies import StoreDep
from annotator.api.security import READS_DATASET, CallerDep
from annotator.corpus import resolve
from annotator.item_time import known_time_base
from workbench.arrow_ipc import ARROW_STREAM_MEDIA_TYPE, encode_arrow_stream
from workbench.exceptions import NotFoundError, ValidationError
from workbench.media.deps import DatasetParam, StateDep


if TYPE_CHECKING:
    from annotator.annotations.unit import Unit
    from annotator.projects.models import Draft
    from workbench.media_time import TimeBase


router = APIRouter(tags=["annotate"])


@router.get("/annotations/{key:path}", dependencies=[READS_DATASET])
async def annotations(
    caller: CallerDep,
    state: StateDep,
    store: StoreDep,
    task: ReadableUnit,
    key: UnitKey,
    dataset: DatasetParam = None,
    version: Annotated[int | None, Query(ge=1, description="Read a past save of the work, as the history keeps it.")] = None,
    since: Annotated[int | None, Query(ge=0, description="Read only the rows changed after this revision, and the ids gone since.")] = None,
) -> Response:
    """Arrow IPC stream of a task's work on its unit (`annotator.annotations.access`): its draft, never another task's,
    even of the same unit.

    The key's segments pair with the dataset's identity fields (`annotator.annotations.unit`), which head every row.
    ``version`` reads a past save from the task's history (a 404 for one it does not keep); omitted, the draft now.
    ``since`` reads the draft now as the rows that differ from that revision's (a new row, a changed one, one whose links
    changed) with the ids that revision held and the draft no longer does in the metadata's ``deleted`` (a JSON list); a
    404 for a revision the history does not keep, or one the work has not reached."""
    corpus = await run_in_threadpool(resolve, state, dataset, caller)
    unit = parse_unit(corpus.declared, corpus.handle.descriptor.tables, key)
    time_base = await known_time_base(store, task, state, dataset, caller)
    if since is not None:
        if version is not None:
            raise ValidationError("a read names a past save or the changes since one, not both")
        draft = await store.get_draft(task.task_id)
        now = draft.revision if draft else 0
        before = draft if since == now else (None if since == 0 else await store.draft_at(task.task_id, since))
        if since > now or (since != 0 and before is None):
            raise NotFoundError(f"annotations version {since} not found: this item's history does not keep it", extensions={"task": task.task_id})
        return await run_in_threadpool(_changes, unit, task.task_id, before, draft, now, since, time_base)
    if version is not None:
        past = await store.draft_at(task.task_id, version)
        if past is None:
            raise NotFoundError(f"annotations version {version} not found: this item's history does not keep it", extensions={"task": task.task_id})
        return await run_in_threadpool(_response, unit, task.task_id, past, version, time_base)
    draft = await store.get_draft(task.task_id)
    return await run_in_threadpool(_response, unit, task.task_id, draft, draft.revision if draft else 0, time_base)


def _outgoing(draft: Draft | None) -> dict[str, list[tuple[str, str]]]:
    out: dict[str, list[tuple[str, str]]] = {}
    for link in draft.links if draft else []:
        out.setdefault(link.from_shape, []).append((link.name, link.to_shape))
    return out


def _changes(unit: Unit, task_id: str, before: Draft | None, draft: Draft | None, version: int, since: int, time_base: TimeBase | None) -> Response:
    """The rows of ``draft`` that differ from ``before``'s, as the full read answers them, and the ids gone since."""
    prior = {s.shape_id: s for s in (before.shapes if before else [])}
    prior_links, links = _outgoing(before), _outgoing(draft)
    shapes = draft.shapes if draft else []
    changed = [s for s in shapes if prior.get(s.shape_id) != s or prior_links.get(s.shape_id) != links.get(s.shape_id)]
    gone = sorted(prior.keys() - {s.shape_id for s in shapes})
    rows = wire_table(unit, task_id, draft.model_copy(update={"shapes": changed}) if draft else None, time_base)
    rows = rows.replace_schema_metadata({**(rows.schema.metadata or {}), b"deleted": json.dumps(gone, separators=(",", ":")).encode()})
    return Response(
        content=encode_arrow_stream(rows),
        media_type=ARROW_STREAM_MEDIA_TYPE,
        headers={"Cache-Control": "no-store", "X-Annotations-Version": str(version), "X-Annotations-Since": str(since)},
    )


def _response(unit: Unit, task_id: str, draft: Draft | None, version: int, time_base: TimeBase | None) -> Response:
    """The wire response: rows + the version the client echoes on Save. Blocking (a draft of up to 10,000 shapes built and
    encoded as Arrow), so the route runs it in the threadpool."""
    return Response(
        content=encode_arrow_stream(wire_table(unit, task_id, draft, time_base)),
        media_type=ARROW_STREAM_MEDIA_TYPE,
        headers={"Cache-Control": "no-store", "X-Annotations-Version": str(version)},
    )
