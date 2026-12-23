"""The datasets of every declared source, each one's facts and descriptor, and any table's rows.

``GET /api/datasets`` lists, source by source, every dataset the caller can see: a namespace that holds tables, at any
depth, with the tables it lists; what could not be listed is listed too, with the reason, never skipped in silence. The
listing opens no dataset, so its cost is the sources' namespace walk however many tables they hold: a dataset the caller
has opened is listed with its facts (its tables' counts, whether it carries a workbench descriptor), one their last open
could not open with why (``unopenable``: nothing in it to read, or every table's rows refused them by the catalog), and
one they have not opened without either until it is read. ``GET /api/datasets/{id}/summary`` is that read, the list's:
one dataset opened, answered as the listing would show it, 200 with ``unopenable`` for one that cannot be opened.
``GET /api/datasets/{id}`` is one dataset's facts as its page reads them, read by opening it (a dataset with no
descriptor is shown from them, as a plain table; one with nothing to read is a 404 with why, one the catalog refuses
every table of a 403; each table at the version the caller's open holds, or at its latest with ``?latest=true``),
``GET /api/datasets/{id}/versions`` each table's latest version alone, which a page compares the versions it reads at with, ``GET /api/datasets/{id}/descriptor`` the merged descriptor the
stamped views render from, ``GET /api/datasets/{id}/descriptor/suggestion`` the descriptor its tables tell, role by role
(`workbench.lancekit.suggestion`), ``GET /api/datasets/{id}/schema`` its tables and how they connect, from their metadata
alone (`viewer.services.schema`), and ``GET /api/datasets/{id}/tables/{table}/rows`` (and ``.../rows/{rowid}``) any table's
rows from its schema alone (`viewer.services.plain_rows`).
"""

import logging
import sys
import threading
from collections.abc import Callable
from typing import Annotated, Literal

import lance
from fastapi import APIRouter, Path, Query, Request, Response
from pydantic import BaseModel, Field
from starlette.concurrency import run_in_threadpool

from viewer.api.dependencies import ScanSlotsDep
from viewer.api.security import AUTHENTICATED, READS_DATASET, CallerDep
from viewer.services.derived_views import VECTOR_MAX_DIM
from viewer.services.history import MOST_VERSIONS, PAGE_VERSIONS, AsOf, TableHistory, as_of, table_history
from viewer.services.integrity import check_integrity
from viewer.services.plain_rows import (
    MAX_OFFSET,
    MAX_PAGE,
    RowsQuery,
    SortOrder,
    at_version,
    in_scan_slot,
    read_page,
    read_row,
)
from viewer.services.row_filters import FiltersParam, RowFilter
from viewer.services.schema import DatasetSchema, keys_and_references
from viewer.services.schema import dataset_schema as schema_of
from workbench.arrow_answers import arrow_body
from workbench.exceptions import NotFoundError, ServiceUnavailableError
from workbench.governed.token_exchange import LakehouseCaller
from workbench.lancekit.answers import (
    UNKEPT,
    AnswerKey,
    IfNoneMatch,
    TableRead,
    answer_bytes,
    dataset_of,
    declared_digest,
    keyed_reads,
    not_modified,
    request_digest,
    tagged,
)
from workbench.lancekit.descriptor import DatasetDescriptor, DeclaredBy, validate_descriptor
from workbench.lancekit.introspect import TableAt, TableInfo, dataset_info
from workbench.lancekit.read_at import AtParam, VersionAt
from workbench.lancekit.read_summary import asked, opened, unmeasured
from workbench.lancekit.registry import (
    VERSIONS_FRESH_S,
    DatasetAbsentError,
    DatasetHandle,
    DatasetRefusedError,
    LatestVersions,
    ListedDataset,
    Survey,
    UnknownDatasetError,
    Unlisted,
    reason_for,
)
from workbench.lancekit.suggestion import DescriptorSuggestion
from workbench.media.deps import StateDep
from workbench.media.state import AppState, dataset_handle
from workbench.media.suggestions import descriptor_suggestion
from workbench.sources import require_bases_declared


logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api", tags=["datasets"])


