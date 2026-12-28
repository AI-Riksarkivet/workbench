"""The labels published from a dataset, on its items (`viewer.services.published_labels`).

``GET /api/datasets/{id}/labels`` lists the publishes the caller may read the labels of, ``.../labels/item`` answers one
item's labels of one of them, and ``.../labels/gone`` counts, when a person asks, the labels of items the dataset holds no
more. Each is the caller's own read of the dataset and of the labels table: no service reads for them, nothing is signed
and nothing is written.
"""

import sys
import threading
from collections.abc import Callable
from typing import Annotated

from fastapi import APIRouter, Query, Request, Response
from starlette.concurrency import run_in_threadpool

from viewer.api.dependencies import ScanSlotsDep
from viewer.api.security import READS_DATASET, CallerDep
from viewer.services.published_labels import (
    MOST_NAMED,
    MOST_SOUGHT,
    PublishedLabels,
    gone_labels,
    item_labels,
    item_tables,
    labels_opened,
    made_on_now,
    of_dataset,
    published_labels,
)
from workbench.arrow_answers import arrow_body
from workbench.build_slots import in_turn
from workbench.exceptions import NotFoundError
from workbench.lancekit.answers import UNKEPT, AnswerKey, IfNoneMatch, TableRead, dataset_of, declared_digest, not_modified, request_digest, tagged
from workbench.lancekit.introspect import TableAt
from workbench.lancekit.read_at import AtParam, VersionAt
from workbench.lancekit.read_summary import asked
from workbench.lancekit.scans import in_scan_slot
from workbench.media.deps import StateDep
from workbench.media.read_route import ReadRoute
from workbench.media.state import dataset_handle
from workbench.published_labels import PUBLISH_ID_PATTERN


router = APIRouter(prefix="/api", tags=["labels"], route_class=ReadRoute)

TableName = Annotated[str, Query(min_length=1, max_length=1024, description="A labels table by its qualified name, as the list names it.")]
LabelsAt = Annotated[VersionAt, Query(alias="version", description="The version of the labels table to read, as the list names it.")]


@router.get("/datasets/{dataset_id}/labels", dependencies=[READS_DATASET])
async def list_published_labels(
    caller: CallerDep,
    dataset_id: str,
    state: StateDep,
    response: Response,
    table: Annotated[list[str], Query(max_length=MOST_NAMED, description="Tables the annotator names, looked at beside the lakehouse's.")] = [],  # noqa: B006 - FastAPI copies a query's default
    publish: Annotated[
        list[Annotated[str, Query(pattern=PUBLISH_ID_PATTERN)]], Query(max_length=MOST_SOUGHT, description="Publishes to look for first, by id.")
    ] = [],  # noqa: B006 - FastAPI copies a query's default
    at: AtParam = None,
) -> PublishedLabels:
    """The publishes of labels made on this dataset's items that the caller may read, each project's newest first. Kept by
    nobody: a project may be published at any time."""
    response.headers.update(UNKEPT)
    asked("the labels published from this dataset")
    return await run_in_threadpool(lambda: published_labels(state, dataset_handle(state, dataset_id, caller, at=at), caller, table, publish))


@router.get("/datasets/{dataset_id}/labels/item", dependencies=[READS_DATASET])
async def labels_of_item(
    request: Request,
    caller: CallerDep,
    dataset_id: str,
    state: StateDep,
    slots: ScanSlotsDep,
    key: Annotated[list[str], Query(min_length=1, max_length=16, description="The item's key: its document's, then a value for each other key field.")],
    table: TableName,
    version: LabelsAt,
    search: Annotated[str | None, Query(max_length=256, description="The declared search whose table the item is a row of; the default one when none.")] = None,
    document: Annotated[bool, Query(description="Every item of the key's document: a recording or a film is one time line.")] = False,
    at: AtParam = None,
    if_none_match: IfNoneMatch = None,
) -> Response:
    """The labels one publish holds of one item: one Arrow IPC stream of them in the columns the canvas draws, what a bound
    cut and which other version of the items' table they were made on in the metadata's ``labels``. 404 where the table
    holds no labels the caller may read, 422 for labels this release cannot draw, 503 where their files are so large that they are
    read in the pod's scan slot and it is not free in their turn. Kept: the same item at the same versions is
    read once, each request still asking whether the caller may."""
    asked(f"the labels of {' / '.join(key)}")

    def opened() -> tuple[AnswerKey, Callable[[threading.Event], bytes]]:
        handle = dataset_handle(state, dataset_id, caller, at=at)
        listing = handle.declared.search_named(search)
        if listing is None and search is not None:
            raise NotFoundError(f"dataset {handle.id!r} declares no search {search!r}")
        labels, said = labels_opened(state, handle, caller, table, TableAt.parse(version))
        of = of_dataset(state, handle)
        answer = AnswerKey(
            dataset=dataset_of(handle),
            reads=(TableRead.of(table, labels),),
            request=request_digest(declared_digest(handle), "labels of an item", key, search, document, made_on_now(handle)),
        )

        def build(stop: threading.Event) -> bytes:
            return arrow_body(item_labels(handle, labels, said, of, key, listing, document=document, slots=slots, stop=stop))

        return answer, build

    answer, build = await run_in_threadpool(opened)
    if (unchanged := not_modified(answer, if_none_match)) is not None:
        return unchanged
    return tagged(await in_turn(lambda: state.answers.get_or_build_async(answer, build, len, gone=request.is_disconnected), request.is_disconnected), answer)


@router.get("/datasets/{dataset_id}/labels/gone", dependencies=[READS_DATASET])
async def labels_of_gone_items(
    request: Request,
    caller: CallerDep,
    dataset_id: str,
    state: StateDep,
    slots: ScanSlotsDep,
    table: TableName,
    version: LabelsAt,
    at: AtParam = None,
    if_none_match: IfNoneMatch = None,
) -> Response:
    """How many of a publish's labels are of items this dataset holds no more. Counted when a person asks: it takes the
    pod's scan slot in its turn, or answers 503 with Retry-After, ends once nobody waits for it, and past its bounds says so. Kept
    until either table changes, but for one time cut. Answers ``GoneLabels``."""
    asked("the labels of items that are gone")

    def opened() -> tuple[AnswerKey, Callable[[threading.Event], tuple[bytes, bool]]]:
        handle = dataset_handle(state, dataset_id, caller, at=at)
        labels, _ = labels_opened(state, handle, caller, table, TableAt.parse(version))
        tables = item_tables(handle)
        reads = [TableRead.of(table, labels), *(TableRead.of(handle.qualified_table(rows.table), rows.items) for rows in tables if rows.items is not None)]
        answer = AnswerKey(dataset=dataset_of(handle), reads=tuple(reads), request=request_digest(declared_digest(handle), "labels gone"))

        def build(stop: threading.Event) -> tuple[bytes, bool]:
            report = in_scan_slot(
                slots,
                stop,
                lambda check: gone_labels(labels, of_dataset(state, handle), tables, check),
                doing="counting these labels",
                helps="try again",
            )
            return report.model_dump_json().encode(), report.whole

        return answer, build

    answer, build = await run_in_threadpool(opened)
    if (unchanged := not_modified(answer, if_none_match)) is not None:
        return unchanged

    def size(built: tuple[bytes, bool]) -> int:
        return len(built[0]) if built[1] else sys.maxsize

    body, whole = await in_turn(lambda: state.answers.get_or_build_async(answer, build, size, gone=request.is_disconnected), request.is_disconnected)
    return tagged(body, answer if whole else None, media_type="application/json")
