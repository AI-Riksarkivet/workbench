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

from lance_atlas import Distribution
from viewer.api.dependencies import ScanSlotsDep, TimedReadDep
from viewer.api.security import AUTHENTICATED, READS_DATASET, CallerDep
from viewer.services.atlas_reads import values_of
from viewer.services.derived_views import VECTOR_MAX_DIM
from viewer.services.history import MOST_VERSIONS, PAGE_VERSIONS, AsOf, TableHistory, as_of, table_history
from viewer.services.integrity import check_integrity
from viewer.services.matches import every_match, match_body
from viewer.services.plain_rows import MAX_OFFSET, MAX_PAGE, RowsQuery, SortOrder, read_page, read_row, words_of
from viewer.services.published_labels import NO_LAKEHOUSE
from viewer.services.schema import DatasetSchema, keys_and_references
from viewer.services.schema import dataset_schema as schema_of
from workbench.arrow_answers import arrow_body
from workbench.build_slots import in_turn
from workbench.exceptions import NotFoundError, UnprocessableError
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
from workbench.lancekit.descriptor import DatasetDescriptor, DeclaredBy
from workbench.lancekit.introspect import TableAt, TableInfo
from workbench.lancekit.read_at import AtParam, ReadAt, VersionAt
from workbench.lancekit.read_summary import asked, read_apart
from workbench.lancekit.registry import (
    DatasetAbsentError,
    DatasetHandle,
    DatasetRefusedError,
    LatestVersions,
    ListedDataset,
    Survey,
    UnknownDatasetError,
    Unlisted,
    read_of,
    reason_for,
    undescribed,
)
from workbench.lancekit.row_filters import FiltersParam, RowFilter
from workbench.lancekit.scans import in_scan_slot
from workbench.lancekit.suggestion import DescriptorSuggestion
from workbench.lancekit.timed_reads import SLOW_FILTER, SLOW_STORE
from workbench.media.deps import StateDep
from workbench.media.read_route import ReadRoute
from workbench.media.state import AppState, dataset_handle
from workbench.media.suggestions import descriptor_suggestion


logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api", tags=["datasets"], route_class=ReadRoute)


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
    #: Whether every table of it is one a publish wrote (`workbench.published_labels`): it holds labels of other datasets'
    #: items, and is listed apart from them.
    published_labels: bool = False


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
    #: Why a descriptor the dataset carries is not used at all.
    problem: str | None = None
    #: What of the descriptor that applies is not used, by role, each with why
    #: (`workbench.lancekit.descriptor.DatasetDescriptor.left_out`): of the tables at the versions answered here.
    left_out: dict[str, str] = Field(default_factory=dict)
    unreadable: dict[str, str] = Field(default_factory=dict)
    read_only: str | None = None
    #: Why no published labels can be shown on its items; ``None`` where they can be asked for (`viewer.services.published_labels`).
    labels_off: str | None = None
    setup_limits: SetupLimits = Field(default_factory=SetupLimits)
    #: The moment the tables are read as of, where the read asked for one (``asof=``): every table is at the version it
    #: was at then. ``None`` for a dataset read as its caller's open holds it.
    as_of: AsOf | None = None


def _shown(descriptor: DatasetDescriptor) -> ListedShown | None:
    declared = descriptor.declared
    if declared is None:
        return None
    document = declared.document
    if document is None:
        return ListedShown(kind="text" if declared.search is not None else None, atlas=bool(declared.atlas))
    return ListedShown(
        kind=descriptor.documents_kind, pictures_by=declared.identity.doc_key if document.thumbnail is not None else None, atlas=bool(declared.atlas)
    )