class TableFacts(BaseModel):
    """The discovered shape of one table, as listed per dataset."""

    row_count: int
    version: int
    n_columns: int


class ListedShown(BaseModel):
    """What a described dataset is, as the list draws and filters it, read from its descriptor alone: nothing is opened
    for it that the summary did not open."""

    #: What its items are: the media its documents hold, or text for a dataset whose items are its rows; ``None`` for one
    #: whose descriptor names neither.
    kind: Literal["image", "audio", "video", "text"] | None = None
    #: The documents' column a thumbnail is signed by (`viewer.api.v1.endpoints.signed_media`, ``doc_id``), where the
    #: documents declare one; ``None`` where the list has no picture to show.
    pictures_by: str | None = None
    #: Whether it declares an atlas; its other views are its ``capabilities``.
    atlas: bool = False


class ListedFacts(BaseModel):
    """What opening a dataset read of it, as the list shows it."""

    #: Whether the dataset carries a workbench descriptor; without one it is shown as a plain table.
    stamped: bool
    tables: dict[str, TableFacts]
    capabilities: list[str] = Field(default_factory=list)
    #: Why a descriptor the dataset carries could not be used.
    problem: str | None = None
    #: The tables listed here that could not be opened, each with why.
    unreadable: dict[str, str] = Field(default_factory=dict)
    #: What its descriptor says it is; ``None`` for a plain table.
    shown: ListedShown | None = None


class DatasetSummary(BaseModel):
    """One dataset as the list shows it."""

    id: str
    source: str
    #: The tables its namespace lists.
    tables: list[str]
    #: Why the dataset cannot be annotated, or ``None`` when it can.
    read_only: str | None = None
    #: Its facts when the caller has opened it, else ``None``: the listing opens nothing, and
    #: ``GET /api/datasets/{id}/summary`` reads them.
    facts: ListedFacts | None = None
    #: Why it cannot be opened, while the caller's last open found it so: no table of it holds a version to read, or
    #: the catalog refuses them every table's rows; else ``None``.
    unopenable: str | None = None


class OpenedSummary(BaseModel):
    """One dataset opened for the list: its facts, or why it cannot be opened (exactly one is set)."""

    facts: ListedFacts | None = None
    unopenable: str | None = None


class SourceListing(BaseModel):
    """One source and the datasets the caller can see in it."""

    name: str
    kind: str
    title: str
    datasets: list[DatasetSummary]
    #: Namespaces (or the whole source) whose listing failed, and children whose names could not be namespace ids.
    unlisted: list[Unlisted] = Field(default_factory=list)
    #: The walk stopped at its bounds before seeing every namespace.
    truncated: bool = False
    #: Why the source is listed only as far as it answered, when it is: it did not answer within the list's deadline,
    #: or has not answered earlier requests for the list (`workbench.lancekit.registry.SourceDiscovery.unanswered`).
    unanswered: str | None = None


class DatasetsResponse(BaseModel):
    sources: list[SourceListing]


class SetupLimits(BaseModel):
    """What a person's set-up of a table's views can name, from the reads that draw them (`viewer.services.derived_views`):
    the app offers no set-up these reads would refuse."""

    vector_max_dim: int = VECTOR_MAX_DIM


class DatasetFacts(BaseModel):
    """One dataset as its page reads it: its source, its tables in full, and what of the workbench applies to it."""

    id: str
    source: str
    kind: str
    stamped: bool
    #: Who declared its descriptor (git's file, its writer's stamp, or a person), when it has one.
    declared_by: DeclaredBy | None = None
    tables: dict[str, TableInfo]
    capabilities: list[str] = Field(default_factory=list)
    problem: str | None = None
    unreadable: dict[str, str] = Field(default_factory=dict)
    read_only: str | None = None
    setup_limits: SetupLimits = Field(default_factory=SetupLimits)
    #: The moment the tables are read as of, where the read asked for one (``asof=``): every table is at the version it
    #: was at then. ``None`` for a dataset read as its caller's open holds it.
    as_of: AsOf | None = None
    #: What the descriptor names that the tables, as of then, lack; empty for a dataset read at no such moment.
    lacks: list[str] = Field(default_factory=list)


