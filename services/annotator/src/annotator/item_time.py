"""An item's time base, as its dataset declares it, and the rule every label's time is held to.

A label on a moment of a recording or a film is a frame or sample number (`docs/PUBLISHED-LABELS.md` § Time), and how
long one of those units lasts is the item's: two int32 columns of its document's row, which the dataset's descriptor
names (`workbench.lancekit.descriptor.TimeBaseColumns`) and the pipeline that made the dataset wrote. The annotator
reads them with the item, as the person, the way every door reads the dataset (`annotator.corpus`), and keeps the base
on the task (`MediaRef.time_base`) once it is known, so a publish, which reads no dataset, writes it too.

A client states only units. One that also states a base is held to the item's: another base is refused
(:class:`ForeignTimeBase`), never converted, since a client counting in a different base is counting something other
than the item. A time on an item whose dataset declares no base is refused (:class:`UndeclaredTimeBase`): there is no
base a stored unit could be read in.

A row kept in microseconds (label format 1's seconds, moved by the state migration) is read in the item's base wherever
that base is known, its unit the nearest (`TimeBase.rebase`).
"""

from __future__ import annotations

from collections.abc import Collection
from fractions import Fraction
from http import HTTPStatus
from typing import TYPE_CHECKING
from urllib.parse import unquote

from starlette.concurrency import run_in_threadpool

from annotator.corpus import resolve
from workbench.exceptions import DomainError
from workbench.lancekit.keys import key_is
from workbench.lancekit.predicate import or_
from workbench.lancekit.read_summary import scan
from workbench.lancekit.registry import table_dataset
from workbench.media.read_route import once_more
from workbench.media_time import TimeBase


if TYPE_CHECKING:
    from annotator.projects.models import Shape, Task
    from annotator.state.store import AnnotatorStore
    from workbench.governed.token_exchange import LakehouseCaller
    from workbench.media.state import AppState


#: The media kinds whose items count time: a recording's samples, a film's frames.
TIMED_KINDS = frozenset({"audio", "video"})


class ForeignTimeBase(DomainError):
    """A label's time stated in a base other than its item's."""

    status_code = HTTPStatus.UNPROCESSABLE_ENTITY
    title = "Unprocessable Content"
    problem_type = "about:blank#foreign-time-base"


class UndeclaredTimeBase(DomainError):
    """A time on an item whose dataset declares no time base."""

    status_code = HTTPStatus.UNPROCESSABLE_ENTITY
    title = "Unprocessable Content"
    problem_type = "about:blank#undeclared-time-base"


@once_more
def read_time_bases(state: AppState, dataset: str | None, caller: LakehouseCaller, docs: Collection[str]) -> dict[str, TimeBase]:
    """The time base of each of ``docs`` whose row declares one, as ``dataset`` declares it now, read as ``caller``. Blocking
    (the dataset is resolved and its document table scanned once), so an async door runs it in the threadpool.

    A document absent from the answer has none: its dataset declares no time base its tables hold, its row holds a null
    term or one that is no length, or it has no row."""
    corpus = resolve(state, dataset, caller)
    binding = corpus.declared.document
    if binding is None or binding.time_base is None or not docs:
        return {}
    key, num, den = corpus.declared.identity.doc_key, binding.time_base.num, binding.time_base.den
    ds = table_dataset(corpus.handle, binding.table)
    found = scan(ds, columns=[key, num, den], filter=or_(*(key_is(ds.schema, key, doc) for doc in sorted(set(docs)))))
    bases: dict[str, TimeBase] = {}
    for row in found.to_pylist():
        terms = row[num], row[den]
        if terms[0] is None or terms[1] is None or terms[0] <= 0 or terms[1] <= 0:
            continue
        bases[str(row[key])] = TimeBase.of(Fraction(terms[0], terms[1]))
    return bases


async def known_time_base(store: AnnotatorStore, task: Task, state: AppState, dataset: str | None, caller: LakehouseCaller) -> TimeBase | None:
    """The task's item's time base: the one the task keeps, else the one ``dataset``, the item's, now declares, read as
    ``caller`` and kept on the task from then on. None for an item no time is counted in, and for one whose dataset
    declares none yet."""
    if task.media.time_base is not None or task.media.kind not in TIMED_KINDS:
        return task.media.time_base
    doc = doc_of(task.source.keys)
    if doc is None:
        return None
    base = (await run_in_threadpool(read_time_bases, state, dataset, caller, [doc])).get(doc)
    if base is not None:
        await store.pin_time_base(task.task_id, base)
    return base


def doc_of(keys: list[str]) -> str | None:
    """The document an item's unit key names: its first segment (`annotator.annotations.unit`)."""
    return unquote(keys[0].split("/", 1)[0]) if keys else None


def held_to(stated: TimeBase | None, item: TimeBase | None, *, what: str) -> TimeBase:
    """The base a timed row of ``what`` is kept in: the item's, which a base the row states must be.

    Raises:
        UndeclaredTimeBase: The item's dataset declares no time base.
        ForeignTimeBase: The row states another base than the item's.
    """
    if item is None:
        raise UndeclaredTimeBase(
            f"{what} is counted in units of time, and no frame or sample rate can be read for this item: its dataset must declare its time base "
            "(the descriptor's document.time_base, two int32 columns of its documents table) before a label can be timed"
        )
    if stated is not None and stated != item:
        raise ForeignTimeBase(
            f"{what} counts its time in units of {stated.num}/{stated.den} s, and this item's are {item.num}/{item.den} s: "
            "a time is a frame or sample number of the item's own"
        )
    return item


def in_item_base(shape: Shape, item: TimeBase | None) -> Shape:
    """``shape`` with its time in the item's base: a row kept in another (a migrated one, in microseconds) moves to the
    nearest unit; one in the item's base, or with no time, or of an item whose base is not known, is as it is."""
    if item is None or shape.time_base is None or shape.time_base == item or shape.time_start is None or shape.time_end is None:
        return shape
    start, end = shape.time_base.rebase(shape.time_start, item), shape.time_base.rebase(shape.time_end, item)
    return shape.model_copy(update={"time_start": start, "time_end": end, "time_base": item})


__all__ = ["TIMED_KINDS", "ForeignTimeBase", "UndeclaredTimeBase", "doc_of", "held_to", "in_item_base", "known_time_base", "read_time_bases"]