def _facts(descriptor: DatasetDescriptor) -> ListedFacts:
    return ListedFacts(
        stamped=descriptor.declared is not None,
        tables={name: TableFacts(row_count=info.row_count, version=info.version, n_columns=len(info.columns)) for name, info in descriptor.tables.items()},
        capabilities=descriptor.views(),
        problem=descriptor.problem,
        unreadable=descriptor.unreadable,
        shown=_shown(descriptor),
        published_labels=bool(descriptor.tables) and all(info.published_labels for info in descriptor.tables.values()),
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
    (`DatasetHandle.as_it_stands`), so a Refresh lands on the latest whichever replica answers it; else as the
    caller's open holds it, which a dataset opened now is at the latest already, and a page open pays no catalog call
    for it (the page asks `/versions` once shortly after, `#lib/dock/newer-versions.svelte.ts`)."""
    return handle.as_it_stands() if latest else handle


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
        capabilities=descriptor.views(),
        problem=descriptor.problem,
        left_out=descriptor.left_out,
        unreadable=descriptor.unreadable,
        read_only=descriptor.read_only,
        labels_off=NO_LAKEHOUSE if state.settings.sources.lakehouse is None else None,
        as_of=moment,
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
    return await run_in_threadpool(lambda: read_apart("versions", None, lambda: held_versions(state, dataset_id, caller)))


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
    descriptor it can use, with why, 409 where that is a table Lance cannot read, and the lakehouse's own refusal for one
    it will not open."""
    handle = await run_in_threadpool(
        lambda: current(dataset_handle(state, dataset_id, caller, known_revision=descriptor_revision, at=at), latest=latest and not at)
    )
    if handle.descriptor.declared is None:
        raise undescribed(handle.descriptor)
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
    takes the pod's scan slot in its turn, or answers 503 with Retry-After, ends once nobody waits for it, and past its time or its
    bounds says what it left out. Kept until a version changes, but for one time cut. Answers ``IntegrityReport``."""

    def _open() -> tuple[AnswerKey, Callable[[threading.Event], tuple[bytes, bool]]]:
        handle = dataset_handle(state, dataset_id, caller, known_revision=descriptor_revision, at=at)
        keys, references = keys_and_references(handle.described())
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

    body, whole = await in_turn(lambda: state.answers.get_or_build_async(answer, build, size, gone=request.is_disconnected), request.is_disconnected)
    return tagged(body, answer if whole else None, media_type="application/json")


TableParam = Annotated[str, Path(min_length=1, max_length=256)]


def table_at(handle: DatasetHandle, table: str, version: str | None) -> tuple[lance.LanceDataset, TableInfo]:
    """``table`` of ``handle``'s dataset at ``version`` (at the one ``handle`` reads it at when none is named), and its facts
    there. One the dataset is held without is opened all the same: what keeps it from being read is the answer, one written,
    granted or mended since is of the dataset from now on (`DatasetHandle.sync_table_info`), and at a version named it is
    read there, by that version's own facts.

    Raises:
        NotFoundError: The dataset holds no such table, and no version of it is named.
        VersionGoneError: It holds none, or not the version named (`DatasetHandle.at`).
    """
    if version is not None:
        handle = handle.at(ReadAt(versions={table: TableAt.parse(version)}))
    elif table not in handle.descriptor.tables and table not in handle.descriptor.unreadable:
        raise NotFoundError(f"table {table!r} missing from dataset {handle.id!r}")
    # Opened first, so the facts are those of the version read: its own indices (one made since is no search at it), its rows.
    ds = handle.dataset(table)
    return ds, handle.descriptor.tables.get(table) or read_of(ds, table).info


@router.get("/datasets/{dataset_id}/tables/{table}/rows", dependencies=[READS_DATASET])
async def table_rows(
    request: Request,
    caller: CallerDep,
    state: StateDep,
    sorts: ScanSlotsDep,
    request_read: TimedReadDep,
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
    narrowed by every ``filter``, a column, an operator and a value (`workbench.lancekit.row_filters.RowFilter`;
    422 for one the table cannot answer, 400 for one past its bounds). One Arrow IPC stream of the rows as Lance reads
    them (`viewer.services.plain_rows.read_page`), tagged by the table at the version read
    (`workbench.lancekit.answers`): the same page after no commit is answered 304. A filtered read stops once every
    caller waiting for it has left, and a search or a ranking is answered in time (`workbench.lancekit.timed_reads`)."""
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
    timed = request_read if q is not None or near is not None else None
    if q is None:
        request_read.doing = "finding similar rows"

    def _open() -> tuple[AnswerKey, Callable[[threading.Event | None], bytes]]:
        handle = dataset_handle(state, dataset_id, caller)
        ds, info = table_at(handle, table, query.version)
        qualified = handle.qualified_table(table)
        key = AnswerKey(
            dataset=dataset_of(handle),
            reads=(TableRead.of(qualified, ds),),
            request=request_digest(declared_digest(handle), "rows", query.model_dump(mode="json")),
        )

        def page(stop: threading.Event | None) -> bytes:
            return arrow_body(read_page(ds, info, qualified, query, sorts, stop))

        return key, lambda stop: timed.within(lambda: page(stop), helps=SLOW_FILTER if query.filters else SLOW_STORE) if timed else page(stop)

    key, build = await (timed.run(_open, request.is_disconnected) if timed else run_in_threadpool(_open))
    if not (query.filters or query.sort or timed):
        return await run_in_threadpool(lambda: answer_bytes(state.answers, key, if_none_match, lambda: build(None)))
    if (unchanged := not_modified(key, if_none_match)) is not None:
        return unchanged

    async def answer() -> bytes:
        return await in_turn(lambda: state.answers.get_or_build_async(key, build, len, gone=request.is_disconnected), request.is_disconnected)

    return tagged(await (timed.shared(answer) if timed else answer()), key)


@router.get("/datasets/{dataset_id}/tables/{table}/matches", dependencies=[READS_DATASET])
async def table_matches(
    request: Request,
    caller: CallerDep,
    state: StateDep,
    slots: ScanSlotsDep,
    dataset_id: str,
    table: TableParam,
    filters: FiltersParam = None,
    q: Annotated[str | None, Query(min_length=1, max_length=500)] = None,
    column: Annotated[str | None, Query(max_length=256)] = None,
    version: VersionAt | None = None,
    if_none_match: IfNoneMatch = None,
) -> Response:
    """Every row of a table the words find and the filters admit, as the set of their row ids a map of the table marks
    (`viewer.services.matches`): the rows the page of the same ``q``, ``column`` and ``filter`` is cut from, but not the best
    of them alone. How many ``matched`` and the table's ``total`` are in the metadata. Bounded, stopped, tagged and refused as
    the filtered page is."""
    wanted = RowFilter.parse(filters)
    if not wanted and q is None:
        raise UnprocessableError("a match needs words or a filter")
    asked(f"every match in {table}", *([f"“{q}”"] if q else []), *(one.words for one in wanted))

    def _open() -> tuple[AnswerKey, Callable[[threading.Event], bytes]]:
        handle = dataset_handle(state, dataset_id, caller)
        ds, info = table_at(handle, table, version)
        words = None if q is None else words_of(ds, info, q, column)
        key = AnswerKey(
            dataset=dataset_of(handle),
            reads=(TableRead.of(handle.qualified_table(table), ds),),
            request=request_digest(declared_digest(handle), "matches", q, column, *(one.model_dump_json() for one in wanted)),
        )
        return key, lambda stop: match_body(every_match(ds, info, wanted, words, slots, stop), total=ds.count_rows())

    key, build = await run_in_threadpool(_open)
    if (unchanged := not_modified(key, if_none_match)) is not None:
        return unchanged
    return tagged(await in_turn(lambda: state.answers.get_or_build_async(key, build, len, gone=request.is_disconnected), request.is_disconnected), key)


@router.get("/datasets/{dataset_id}/tables/{table}/values", dependencies=[READS_DATASET], response_model=Distribution)
async def column_values(
    request: Request,
    caller: CallerDep,
    state: StateDep,
    slots: ScanSlotsDep,
    dataset_id: str,
    table: TableParam,
    column: Annotated[str, Query(min_length=1, max_length=256)],
    version: VersionAt | None = None,
    if_none_match: IfNoneMatch = None,
) -> Response:
    """The values a filter on ``column`` is chosen from: its most frequent ones with how many rows hold each, or a number's
    least and greatest (`lance_atlas.Distribution`), within the bounds a distribution is read by and with what they left out
    said. Read in the pod's scan slot, stopped once nobody waits, and kept but for one its time cut. 400 for a column whose
    values are neither numbers nor names."""
    asked(f"the values of {column}")

    def _open() -> tuple[AnswerKey, Callable[[threading.Event], Distribution]]:
        handle = dataset_handle(state, dataset_id, caller)
        ds, _ = table_at(handle, table, version)
        key = AnswerKey(
            dataset=dataset_of(handle),
            reads=(TableRead.of(handle.qualified_table(table), ds),),
            request=request_digest(declared_digest(handle), "values", column),
        )
        return key, lambda stop: in_scan_slot(slots, stop, lambda check: values_of(ds, column, check), doing="counting this column", helps="try again")

    key, build = await run_in_threadpool(_open)
    if (unchanged := not_modified(key, if_none_match)) is not None:
        return unchanged

    def size(found: Distribution) -> int:
        # One time cut is not kept: asked again, it may be reached.
        return sys.maxsize if "seconds" in found.cut else len(found.model_dump_json())

    found = await in_turn(lambda: state.answers.get_or_build_async(key, build, size, gone=request.is_disconnected), request.is_disconnected)
    return tagged(found.model_dump_json().encode(), None if "seconds" in found.cut else key, media_type="application/json")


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