def _capabilities(descriptor: DatasetDescriptor) -> list[str]:
    declared = descriptor.declared
    if declared is None:
        return []
    return [*(name for name in declared.capabilities if descriptor.capability_available(name)), *(["graph"] if descriptor.graph_available() else [])]


def _shown(descriptor: DatasetDescriptor) -> ListedShown | None:
    declared = descriptor.declared
    if declared is None:
        return None
    document = declared.document
    if document is None:
        return ListedShown(kind="text" if declared.search is not None else None, atlas=bool(declared.atlas))
    # Undeclared, the kind is told as the player tells it (`DocumentBinding`): a timed corpus is video, any other images.
    kind = document.kind or ("video" if declared.time is not None else "image")
    return ListedShown(kind=kind, pictures_by=declared.identity.doc_key if document.thumbnail is not None else None, atlas=bool(declared.atlas))


def _facts(descriptor: DatasetDescriptor) -> ListedFacts:
    return ListedFacts(
        stamped=descriptor.declared is not None,
        tables={name: TableFacts(row_count=info.row_count, version=info.version, n_columns=len(info.columns)) for name, info in descriptor.tables.items()},
        capabilities=_capabilities(descriptor),
        problem=descriptor.problem,
        unreadable=descriptor.unreadable,
        shown=_shown(descriptor),
    )


def _summary(source: str, read_only: str | None, dataset: ListedDataset) -> DatasetSummary:
    return DatasetSummary(
        id=dataset.id,
        source=source,
        tables=dataset.tables,
        read_only=read_only,
        facts=None if dataset.descriptor is None else _facts(dataset.descriptor),
        unopenable=dataset.unopenable,
    )


def _listing(survey: Survey) -> SourceListing:
    found = survey.discovery
    return SourceListing(
        name=found.source,
        kind=found.kind,
        title=found.title,
        datasets=[_summary(found.source, survey.read_only, dataset) for dataset in survey.datasets],
        unlisted=list(found.unlisted),
        truncated=found.truncated,
        unanswered=found.unanswered,
    )


@router.get("/datasets", dependencies=[AUTHENTICATED])
async def list_datasets(caller: CallerDep, state: StateDep) -> DatasetsResponse:
    """Every source the deployment declares that the caller may read, with the datasets the caller can see in each.

    A lakehouse read as the person lists what it lets the caller read, on their own token; any other source is listed
    only to its declared readers (`workbench.media.source_gate`), with what its catalog holds. The sources are walked at
    once and answered by one deadline, well inside the app's read timeout: a source or namespace that cannot be listed is
    reported with a short reason, a source not done by then is listed as far as it answered and says why
    (``unanswered``), so a slow source never hides the ones that answered, and a dataset the caller's last open could not open carries why (``unopenable``). No dataset is
    opened here: the first page after a start answers in the namespace walk's time, and each dataset's facts are read at
    ``GET /api/datasets/{id}/summary``.
    """
    # Off the loop: listing is catalog calls, and this is the first call every page makes.
    surveys = await run_in_threadpool(state.registry.survey, caller)
    return DatasetsResponse(sources=[_listing(survey) for survey in surveys])


#: The revision of a dataset's person-set descriptor the caller saw a save or a clear answer, which a read holding an
#: older one checks before it answers (`workbench.lancekit.registry.DatasetRegistry.get`).
KnownRevision = Annotated[int | None, Query(ge=1, le=2**62)]


#: Whether a facts or descriptor read asks for every table's latest version first (the status bar's Refresh, and the
#: page's read of the facts when its reader comes back and the viewer holds the dataset no more): without it the read
#: answers the versions the caller's open of the dataset holds, and asks the catalog nothing.
Latest = Annotated[bool, Query()]


#: One version of one table, which the dataset is read as of.
AsOfParam = Annotated[
    str | None,
    Query(
        max_length=1024, description="Read every table as it was when this version of one was committed: `<table>@<version>@<commit time>`, or `<table>@<tag>`."
    ),
]


