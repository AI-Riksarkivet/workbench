"""The per-unit Save — the canvas's change to a task's work, applied to its draft.

Edits accumulate client-side (an in-memory overlay with undo and redo); one Save sends only what changed (field edits,
new shapes, moved geometry, resized times, re-anchored spans, deletes and, when they changed, the item's links), and
the store applies it to the task's draft in one transaction under the task's row lock (`AnnotatorStore.change_draft`):
the revision the client loaded is checked there (409 when the work moved, per task), and so are the task's state, who
may edit it now and whether its project is frozen. Nothing is written to the lakehouse: work in progress lives in the
annotator's own database until a publish.
"""

import logging
from datetime import datetime

from fastapi import APIRouter
from starlette.concurrency import run_in_threadpool

from annotator.annotations.access import EditableUnit, UnitKey
from annotator.annotations.schema import SaveAnnotations, SaveResult
from annotator.annotations.unit import parse_unit
from annotator.annotations.work import apply_save
from annotator.api.dependencies import StoreDep
from annotator.api.security import READS_DATASET, CallerDep, CurrentSubject
from annotator.corpus import resolve
from annotator.item_time import known_time_base
from annotator.people import RECORDS_PERSON
from annotator.projects.models import Draft, Link, Shape, TaskState
from workbench.media.deps import DatasetParam, StateDep


logger = logging.getLogger(__name__)

router = APIRouter(tags=["annotate"], dependencies=RECORDS_PERSON)


@router.post("/annotations/{key:path}", dependencies=[READS_DATASET])
async def save_annotations(
    caller: CallerDep,
    state: StateDep,
    store: StoreDep,
    # The VERIFIED subject, never a header: `anon` with sign-in off, the token's principal with it on.
    author: CurrentSubject,
    task: EditableUnit,
    key: UnitKey,
    body: SaveAnnotations,
    dataset: DatasetParam = None,
) -> SaveResult:
    """Apply a save to the task's work as ONE new revision of its draft (see module docstring)."""
    corpus = await run_in_threadpool(resolve, state, dataset, caller)
    # The key is read against the dataset's identity, so a unit the dataset cannot have is refused in its own words.
    parse_unit(corpus.declared, corpus.handle.descriptor.tables, key)
    # The item's time base, which every time the save writes is in: the dataset's word, never the client's.
    time_base = await known_time_base(store, task, state, dataset, caller)

    def change(current: Draft | None, now: datetime) -> tuple[list[Shape], list[Link]]:
        return apply_save(current, body, author=author, now=now, time_base=time_base)

    # A task that moved between the door's read and the transaction is an IllegalTransition, a 409.
    draft = await store.change_draft(
        task.task_id,
        author=author,
        change=change,
        base_revision=body.base_version,
        # A verified input like the subject: the caller holds `can_review` on this task in review (`EditableUnit`).
        reviewing=task.state is TaskState.IN_REVIEW,
        # A new shape under an id the work once held is one a person brings back (the canvas's undo of a delete).
        brought_back={row.id for row in body.inserts},
    )
    # The acceptance this save made, if any: it is stamped with the save's own instant.
    held = await store.get_task(task.task_id)
    acceptance = held.auto_acceptance if held is not None else None
    automatic = None if acceptance is None or acceptance.at != draft.updated_at else ("check" if acceptance.checked else "accepted")
    refused = held.auto_refused if held is not None else None
    touched = len(body.edits) + len(body.inserts) + len(body.geometry) + len(body.temporal) + len(body.spans) + len(body.deletes)
    logger.info("saved task %s's work on %s → v%d (%d row(s) named)", task.task_id, key, draft.revision, touched)
    return SaveResult(saved=touched, version=draft.revision, automatic=automatic, automatic_refused=refused)