def current(handle: DatasetHandle, *, latest: bool) -> DatasetHandle:
    """``handle``, with every table's facts at the version its store holds now where ``latest`` asks for it
    (`DatasetHandle.latest_versions`), so a Refresh lands on the latest whichever replica answers it; else as the
    caller's open holds it, which a dataset opened now is at the latest already, and a page open pays no catalog call
    for it (the page asks `/versions` once shortly after, `#lib/dock/newer-versions.svelte.ts`). A check answered
    within `VERSIONS_FRESH_S` for this caller is not asked again (a Refresh reads the facts and the descriptor, and pays
    for one). A table whose version could not be read keeps the facts it had, and a check another read of this caller
    is waiting on that does not end leaves them all as they were: neither fails the read."""
    if not latest:
        return handle
    try:
        handle.latest_versions(fresh_within=VERSIONS_FRESH_S)
    except ServiceUnavailableError:
        logger.warning("facts of %s answered at the versions last read: a check of its latest versions did not end", handle.id)
    return handle


@router.get("/datasets/{dataset_id}", dependencies=[READS_DATASET])
async def dataset_facts(
    caller: CallerDep, dataset_id: str, state: StateDep, descriptor_revision: KnownRevision = None, latest: Latest = False, asof: AsOfParam = None
) -> DatasetFacts:
    """One dataset's facts, read as the caller, at the versions the caller's open holds, or at each table's latest with
    ``latest``; 404 for an id no source holds, and for a dataset no table of which holds a version to read, with why;
    403 for one every table of which the catalog refuses the caller, with why. ``asof`` answers them as they were when
    one version of one table was committed (`viewer.services.history.as_of`), for a page to read every panel at; a
    version or a tag the table holds no more is a 410 by name."""

    def read() -> tuple[DatasetDescriptor, AsOf | None]:
        handle = current(dataset_handle(state, dataset_id, caller, known_revision=descriptor_revision), latest=latest)
        if asof is None:
            return handle.descriptor, None
        read_at, moment = as_of(handle, asof)
        asked(f"every table as it was at version {moment.version} of {moment.table}", f"tagged {moment.tag}" if moment.tag else None)
        return handle.at(read_at).descriptor, moment

    descriptor, moment = await run_in_threadpool(read)
    return DatasetFacts(
        id=descriptor.id,
        source=descriptor.source,
        kind=descriptor.kind,
        stamped=descriptor.declared is not None,
        declared_by=descriptor.declared_by,
        tables=descriptor.tables,
        capabilities=_capabilities(descriptor),
        problem=descriptor.problem,
        unreadable=descriptor.unreadable,
        read_only=descriptor.read_only,
        as_of=moment,
        lacks=[] if moment is None or descriptor.declared is None else validate_descriptor(descriptor.declared, descriptor.tables),
    )


@router.get("/datasets/{dataset_id}/history", dependencies=[READS_DATASET])
async def dataset_history(
    caller: CallerDep,
    dataset_id: str,
    state: StateDep,
    response: Response,
    table: Annotated[str, Query(min_length=1, max_length=256)],
    limit: Annotated[int, Query(ge=1, le=MOST_VERSIONS)] = PAGE_VERSIONS,
    page: Annotated[str | None, Query(max_length=2048, description="The page to continue at, as the one before it answered (`next_page`).")] = None,
) -> TableHistory:
    """One table's versions, newest first, a page at a time, and its tags (`viewer.services.history`): when each was
    written, how many rows it holds and gained, by what operation, and on a lakehouse by whom and under which run. Read
    as the caller, and only read. Kept by nobody: a version may be written, and a tag moved, at any time."""
    response.headers.update(UNKEPT)
    asked(f"the versions of {table}, newest first, {limit} at a time")
    return await run_in_threadpool(lambda: table_history(dataset_handle(state, dataset_id, caller), caller, table, limit=limit, page=page))


@router.get("/datasets/{dataset_id}/versions", dependencies=[READS_DATASET])
async def dataset_versions(caller: CallerDep, dataset_id: str, state: StateDep, response: Response) -> LatestVersions:
    """Each table of the dataset at its latest version, read as the caller (`DatasetHandle.latest_versions`): what a page
    compares the versions it reads at with, to say that a newer one exists. Cheap (a table that has not changed is
    asked without reading an object), one check at a time per caller and dataset, bounded by a deadline past which the
    tables not asked about are named in ``unchecked``. Kept by nobody: sent ``Cache-Control: no-store``."""
    response.headers.update(UNKEPT)
    asked("each table's latest version")
    unmeasured()  # It reads manifests, whose bytes nothing counts.
    return await run_in_threadpool(lambda: held_versions(state, dataset_id, caller))


def held_versions(state: AppState, dataset_id: str, caller: LakehouseCaller) -> LatestVersions:
    """The latest versions of what the caller holds open of ``dataset_id``; ``held`` false, and nothing asked, where they
    hold nothing of it now (`DatasetRegistry.held`): a check is no read, so it keeps no caller's sessions alive."""
    try:
        handle = state.registry.held(dataset_id, caller)
    except UnknownDatasetError as exc:
        raise NotFoundError(str(exc)) from exc
    if handle is None:
        return LatestVersions(tables={}, held=False)
    return handle.latest_versions()


@router.get("/datasets/{dataset_id}/summary", dependencies=[READS_DATASET])
async def dataset_summary(caller: CallerDep, dataset_id: str, state: StateDep) -> OpenedSummary:
    """One dataset opened as the caller, as the list shows it: its facts, or 200 with why it cannot be opened
    (``unopenable``) for one no table of which holds a version to read, or every table of which the catalog lists to the
    caller and refuses them the rows of; the list asks this for each dataset it holds no answer for. The reason says only
    what the caller's own ListTables and opens answered them. The workbench's own source gate stays a 403, and an id no
    source holds a 404, as at the dataset's own door."""
    try:
        descriptor = (await run_in_threadpool(state.registry.get, dataset_id, caller)).descriptor
    except (DatasetAbsentError, DatasetRefusedError) as exc:
        return OpenedSummary(unopenable=reason_for(exc))
    except (UnknownDatasetError, ValueError) as exc:
        # As `dataset_handle` answers them at every other door.
        raise NotFoundError(str(exc)) from exc
    return OpenedSummary(facts=_facts(descriptor))


@router.get("/datasets/{dataset_id}/descriptor", dependencies=[READS_DATASET])
async def dataset_descriptor(
    caller: CallerDep, dataset_id: str, state: StateDep, descriptor_revision: KnownRevision = None, latest: Latest = False, at: AtParam = None
) -> DatasetDescriptor:
    """The full merged descriptor (discovered tables + declared roles), read as the caller, its tables at the versions
    ``at`` names (`workbench.lancekit.read_at`: the page's, from its facts), else at the versions the caller's open
    holds, or at each one's latest with ``latest``; 404 via the domain handler for an unknown id or one that declares no
    descriptor, and the lakehouse's own refusal for one it will not open."""
    handle = await run_in_threadpool(
        lambda: current(dataset_handle(state, dataset_id, caller, known_revision=descriptor_revision, at=at), latest=latest and not at)
    )
    if handle.descriptor.declared is None:
        raise NotFoundError(f"dataset {dataset_id!r} declares no workbench descriptor: it is shown as a plain table")
    return handle.descriptor


@router.get("/datasets/{dataset_id}/descriptor/suggestion", dependencies=[READS_DATASET])
async def suggested_descriptor(
    caller: CallerDep, dataset_id: str, state: StateDep, descriptor_revision: KnownRevision = None, at: AtParam = None
) -> DescriptorSuggestion:
    """The descriptor a dataset's tables tell, read as the caller: each role stated where Lance states it, filled in
    where exactly one candidate fits, and asked, with its candidates, where two fit or only a person knows, each with the
    rule that said so. Only the tables the caller may read are read, and a table they may not is named nowhere in it. A
    dataset git's file or its writer's stamp declares is answered from that, every role stated by it; one a person
    described carries their answers."""
    return await run_in_threadpool(lambda: descriptor_suggestion(dataset_handle(state, dataset_id, caller, known_revision=descriptor_revision, at=at)))


@router.get("/datasets/{dataset_id}/schema", dependencies=[READS_DATASET])
async def dataset_schema(caller: CallerDep, dataset_id: str, state: StateDep, descriptor_revision: KnownRevision = None, at: AtParam = None) -> DatasetSchema:
    """The dataset's tables and how they connect (`viewer.services.schema`), read as the caller from the metadata their
    open of it holds, its tables at the versions ``at`` names (`workbench.lancekit.read_at`), else at the versions the
    caller's open holds: each table's version, rows, fragments and deleted rows, fields, key and indexes with the rows
    each covers, the roles and connections of the description that applies (or of the suggestion, marked so), and each
    table the caller may not read or that cannot be opened, named with why. Reads no row, and asks the catalog nothing
    the dataset's open does not."""
    return await run_in_threadpool(lambda: schema_of(dataset_handle(state, dataset_id, caller, known_revision=descriptor_revision, at=at).descriptor))


def _counted(n: int, what: str) -> str:
    return f"{n:,} {what}{'' if n == 1 else 's'}"


@router.get("/datasets/{dataset_id}/check", dependencies=[READS_DATASET])
async def check_dataset(
    request: Request,
    caller: CallerDep,
    dataset_id: str,
    state: StateDep,
    slots: ScanSlotsDep,
    descriptor_revision: KnownRevision = None,
    at: AtParam = None,
    if_none_match: IfNoneMatch = None,
) -> Response:
    """Whether the dataset's keys and references hold (`viewer.services.integrity`): for each key and reference its
    description names, how many rows hold a null, a key another row holds, or a value that names no row, read as the caller
    at the versions ``at`` names, else at the ones their open holds. Made when a person asks, never by a page's open; it
    takes the pod's scan slot, or answers 503 with Retry-After, ends once nobody waits for it, and past its time or its
    bounds says what it left out. Kept until a version changes, but for one time cut. Answers ``IntegrityReport``."""

    def _open() -> tuple[AnswerKey, Callable[[threading.Event], tuple[bytes, bool]]]:
        handle = dataset_handle(state, dataset_id, caller, known_revision=descriptor_revision, at=at)
        keys, references = keys_and_references(handle.descriptor)
        tables = [*(table for table, _ in keys), *(name for r in references for name in (r.table, r.references))]
        held, answer = keyed_reads(handle, tables, "check")
        asked(f"whether {_counted(len(keys), 'key')} and {_counted(len(references), 'reference')} hold")

        def build(stop: threading.Event) -> tuple[bytes, bool]:
            suggested = handle.descriptor.declared is None
            report = in_scan_slot(
                slots,
                stop,
                lambda check: check_integrity(held, keys, references, suggested=suggested, check=check),
                doing="checking this dataset",
                helps="try again",
            )
            return report.model_dump_json().encode(), report.whole

        return answer, build

    answer, build = await run_in_threadpool(_open)
    if (unchanged := not_modified(answer, if_none_match)) is not None:
        return unchanged

    def size(built: tuple[bytes, bool]) -> int:
        # One time cut is not kept: asked again, it may be reached.
        return len(built[0]) if built[1] else sys.maxsize

    body, whole = await state.answers.get_or_build_async(answer, build, size, gone=request.is_disconnected)
    return tagged(body, answer if whole else None, media_type="application/json")


TableParam = Annotated[str, Path(min_length=1, max_length=256)]


def table_at(handle: DatasetHandle, table: str, version: str | None) -> tuple[lance.LanceDataset, TableInfo]:
    info = handle.descriptor.tables.get(table)
    if info is None:
        if table in handle.descriptor.unreadable:
            # Opened again, so a table its source refuses (a storage base outside it) answers that refusal, not absence.
            handle.dataset(table)
        raise NotFoundError(f"table {table!r} missing from dataset {handle.id!r}")
    ds = at_version(handle.dataset(table), table, version)
    if version is not None:
        require_bases_declared(ds, handle.source, table)
    if info.at != TableAt.of(ds):
        # A read pinned at another version than the facts hold answers what that version holds: its own indices (an
        # index made since is no search at it) and row count, read from its manifest.
        info = dataset_info(ds, table)
    opened(handle.qualified_table(table), int(ds.version))
    return ds, info


@router.get("/datasets/{dataset_id}/tables/{table}/rows", dependencies=[READS_DATASET])
async def table_rows(
    request: Request,
    caller: CallerDep,
    state: StateDep,
    sorts: ScanSlotsDep,
    dataset_id: str,
    table: TableParam,
    offset: Annotated[int, Query(ge=0, le=MAX_OFFSET)] = 0,
    limit: Annotated[int, Query(ge=1, le=MAX_PAGE)] = 50,
    sort: Annotated[str | None, Query(max_length=256)] = None,
    order: SortOrder = SortOrder.ASC,
    q: Annotated[str | None, Query(min_length=1, max_length=500)] = None,
    column: Annotated[str | None, Query(max_length=256)] = None,
    near: Annotated[int | None, Query(ge=0)] = None,
    vector: Annotated[str | None, Query(max_length=256)] = None,
    filters: FiltersParam = None,
    version: VersionAt | None = None,
    if_none_match: IfNoneMatch = None,
) -> Response:
    """One page of a table's rows, from its schema alone, read as the caller: in table order or sorted, a full-text
    search's hits where a full-text index is, or the rows most like one where a vector index is (400 otherwise), each
    narrowed by every ``filter``, a column, an operator and a value (`viewer.services.row_filters.RowFilter`;
    422 for one the table cannot answer, 400 for one past its bounds). One Arrow IPC stream of the rows as Lance reads
    them (`viewer.services.plain_rows.read_page`), tagged by the table at the version read
    (`workbench.lancekit.answers`): the same page after no commit is answered 304. A filtered read stops once every
    caller waiting for it has left."""
    query = RowsQuery(
        offset=offset,
        limit=limit,
        sort=sort,
        order=order,
        q=q,
        column=column,
        near=near,
        vector=vector,
        filters=RowFilter.parse(filters),
        version=version,
    )

    asked(*query.words())

    def _open() -> tuple[AnswerKey, Callable[[threading.Event | None], bytes]]:
        handle = dataset_handle(state, dataset_id, caller)
        ds, info = table_at(handle, table, query.version)
        qualified = handle.qualified_table(table)
        key = AnswerKey(
            dataset=dataset_of(handle),
            reads=(TableRead.of(qualified, ds),),
            request=request_digest(declared_digest(handle), "rows", query.model_dump(mode="json")),
        )
        return key, lambda stop: arrow_body(read_page(ds, info, qualified, query, sorts, stop))

    key, build = await run_in_threadpool(_open)
    if not query.filters:
        return await run_in_threadpool(lambda: answer_bytes(state.answers, key, if_none_match, lambda: build(None)))
    if (unchanged := not_modified(key, if_none_match)) is not None:
        return unchanged
    return tagged(await state.answers.get_or_build_async(key, build, len, gone=request.is_disconnected), key)


@router.get("/datasets/{dataset_id}/tables/{table}/rows/{rowid}", dependencies=[READS_DATASET])
async def table_row(
    caller: CallerDep,
    state: StateDep,
    dataset_id: str,
    table: TableParam,
    rowid: Annotated[int, Path(ge=0)],
    version: VersionAt | None = None,
    if_none_match: IfNoneMatch = None,
) -> Response:
    """One row in full, at the version its page was read at, with the media type of each blob cell that names one: one
    Arrow IPC stream of one row (`viewer.services.plain_rows.read_row`), tagged by the table at the version read."""

    asked(f"row {rowid}")

    def _read() -> Response:
        handle = dataset_handle(state, dataset_id, caller)
        ds, info = table_at(handle, table, version)
        qualified = handle.qualified_table(table)
        key = AnswerKey(dataset=dataset_of(handle), reads=(TableRead.of(qualified, ds),), request=request_digest(declared_digest(handle), "row", rowid))
        return answer_bytes(state.answers, key, if_none_match, lambda: arrow_body(read_row(ds, info, qualified, rowid, handle.source)))

    return await run_in_threadpool(_read)
