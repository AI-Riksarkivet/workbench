"""The media plane's datasets, found and opened through lance-namespace as the caller, in every declared source.

A dataset is a namespace of a source that holds tables, at any depth, written ``<source>~<namespace id>``
(`workbench.sources`; `lance_docs/ns_catalog/namespace/object-relationship.md` § Object Identifier), and its tables are
what ListTables answers there. Every table opens with
``lance.dataset(namespace_client=..., table_id=[*namespace, table])``, and a lancedb table through a
``LanceNamespaceDBConnection`` on the same namespace client (``open_table(name, namespace_path=namespace)``): both ask
DescribeTable for the table's location and read with the storage options it returns, which on rask carry the credential
the catalog vends this caller (`lance_docs/ns_catalog/spec.yaml` § DescribeTableResponse.storage_options). This process
holds no store credential: a source that vends none is read on the workload's own identity.

On a lakehouse the namespace client presents the caller's own token, asked per call, so a handle is the caller's: the
cache is keyed on the caller's principal key and the dataset, never on a token, and one caller's handle (and the
credential its tables were opened on) is never served to another. A handle reuses each open until shortly before its
vend expires, so a read costs one DescribeTable (one store session minted on rask) per table per vend lifetime rather than
per request; a lancedb table, pinned at a version its storage bases were checked at, costs one more for each new version
of the table it is handed out at (`DatasetHandle.open_table`). Refreshing a credential during a long read is
pylance's: a dataset opened through a namespace client builds a storage options provider that asks the namespace again
as the credential nears expiry (pylance 13.0.0, ``lance/__init__.py`` ``dataset`` notes and ``LanceDataset.__init__``).

Every open a caller makes on a source shares that caller's own ``lance.Session`` and ``lancedb.Session``
(`workbench.lancekit.sessions.CallerSessions`), never another caller's: a session reuses a live store for a location
whatever credential the next open was vended. The process keeps at most :data:`~workbench.media.memory.CALLER_SESSIONS`
callers' sessions on each source, none unread for :data:`SESSION_IDLE_S`, and the cache room the pod's memory budget
leaves them is divided evenly among the (caller, source) pairs kept now (`workbench.lancekit.sessions.SessionPool`), so a
pair kept alone holds all of it. When a pair is dropped, so are its handles and the room it held; a request already
reading on a dropped pair carries on, its lance session holding nothing more, and its lancedb session charged to the room
until the request lets go of what it opened.
"""

from __future__ import annotations

import contextvars
import functools
import json
import logging
import threading
import time
import weakref
from collections import OrderedDict
from collections.abc import Callable, Container, Generator, Iterable, Iterator, Mapping, Sequence
from collections.abc import Set as AbstractSet
from concurrent.futures import Future, ThreadPoolExecutor
from concurrent.futures import TimeoutError as FutureTimeoutError
from contextlib import contextmanager, suppress
from datetime import timedelta
from enum import StrEnum
from pathlib import Path
from typing import Final, NoReturn, Protocol

import lance
import lance_namespace
import lancedb
import psycopg
from lance_namespace import DescribeTableRequest, LanceNamespace, ListNamespacesRequest, ListTablesRequest
from lancedb.namespace import LanceNamespaceDBConnection
from opentelemetry import metrics
from pydantic import BaseModel, ConfigDict, Field, PrivateAttr, ValidationError

from workbench import lance_metrics as lance_metrics  # Its import has each app report Lance's metrics.
from workbench import signals
from workbench.descriptors import DescriptorStore, PersonDescriptor, PostgresDescriptors
from workbench.exceptions import DomainError, ForbiddenError, NotFoundError, ServiceUnavailableError, UnauthorizedError
from workbench.governed.pooled import pool_bound
from workbench.governed.token_exchange import LakehouseCaller
from workbench.lancekit import read_summary
from workbench.lancekit.absence import reads_as_absent
from workbench.lancekit.catalog import CALL_THREADS, CALL_TIMEOUT_S, bounded, opening_through, translate_catalog_errors
from workbench.lancekit.confined import OutsideDeclaredBase, OutsideDeclaredLocations
from workbench.lancekit.descriptor import DESCRIPTOR_METADATA_KEY, DatasetDescriptor, Declared, DeclaredBy, stamp_digest, validate_descriptor
from workbench.lancekit.graph_contract import answers_in, read_in
from workbench.lancekit.introspect import TableAt, TableInfo, dataset_info
from workbench.lancekit.read_at import MOST_TABLES, ReadAt, VersionGoneError, checkout, require_version, version_failure
from workbench.lancekit.sessions import CallerSessions, SessionPool
from workbench.lancekit.unreadable import TableDamagedError, TableTooNewError, TableUnreadableError, naming_unreadable
from workbench.media.config import MediaSettings
from workbench.media.memory import CALLER_SESSIONS
from workbench.outage import reads_as_store_outage
from workbench.source_names import check_segments
from workbench.sources import (
    NamespaceSource,
    RaskSource,
    TablesSource,
    annotatable,
    connect_as,
    connect_source,
    lists_alike,
    qualify,
    require_admitted,
    require_bases_declared,
)


logger = logging.getLogger(__name__)

#: How many (caller, dataset) handles one process keeps per source. A handle holds a namespace client and a descriptor,
#: not table bytes. A listing finds up to :data:`DISCOVERY_NAMESPACES` datasets of each source and opens none of them;
#: each is opened when it is read, so the cache holds several listings' worth of a person's reads.
HANDLES_PER_SOURCE: Final = 4 * 256
#: How long before a vend's expiry an open stops being reused.
EXPIRY_MARGIN_S: Final = 60.0
#: How long an open on storage options that name no expiry is reused.
UNEXPIRING_OPEN_TTL_S: Final = 300.0
#: How long a caller's sessions on a source are kept unread before they and their handles are dropped and their room is
#: shared by the callers still reading. As long as an open that names no expiry is reused: what such a caller loses is
#: what a read after that long opens again anyway, and their indices, read again once on their return.
SESSION_IDLE_S: Final = UNEXPIRING_OPEN_TTL_S
#: The most namespaces one source's discovery visits, and the deepest it walks: a catalog's shape is its own, and a
#: listing a person waits on is bounded whatever that shape is.
DISCOVERY_NAMESPACES: Final = 256
DISCOVERY_DEPTH: Final = 8
#: The most names one listing's pages may answer, and the most pages it reads, past which the listing is cut and says so.
LISTING_NAMES: Final = 2000
LISTING_PAGES: Final = 100
#: How long a list of the datasets waits for the sources' walks, every listing of each together, each source walked on
#: its own thread at once: a source not done by then is listed as far as it answered and says why
#: (:attr:`SourceDiscovery.unanswered`). Well inside the app's read timeout (8 s, `FETCH_TIMEOUT_MS` in
#: `frontend/app/src/lib/api/client.ts`), so a held source never costs a person the sources that answered.
DISCOVERY_DEADLINE_S: Final = 5.0
#: How many people's walks of one source may hold a slot at once in a process. A person has one walk of a source holding
#: a slot: a list of theirs asked meanwhile reads that walk, and never asks the catalog again, so no one person's lists
#: hold up another's. A list that finds every slot held waits for one until its deadline.
SURVEYS_PER_SOURCE: Final = 8
#: How long past its deadline a walk holds its slot. pylance's REST client bounds no call (`workbench.lancekit.catalog`;
#: measured again 2026-12-20 on pylance 15.0.0: its documented properties are `uri`, `delimiter`, `header.*` and
#: `tls.*`, and a connection that is accepted and never answered was still waiting after 400 s), so a walk's thread may
#: never end: its slot is given back at its deadline and this grace, and its thread counted as abandoned until it ends.
SLOT_GRACE_S: Final = 10.0
#: At this many abandoned walks of one source still waiting on its catalog no new walk of it starts: the source is named
#: as not answering, and asked nothing, until one of them ends. A walk starts only below this and below
#: :data:`SURVEYS_PER_SOURCE`, so a source's walks hold at most 15 threads (7 abandoned and 8 holding slots, which may all
#: fall due), however long its calls never answer.
ABANDONED_PER_SOURCE: Final = 8
#: What a table the catalog lists and Lance cannot find is, in words a person reads. DeclareTable reserves a name and a
#: location and writes no data (`lance_docs/ns_catalog/namespace/supported-catalogs/lance-dir.md` § DeclareTable), so a
#: declared table no one has written is listed with no version to open, as one whose data was removed is; measured
#: 2026-11-16, the dev lakehouse lists three such tables, each with a `declare_table` its only event and no version.
LISTED_NOT_WRITTEN: Final = "the catalog lists it, but holds no version of it to read: declared and never written, or its data removed"
#: How long a held dataset is answered as it was found before its namespace is listed again (one ListTables, no vend,
#: `lance_docs/ns_catalog/spec.yaml` § ListTables): a table made, written or granted since is seen within this, and one
#: found holding a listed table with no version to read is not opened again on every page meanwhile.
ABSENT_RECHECK_S: Final = 60.0
#: Why a table a lakehouse lists to the caller is left out of their dataset when its rows are refused to them: a
#: lakehouse lists a table to a caller who may only describe it (rask's `describer` access level), and refuses them a
#: read of its data.
LISTED_NOT_YOURS: Final = "the catalog lists it, but does not let you read its rows"
#: Why a dataset every table of which the catalog lists to the caller and refuses them the rows of cannot be opened. It
#: says only what the caller's own ListTables (the tables) and their own opens (the refusals) answered them.
LISTED_NONE_YOURS: Final = "the catalog lists its tables, but does not let you read the rows of any of them"
#: How long a caller's held dataset is served before the descriptor a person set is asked again whether it changed (its
#: revision, one row) and, where it applies, whether each table it names still has its identity (a DescribeTable each):
#: the longest a save, a clear or a table made again goes unseen here. The service that saves forgets the dataset at
#: once (:meth:`DatasetRegistry.forget`).
RECORD_RECHECK_S: Final = 30.0
#: The revision a dataset is held at when its person-set descriptor could not be read: one no record has, so the next
#: check that reaches the store reads the dataset again.
RECORD_UNREAD: Final = -1
#: How many checks of a dataset's record one caller's stated revisions (``known_revision``) may ask for within
#: :data:`FORCED_WINDOW_S`: a caller who just saw a save or a clear is answered with it at once, and none makes the store
#: read more often than this for one dataset.
FORCED_CHECKS: Final = 3
FORCED_WINDOW_S: Final = 1.0
#: How long a caller is told to wait before asking again while the descriptors' database cannot be reached.
OUTAGE_RETRY_AFTER_S: Final = 5
#: The property a lakehouse's DescribeTable answers a table's uuid under: the identity a table made again under the same
#: name does not share.
TABLE_UUID_PROPERTY: Final = "rask.uuid"


#: How long one check of a dataset's latest versions (:meth:`DatasetHandle.latest_versions`) goes on asking tables, on
#: the handle's clock: a check past it answers the tables it asked about and names the rest (``unchecked``). It is read
#: as each table's ask starts on its thread, so the asks under way when it passes are still asked to the end:
#: :data:`VERSIONS_WAIT_S`.
VERSIONS_DEADLINE_S: Final = 10.0
#: How many tables one check asks at once. On a lakehouse each ask is two catalog calls one after the other (a
#: DescribeTable, then a ListTableVersions), so a check of seven tables asked one at a time is fourteen round trips (850 ms
#: on the development estate), and asked four at a time two rounds of two (`docs/design/data-path.md` §6). Four, a
#: quarter of the catalog-call threads (`workbench.lancekit.catalog.CALL_THREADS`, 16), so one check never takes more
#: than a quarter of them from the readers' own calls.
VERSIONS_FAN_OUT: Final = 4
#: How long an ask waits on a check of the same caller and dataset already under way before it is answered 503 with
#: Retry-After: the deadline, then the asks under way when it passed (at most :data:`VERSIONS_FAN_OUT`, together), each
#: of which may take its reopen (a DescribeTable with a vend, and the open's own read of the manifest) and on a
#: lakehouse the identity's DescribeTable and the ListTableVersions of its latest version, each bounded by
#: ``CALL_TIMEOUT_S``.
VERSIONS_WAIT_S: Final = VERSIONS_DEADLINE_S + 4 * CALL_TIMEOUT_S
#: A check answered this recently (on the handle's clock) is the answer to a facts or descriptor read of the same caller
#: and dataset that asks for the latest versions (:meth:`DatasetHandle.as_it_stands`): a Refresh reads the facts then the
#: descriptor, and pays for one check. The handle is the caller's alone, so no one else is answered from it; a write in
#: that moment is seen by the next poll.
VERSIONS_FRESH_S: Final = 2.0
#: The reason a check names a table it did not ask about because its deadline passed.
NOT_ASKED: Final = "not asked: the check ran out of time"
#: The threads every check's table asks, and every dataset open's tables (:func:`_opened_tables`), run on, each at most
#: :data:`VERSIONS_FAN_OUT` of one check or open at once: as many as
#: the catalog-call threads, since an ask holds one catalog call at a time and more would only wait there. An ask holds
#: its thread only while its calls are waited for (each bounded by ``CALL_TIMEOUT_S``, `workbench.lancekit.catalog.bounded`),
#: so a catalog that never answers holds none of these for good.
_VERSION_ASKS: Final = ThreadPoolExecutor(max_workers=CALL_THREADS, thread_name_prefix="versions-ask")


class UnknownDatasetError(LookupError):
    """The id names no dataset the catalog shows this caller."""


class DatasetAbsentError(UnknownDatasetError):
    """Every table the catalog lists in the dataset holds no version to read (:data:`LISTED_NOT_WRITTEN`)."""


class DatasetRefusedError(ForbiddenError):
    """The catalog lists every table of the dataset to the caller and refuses them each one's rows
    (:data:`LISTED_NONE_YOURS`): the catalog's answer, told apart from the workbench's own source gate, whose refusal is a
    plain :class:`ForbiddenError` (`workbench.sources.require_admitted`)."""


class DescribedAnewError(ServiceUnavailableError):
    """The dataset's roles, or its tables' columns, are others now than a read of it began by: the caller's handle is the
    dataset opened again, so the read made once more goes by what stands (`workbench.media.read_route` makes it at once)."""

    def __init__(self, dataset_id: str) -> None:
        super().__init__(
            f"the tables of {dataset_id!r}, or its description, changed since they were last read: ask once more, and the answer goes by them as they are now",
            headers={"Retry-After": "1"},
        )


#: The answers a dataset that cannot be opened is given, unopened, for :data:`ABSENT_RECHECK_S` after an open found it so.
type Unopenable = type[DatasetAbsentError] | type[DatasetRefusedError]


def _unopenable(kind: Unopenable, dataset_id: str) -> DatasetAbsentError | DatasetRefusedError:
    return kind(f"dataset {dataset_id!r}: {LISTED_NOT_WRITTEN if kind is DatasetAbsentError else LISTED_NONE_YOURS}")


def _open(source: RaskSource | NamespaceSource | TablesSource, client: LanceNamespace, table_id: list[str], session: lance.Session) -> lance.LanceDataset:
    """One table of ``source`` at its latest version, through ``client`` on the storage options its DescribeTable answers,
    its storage bases where the source admits them (`workbench.sources.require_bases_declared`).

    Raises:
        lance_namespace.PermissionDeniedError: The catalog lists the table to the caller and refuses them its data
            (`_raise_if_refused`).
        OutsideDeclaredBase: The table registers a storage base outside what the source declares.
        TableUnreadableError: Lance cannot read the table's newest version.
    """
    try:
        with naming_unreadable(table_id[-1]):
            ds = bounded(lambda: lance.dataset(namespace_client=client, table_id=table_id, session=session))
    except (ValueError, OSError) as exc:
        if not reads_as_absent(exc):
            _raise_if_refused(client, table_id, exc)
        raise
    require_bases_declared(ds, source, table_id[-1])
    return ds


def open_once(
    source: RaskSource | NamespaceSource | TablesSource, caller: LakehouseCaller, table_id: list[str], session: lance.Session, at: TableAt | None = None
) -> lance.LanceDataset:
    """``source``'s table ``table_id`` at ``at``, or at its latest version, opened for one request as ``caller`` through the source's
    namespace on the storage options its DescribeTable answers, its storage bases held to the source; on ``session``, the
    caller's own on that source (:meth:`DatasetRegistry.caller_sessions`), so its caches are within the pod's budget and
    never another caller's (:class:`CallerSessions` says why a session is never shared). Catalog and store failures reach
    the caller as pylance raises them, for the door to name, but a table Lance cannot read for what it is
    (:class:`TableUnreadableError`)."""
    client = connect_as(source, caller)
    with read_summary.opening(qualify(source, table_id)) as got:
        if at is not None:
            ds = _open_version(client, table_id, at, session)
        else:
            with naming_unreadable(table_id[-1]):
                ds = bounded(lambda: lance.dataset(namespace_client=client, table_id=table_id, session=session))
        require_bases_declared(ds, source, table_id[-1])
        return got(ds)


def open_at(
    source: RaskSource | NamespaceSource | TablesSource, caller: LakehouseCaller, table_id: list[str], at: TableAt, session: lance.Session
) -> lance.LanceDataset:
    """``source``'s table ``table_id`` at ``at``, through the source's namespace as ``caller`` (the tokens they
    carry, with no source gate: a signed media link is its own permission, `viewer.services.signed_media`) on the storage
    options its DescribeTable answers, on ``session`` (one identity's own)."""
    with read_summary.opening(qualify(source, table_id)) as got:
        return got(_open_version(connect_source(source, person=caller.token, service=caller.service), table_id, at, session))


def _open_version(client: LanceNamespace, table_id: list[str], at: TableAt, session: lance.Session) -> lance.LanceDataset:
    """One table at ``at``, opened through ``client``: that version's manifest alone is read, so one is opened beside a
    newest version Lance cannot read. Its storage bases are the caller's to hold to the source.

    Raises:
        VersionGoneError: The table holds no such version any more.
        TableUnreadableError: Lance cannot read that version, or, where that version is not there, the table's newest.
    """
    table = table_id[-1]
    with naming_unreadable(table):
        try:
            ds = bounded(lambda: lance.dataset(namespace_client=client, table_id=table_id, version=at.version, session=session))
        except (OSError, ValueError) as exc:
            # Why, from the versions the table holds now (`read_at.version_failure`), asked of an open of it at its latest:
            # a table gone as a whole fails that open, which the catalog says by name.
            latest = bounded(lambda: lance.dataset(namespace_client=client, table_id=table_id, session=session))
            if (why := version_failure(latest, table, at.version)) is not None:
                raise why from exc
            raise
    require_version(ds, table, at)
    return ds


def _raise_if_refused(client: LanceNamespace, table_id: list[str], failure: Exception) -> None:
    """Raise the catalog's refusal of ``table_id``'s data to the caller, if that is why an open failed.

    pylance's open leaves DescribeTable's `vend_credentials` unset, and the spec lets the catalog then decide whether to
    vend (`lance_docs/ns_catalog/spec.yaml` § DescribeTableRequest.vend_credentials). A lakehouse answers a caller it
    refuses the data with no credential at all, so the open fails in the store; only a describe that asks for the vend
    gets its verdict. Measured 2026-11-26 on rask `c5dca08ee`: a `describer` is answered 200 with no credential when the
    vend is unset, and 403 code 15 ("can_read_data required ... to vend credentials") when it is asked for. Asked only
    after a failed open, so an open that succeeds costs nothing more; any other answer leaves ``failure`` standing.
    """
    try:
        bounded(lambda: client.describe_table(DescribeTableRequest(id=table_id, vend_credentials=True)))
    except lance_namespace.PermissionDeniedError as refusal:
        raise refusal from failure
    except Exception:  # A diagnosis that cannot be made leaves the open's own failure to be reported.
        logger.debug("why table %s could not be opened was not answered", "$".join(table_id), exc_info=True)


def reusable_until(storage_options: Mapping[str, str] | None, *, clock: Callable[[], float] = time.monotonic) -> float:
    """The deadline on ``clock`` an open made on ``storage_options`` may be reused until.

    A vend that expires says when, in ``expires_at_millis`` (`lance_docs/ns_catalog/spec.yaml` §
    DescribeTableResponse.storage_options); the open is reused until :data:`EXPIRY_MARGIN_S` before it, so a reader never
    starts on a credential about to lapse. One that names no expiry (a directory catalog's, which vends nothing) is reused
    for :data:`UNEXPIRING_OPEN_TTL_S`, so a grant the catalog withdraws is asked again within that bound.
    """
    expires_at = (storage_options or {}).get("expires_at_millis")
    if expires_at is None:
        return clock() + UNEXPIRING_OPEN_TTL_S
    return clock() + (int(expires_at) / 1000 - time.time()) - EXPIRY_MARGIN_S


class _Opened(BaseModel):
    """One table this caller opened, and until when the open may be reused."""

    model_config = ConfigDict(arbitrary_types_allowed=True)

    table: lance.LanceDataset | lancedb.table.Table
    until: float
    #: For a lancedb table: the dataset its storage bases were held to the source on, at the version the table is pinned
    #: at, which a reuse asks for the latest version without a vend.
    checked: lance.LanceDataset | None = None
    #: The identity the source gave the table when it was opened (:func:`table_identity`), which a reuse asks again.
    identity: str | None = None
    #: For a lancedb table: the generation of the caller's lancedb session it was opened on
    #: (`workbench.lancekit.sessions.CallerSessions.generation`); a table of an earlier one is never reused.
    generation: int = 0


def latest_of(held: lance.LanceDataset) -> lance.LanceDataset:
    """``held``'s table at its latest version, as the store holds it now, on ``held``'s own credential.

    A copy (``checkout_version`` of the version held, which reads nothing) moved to the latest (``checkout_latest``):
    measured 2026-12-05 on pylance 15.0.0, ``checkout_version(latest_version)`` on a dataset whose table was dropped
    and made again at the same location with the same version number answers the manifest it already held (the old
    table, its files gone), where ``checkout_latest`` reads the new one; on an unchanged table it reads no object
    (`io_stats_incremental` 0 read IOPS). How the latest version is found is the store's listing of `_versions/`
    (`lance_docs/lance/format/table/transaction.md:24-31`, `layout.md:226-240`), or, where DescribeTable answered
    ``managed_versioning`` (`lance_docs/ns_catalog/spec.yaml:2920-2925`), the namespace's ListTableVersions on the
    namespace client the open holds (measured on pylance 15.0.0: ``checkout_latest`` asks it once)."""
    latest = held.checkout_version(held.version)
    latest.checkout_latest()
    return latest


class _TableRead(BaseModel):
    """One version of a table as a dataset's description is judged by it: its facts, and the descriptor its writer
    stamped on it, as the version holds it."""

    info: TableInfo
    stamp: bytes | None

    def shaped_as(self, info: TableInfo, stamp: bytes | None) -> bool:
        """Whether ``info``, with ``stamp``, is of this one's shape: the same columns with their types, the same stated key
        and the same stamp. Rows, fragments and indexes are no part of what a description names or a read begins by, so a
        write that changed only those leaves what is held as it was judged."""
        return self.info.columns == info.columns and self.info.primary_key == info.primary_key and self.stamp == stamp


def _table_read(ds: lance.LanceDataset, name: str) -> _TableRead:
    """``ds``'s facts (:func:`dataset_info`) and stamp, from the manifest it already holds."""
    return _TableRead(info=dataset_info(ds, name), stamp=(ds.schema.metadata or {}).get(DESCRIPTOR_METADATA_KEY) or None)


class LatestVersions(BaseModel):
    """A dataset's tables at their latest versions, as one caller may read them now (:meth:`DatasetHandle.latest_versions`)."""

    tables: dict[str, TableAt]
    #: The tables the check has no version of, each with why: not asked before its deadline (:data:`NOT_ASKED`), or the
    #: table's own failure, as a person reads it (:func:`reason_for`), which fails no other table's answer.
    unchecked: dict[str, str] = Field(default_factory=dict)
    #: False where this caller holds no open of the dataset now (none of their reads of it for
    #: :data:`SESSION_IDLE_S`): a check asks only what the caller's own reads hold open and is no read itself, so it opens
    #: nothing; it is asked again once they read.
    held: bool = True


def undescribed(descriptor: DatasetDescriptor) -> NotFoundError:
    """What a read that goes by a dataset's roles is refused with where it has none, or none that can be used, with why."""
    why = f" ({descriptor.problem})" if descriptor.problem else ""
    return NotFoundError(f"dataset {descriptor.id!r} declares no workbench descriptor it can use{why}: it is shown as a plain table")


class DatasetHandle(BaseModel):
    """One dataset as one caller sees it: its namespace, its descriptor, and the caller's namespace client and sessions,
    which every table of it opens through."""

    model_config = ConfigDict(arbitrary_types_allowed=True)

    id: str
    source: RaskSource | NamespaceSource | TablesSource
    namespace: list[str]
    descriptor: DatasetDescriptor
    client: LanceNamespace
    sessions: CallerSessions
    #: The registry's clock, which a reuse of an open is measured on (:func:`reusable_until`).
    clock: Callable[[], float] = time.monotonic

    #: What may describe the dataset, by which its description is judged at other versions than those held, and the way
    #: to open it again whole: the registry's, which gives both as it opens it (:meth:`DatasetRegistry._open_whole`).
    _descriptions: _Descriptions = PrivateAttr()
    _renew: Callable[[DatasetHandle], DatasetHandle] = PrivateAttr()
    #: Whether a check found a table the description was not judged on (:meth:`_folded`): the dataset is opened again
    #: whole by the next read that asks for it as it stands (:meth:`as_it_stands`, :meth:`described`), or that finds it due
    #: a new listing.
    _outgrown: bool = PrivateAttr(default=False)
    #: When, on :attr:`clock`, the tables that say what describes the dataset were last looked at (:meth:`described`).
    _looked: float = PrivateAttr(default=0.0)
    #: The tables the dataset's namespace listed when a read named one this handle does not know, and when on
    #: :attr:`clock` (:meth:`_lists_now`), one listing at a time.
    _listed: tuple[float, frozenset[str]] | None = PrivateAttr(default=None)
    #: The listing under way, whose outcome every read that needs one is given.
    _listing: Future[frozenset[str]] | None = PrivateAttr(default=None)
    _sync_lock: threading.Lock = PrivateAttr(default_factory=threading.Lock)
    _opened_lock: threading.Lock = PrivateAttr(default_factory=threading.Lock)
    #: This caller's opens of this dataset's tables, by (``lance`` or ``lancedb``, table); a dataset has few tables, so
    #: the handle cache's bound bounds these too.
    _opened: dict[tuple[str, str], _Opened] = PrivateAttr(default_factory=dict)
    #: The lancedb connection on the caller's lancedb session, made on the first lancedb open, and the session's
    #: generation it was made on (`workbench.lancekit.sessions.CallerSessions.generation`).
    _connection: lancedb.DBConnection | None = PrivateAttr(default=None)
    _connection_generation: int = PrivateAttr(default=0)
    #: The check of the tables' latest versions under way for this caller and dataset, which another ask waits on.
    _versions_check: Future[LatestVersions] | None = PrivateAttr(default=None)
    #: The last check answered, and when on :attr:`clock` (:data:`VERSIONS_FRESH_S`).
    _versions_checked: tuple[float, LatestVersions] | None = PrivateAttr(default=None)
    #: The reads at named versions (:class:`PinnedHandle`): each (table, version) checked out of the held open of the
    #: table, kept with the open it came from and served while the open held is of the same commit (one met beside
    #: another is dropped then), and that version's facts and stamp; at most :data:`MOST_TABLES` of each, the least
    #: recently used dropped.
    _checkouts: OrderedDict[tuple[str, TableAt], tuple[lance.LanceDataset, lance.LanceDataset]] = PrivateAttr(default_factory=OrderedDict)
    _reads_at: OrderedDict[tuple[str, TableAt], _TableRead] = PrivateAttr(default_factory=OrderedDict)

    def model_post_init(self, _context: object) -> None:
        self._looked = self.clock()

    def connection(self) -> tuple[lancedb.DBConnection, int]:
        """The lancedb connection on the same namespace client (so lancedb's opens carry the same token and trace
        context), on the caller's current lancedb session, and that session's generation. One made on a session since
        retired is made again, and every table opened through it let go. The session is asked for under the handle's
        lock (the pool takes no other lock under its own, so this order cannot deadlock), so the connection kept is
        always the one made for the generation it names; a table opened on it after a retirement is never kept nor
        reused (:meth:`pinned`, :meth:`_keep`)."""
        with self._opened_lock:
            if self._connection is not None and self._connection_generation == self.sessions.generation:
                return self._connection, self._connection_generation
            self._drop_lancedb()
            grant = self.sessions.lancedb_session()
            try:
                connection = LanceNamespaceDBConnection(namespace_client=self.client, session=grant.session, read_consistency_interval=timedelta(0))
            except BaseException:
                self.sessions.unused(grant)
                raise
            self.sessions.connected(grant, connection)
            self._connection, self._connection_generation = connection, grant.generation
            return connection, grant.generation

    def release_lancedb(self) -> None:
        """Let go of the lancedb connection and every table opened through it: the caller's lancedb session was retired
        or their sessions dropped (`workbench.lancekit.sessions.SessionPool`), and the next lancedb open makes them on the
        current one. A request already holding a table keeps it, and its session stays charged, until it lets go."""
        with self._opened_lock:
            self._drop_lancedb()

    def _drop_lancedb(self) -> None:
        """Under ``_opened_lock``."""
        self._connection = None
        for key in [key for key in self._opened if key[0] == "lancedb"]:
            del self._opened[key]

    def table_id(self, table: str) -> list[str]:
        """The catalog identifier of one of this dataset's tables."""
        return [*self.namespace, table]

    @property
    def declared(self) -> Declared:
        """The dataset's declared roles, as its tables stand (:meth:`described`).

        Raises:
            NotFoundError: The dataset declares none: it is shown as a plain table, and a door that needs a role refuses.
            DescribedAnewError: As :meth:`described` raises it.
        """
        descriptor = self.described()
        if descriptor.declared is None:
            raise undescribed(descriptor)
        return descriptor.declared

    def described(self) -> DatasetDescriptor:
        """What the dataset says of itself, for a read that goes by its roles and names no version of its tables.

        A table such a read opens is judged as it opens it (:meth:`sync_table_info`). What it would never come across is
        looked for here, once in :data:`ABSENT_RECHECK_S`: another stamp on a table that carries one, or, on a dataset
        nothing describes, which a read by roles is refused before it opens a table, a stamp on any. Each is asked as a
        check asks it (:meth:`latest_versions`), and the read starts over (:meth:`_start_over`) where one says otherwise, or
        where a check found so since.

        Raises:
            DescribedAnewError: A table of the dataset is of another shape than its description was judged on
                (:meth:`_TableRead.shaped_as`).
        """
        with self._opened_lock:
            due = self.clock() - self._looked >= ABSENT_RECHECK_S
            if due:
                self._looked = self.clock()
        if due:
            self._check_versions(self.descriptor.tables if self.descriptor.declared is None else self._descriptions.stamps)
        if self._outgrown:
            self._start_over()
        return self.descriptor

    def qualified_table(self, table: str) -> str:
        """A table of this dataset by its qualified name (``<source>~<namespace>$<table>``)."""
        return qualify(self.source, self.table_id(table))

    def dataset(self, table: str) -> lance.LanceDataset:
        """One table at its latest version, opened through the namespace on the storage options DescribeTable vends.

        The open is this caller's and is reused until shortly before its vend expires (:func:`reusable_until`): a reuse
        asks the store for the latest version (``latest_version``, a manifest listing on the same vended credential) and
        no DescribeTable, so a read does not mint a store session per request. What a reuse returns is a copy at the
        latest version, never the cached object moved, so concurrent readers do not see each other's checkout.

        Raises:
            NotFoundError: The catalog holds no such table in this dataset.
            TableUnreadableError: Lance cannot read its newest version.
            DescribedAnewError: That version is of another shape than the description was judged on
                (:meth:`sync_table_info`), or the table held readable is not any more (:meth:`_as_it_is_held`).
        """
        with read_summary.opening(self.qualified_table(table)) as got, self._as_it_is_held(table):
            ds = got(self._latest(table))
        self.sync_table_info(table, ds)
        read_summary.opened(self.qualified_table(table), int(ds.version))
        return ds

    def latest_versions(self, *, fresh_within: float = 0.0) -> LatestVersions:
        """Every table of the dataset at its latest version, as this caller reads it now, its facts brought to it
        (:meth:`dataset`, :meth:`sync_table_info`).

        Each table is asked as :meth:`dataset` asks it, on the caller's own open and credential: a copy of the held open
        moved to the latest (:func:`latest_of`), which on a table that has not changed reads no object from a store. On a
        lakehouse that is two catalog calls a table: the DescribeTable that holds the open to the table's uuid
        (:meth:`_still_the_table`; ListTableVersions names no uuid, `lance_docs/ns_catalog/spec.yaml:4725-4740` and
        `:5070-5100`, so it cannot tell a table made again under its name), then, under managed versioning, the
        ListTableVersions of its latest version. The tables are asked :data:`VERSIONS_FAN_OUT` at once, so a check takes
        about a table's two calls for each such round, not for each table. Nothing of it is kept for anyone else.

        A table that fails is named in ``unchecked`` with why, and fails no other table's answer. One check runs at a
        time for a caller and dataset (this handle is theirs alone): an ask while one is under way is answered with its
        outcome, or 503 with Retry-After past :data:`VERSIONS_WAIT_S`. A check answered within ``fresh_within`` seconds
        (on :attr:`clock`) is answered again without asking. A table whose ask starts once
        :data:`VERSIONS_DEADLINE_S` has passed is not asked, and is named as not asked about.

        Raises:
            ServiceUnavailableError: A check under way did not end within :data:`VERSIONS_WAIT_S`.
            UnauthorizedError: The catalog did not accept the caller's credential, which no table's answer stands for.
        """
        with self._opened_lock:
            last = self._versions_checked
            if last is not None and fresh_within > 0 and self.clock() - last[0] <= fresh_within:
                return last[1]
            running = self._versions_check
            owner = running is None
            if running is None:
                running = self._versions_check = Future()
        if not owner:
            try:
                return running.result(timeout=VERSIONS_WAIT_S)
            except FutureTimeoutError as exc:
                raise ServiceUnavailableError(
                    f"the latest versions of {self.id!r} are being checked and the check has not ended",
                    headers={"Retry-After": str(OUTAGE_RETRY_AFTER_S)},
                ) from exc
        try:
            checked = self._check_versions(self.descriptor.tables)
        except BaseException as exc:
            running.set_exception(exc)
            raise
        else:
            for name, at in checked.tables.items():
                read_summary.opened(self.qualified_table(name), at.version)
            with self._opened_lock:
                self._versions_checked = (self.clock(), checked)
            running.set_result(checked)
            return checked
        finally:
            with self._opened_lock:
                self._versions_check = None

    def _check_versions(self, names: Iterable[str]) -> LatestVersions:
        """Each table of ``names`` asked on :data:`_VERSION_ASKS`, at most :data:`VERSIONS_FAN_OUT` at once, in the caller's context
        (its trace and token); an ask that starts once the deadline has passed asks nothing (:data:`NOT_ASKED`). Every
        ask is waited for (each bounded by its catalog calls' own) before the check answers or raises, so nothing of
        it outlives the check."""
        deadline = self.clock() + VERSIONS_DEADLINE_S
        slots = threading.Semaphore(VERSIONS_FAN_OUT)
        asks: dict[str, Future[TableAt | str]] = {}

        def ask(name: str) -> TableAt | str:
            try:
                if self.clock() >= deadline:
                    return NOT_ASKED
                return self._table_version(name)
            finally:
                slots.release()

        for name in sorted(names):
            slots.acquire()
            context = contextvars.copy_context()
            asks[name] = _VERSION_ASKS.submit(lambda name=name, context=context: context.run(ask, name))
        tables: dict[str, TableAt] = {}
        unchecked: dict[str, str] = {}
        failed: BaseException | None = None
        for name, future in asks.items():
            try:
                answer = future.result()
            except BaseException as exc:
                # The first failure is raised once every ask has ended: a refusal of the caller's credential, or a fault.
                failed = failed or exc
                continue
            if isinstance(answer, TableAt):
                tables[name] = answer
            else:
                unchecked[name] = answer
        if failed is not None:
            raise failed
        return LatestVersions(tables=tables, unchecked=unchecked)

    def _table_version(self, name: str) -> TableAt | str:
        """``name`` at its latest version, its facts folded in (:meth:`_folded`), or why it could not be read
        (:func:`reason_for`), which fails no other table's ask. A version the description was not judged on, or one Lance
        cannot read, only marks the handle outgrown: a check is no read, and opens no dataset.

        Raises:
            UnauthorizedError: The catalog did not accept the caller's credential (or another of ``_REFUSALS``).
        """
        try:
            ds = self._latest(name)
        except _REFUSALS:
            raise
        except (DomainError, lance_namespace.LanceNamespaceError, ValueError, OSError) as exc:
            logger.warning("latest version of %s/%s not read", self.id, name, exc_info=True)
            if isinstance(exc, TableUnreadableError):
                self._outgrown = True
            return reason_for(exc)
        if not self._folded(name, ds):
            self._outgrown = True
        return TableAt.of(ds)

    def as_it_stands(self) -> DatasetHandle:
        """The caller's handle to read the dataset on as its tables are now, for a read that asks for that (a Refresh) and
        for what is judged by them (a person's description of it): every table is asked for its latest version
        (:meth:`latest_versions`; a check answered within :data:`VERSIONS_FRESH_S` for this caller is not asked again), and
        where one is of another shape (:meth:`_TableRead.shaped_as`) the dataset is opened again whole, so what describes it
        is judged against its tables as they stand. A table whose version could not be read keeps the facts it had, and a
        check another read of this caller is waiting on that does not end leaves them all as they were: neither fails the
        read.

        Raises:
            NotFoundError: The dataset is there no more.
            UnauthorizedError: The catalog did not accept the caller's credential.
        """
        try:
            self.latest_versions(fresh_within=VERSIONS_FRESH_S)
        except ServiceUnavailableError:
            logger.warning("%s is read at the versions last read: a check of its latest versions did not end", self.id)
        return self._opened_again() if self._outgrown else self

    def _opened_again(self) -> DatasetHandle:
        try:
            return self._renew(self)
        except UnknownDatasetError as exc:
            raise NotFoundError(str(exc)) from exc

    def _start_over(self) -> NoReturn:
        """Have the dataset opened again whole, for the read under way on this handle to be made once more on what opens. It
        goes on by neither: it may have begun by the roles and the columns this handle holds, so what they named would be
        looked for in tables that do not have it, or its answer kept as the new ones'
        (`workbench.lancekit.answers.AnswerKey`).

        Raises:
            DescribedAnewError: The dataset is opened again.
            NotFoundError: The dataset is there no more.
        """
        self._opened_again()
        raise DescribedAnewError(self.id)

    def open_table(self, table: str) -> lancedb.table.Table:
        """One table as a lancedb table (:meth:`pinned`)."""
        return self.pinned(table)[0]

    def pinned(self, table: str) -> tuple[lancedb.table.Table, lance.LanceDataset]:
        """One table as a lancedb table, and as the Lance dataset at the same version on the caller's lance session,
        through the same namespace client and on the same vended storage options, reused as :meth:`dataset`'s open is,
        and pinned at the version its storage bases were held to the source (`workbench.sources.require_bases_declared`):
        every read of what is handed out reads that version, so a writer committing a base after the check is not read
        behind it.

        The cache keeps, beside the pinned table, the dataset the check ran on. A reuse asks that dataset for the latest
        version (a manifest listing on its vended credential, no DescribeTable) and hands both out when it is unchanged.
        When it is newer, that version is checked on the same dataset (a checkout, no DescribeTable), and only then is a
        table opened pinned at it (one DescribeTable), so a later request reads new rows, checked. A first open costs
        two DescribeTables: lancedb's open of the table, and the Lance dataset the check runs on. A table opened on a
        lancedb session since retired is never reused nor kept.

        Raises:
            ForbiddenError: The latest version registers a storage base outside the source.
            TableUnreadableError: Lance cannot read its newest version.
            DescribedAnewError: As :meth:`dataset` raises it.
        """
        with read_summary.opening(self.qualified_table(table)) as got, self._as_it_is_held(table):
            opened, checked = self._pinned(table)
            got(checked)
        read_summary.called(opened, self.qualified_table(table))
        self.sync_table_info(table, checked)
        read_summary.opened(self.qualified_table(table), int(checked.version))
        return opened, checked

    def _open_in_lancedb(self, connection: lancedb.DBConnection, table: str, version: int | None = None) -> lancedb.table.Table:
        """``table`` opened on ``connection``, at ``version`` or the newest, every catalog call it makes in the caller's
        trace."""
        with opening_through(self.client, self.table_id(table)):
            return bounded(lambda: connection.open_table(table, namespace_path=self.namespace, version=version))

    def _pinned(self, table: str) -> tuple[lancedb.table.Table, lance.LanceDataset]:
        connection, generation = self.connection()
        key = ("lancedb", table)
        entry = self._still_the_table(("lancedb", table), table)
        with translate_catalog_errors(), naming_unreadable(table):
            if entry is not None and isinstance(entry.table, lancedb.table.Table) and entry.checked is not None and entry.generation == generation:
                held, pinned = entry.checked, entry.table
                checked = self._latest_or_none(key, held)
                if checked is not None and _same_version(checked, held):
                    return pinned, held
                if checked is not None:
                    require_bases_declared(checked, self.source, table)
                    version = int(checked.version)
                    opened = self._open_in_lancedb(connection, table, version)
                    # The credential the reuse reads on is the first open's, so its vend still bounds the entry's life.
                    self._keep(key, _Opened(table=opened, until=entry.until, checked=checked, identity=entry.identity, generation=generation))
                    return opened, checked
            identity = self.table_identity(table)
            opened = self._open_in_lancedb(connection, table)
            # On the caller's lance session: lancedb's `to_lance` names none of its own, and a dataset opened on no
            # session gets one of Lance's default ceilings, outside the pod's budget.
            checked = bounded(lambda: opened.to_lance(session=self.sessions.lance))
            # Pinned at the version checked, so the version checked is the version read.
            bounded(lambda: opened.checkout(checked.version))
            require_bases_declared(checked, self.source, table)
        until = reusable_until(checked.initial_storage_options, clock=self.clock)
        self._keep(key, _Opened(table=opened, until=until, checked=checked, identity=identity, generation=generation))
        return opened, checked

    def at(self, read_at: ReadAt) -> PinnedHandle:
        """This dataset as one read sees it at the versions ``read_at`` names (:class:`PinnedHandle`), described as those
        versions are (:func:`_described_at`). One that names a table made since this handle was opened is made on the
        dataset opened again whole.

        Raises:
            VersionGoneError: ``read_at`` names a table the dataset no longer holds, or a version of one that is gone.
        """
        if (unknown := self._unknown_of(read_at)) and self._lists_now(unknown):
            return self._opened_again()._pinned_at(read_at)
        return self._pinned_at(read_at)

    def _unknown_of(self, read_at: ReadAt) -> AbstractSet[str]:
        """The tables ``read_at`` names that this handle holds neither the facts of nor why they cannot be read."""
        return read_at.versions.keys() - self.descriptor.tables.keys() - self.descriptor.unreadable.keys()

    def _lists_now(self, tables: AbstractSet[str]) -> bool:
        """Whether the dataset's namespace lists every one of ``tables`` now: one ListTables, whose answer every read of
        this caller that asks within :data:`VERSIONS_FRESH_S` of it is given, and whose failure every read that waited on
        it is, so that none asks a catalog that does not answer after another did.

        Raises:
            ServiceUnavailableError: The catalog did not answer.
        """
        with self._opened_lock:
            if self._listed is not None and self.clock() - self._listed[0] <= VERSIONS_FRESH_S:
                return tables <= self._listed[1]
            running, owner = self._listing, self._listing is None
            if running is None:
                running = self._listing = Future()
        if owner:
            try:
                running.set_result(self._list_now())
            except BaseException as exc:
                running.set_exception(exc)
            finally:
                with self._opened_lock:
                    self._listing = None
        try:
            return tables <= running.result(timeout=VERSIONS_WAIT_S)
        except FutureTimeoutError as exc:
            raise ServiceUnavailableError(
                f"the tables of {self.id!r} are being listed and the catalog has not answered", headers={"Retry-After": str(OUTAGE_RETRY_AFTER_S)}
            ) from exc

    def _list_now(self) -> frozenset[str]:
        """The tables the dataset's namespace lists, asked of the catalog and kept."""
        try:
            with translate_catalog_errors():
                names = frozenset(_tables_of(self.source, _list_tables(self.client, self.namespace).names))
        except NotFoundError:  # The namespace is there no more, and no table of it.
            names = frozenset()
        self._listed = (self.clock(), names)
        return names

    def _pinned_at(self, read_at: ReadAt) -> PinnedHandle:
        if unknown := sorted(self._unknown_of(read_at)):
            # A well-formed name the dataset no longer lists: a table dropped while a page read it at a version, which
            # the page answers with Refresh.
            raise VersionGoneError(unknown[0], read_at.versions[unknown[0]].version, "the dataset holds the table no more")
        # As it is held at one moment: another read of this caller may fold a newer version in meanwhile (:meth:`_folded`).
        held = self.descriptor.model_copy()
        pinned = PinnedHandle(
            base=self,
            id=self.id,
            source=self.source,
            namespace=self.namespace,
            descriptor=held,
            client=self.client,
            sessions=self.sessions,
            clock=self.clock,
            read_at=read_at,
        )
        others: dict[str, _TableRead] = {}
        for name, at in read_at.versions.items():
            if name in held.tables:
                if held.tables[name].at != at:
                    others[name] = self._read_at(pinned, name, at)
            elif name in self._descriptions.lasting:
                # What keeps it from being read is of its newest version, and the one named may be older. Where that one
                # cannot be read either, this read is without the table, as the dataset is held.
                with suppress(TableUnreadableError, ForbiddenError):
                    others[name] = self._read_at(pinned, name, at)
        pinned.descriptor = _described_at(held, self._descriptions, others)
        return pinned

    def _read_at(self, pinned: PinnedHandle, table: str, at: TableAt) -> _TableRead:
        """``table``'s facts and stamp at ``at``: those kept, asking nothing (a version never changes), else read from the
        version checked out (:func:`read_of`) and kept."""
        with self._opened_lock:
            if (kept := self._reads_at.get((table, at))) is not None:
                self._reads_at.move_to_end((table, at))
                return kept
        read = read_of(pinned.at_its_version(table), table)
        with self._opened_lock:
            _keep_bounded(self._reads_at, (table, at), read)
        return read

    def _checked_out(self, table: str, at: TableAt, held: lance.LanceDataset) -> lance.LanceDataset | None:
        """``table`` at ``at`` as checked out before of an open of the same commit as ``held``, if it was."""
        with self._opened_lock:
            kept = self._checkouts.get((table, at))
            if kept is None:
                return None
            if not _same_version(kept[0], held):
                del self._checkouts[(table, at)]
                return None
            self._checkouts.move_to_end((table, at))
            return kept[1]

    def _keep_checkout(self, table: str, at: TableAt, held: lance.LanceDataset, ds: lance.LanceDataset) -> None:
        with self._opened_lock:
            _keep_bounded(self._checkouts, (table, at), (held, ds))

    def _held(self, table: str, at: TableAt) -> lance.LanceDataset:
        """An open of ``table`` known to be of the table as it is now, which a read at ``at`` checks out from:
        where the source gives the table an identity, this caller's open as it holds it, whatever its version, proved by
        that identity with no listing of the table's versions; else that open moved to the table's latest, since an open held of a
        table made again in its place goes on answering the old one's manifest and pages from its caches (measured on
        pylance 15.0.0). Where the table's newest version is one Lance cannot read, an open of it at ``at`` itself. The
        version read is the caller's to hold to the source's bases, not this one."""
        key = ("lance", table)
        with translate_catalog_errors():
            try:
                entry = self._still_the_table(key, table)
                if entry is not None and isinstance(entry.table, lance.LanceDataset):
                    held = entry.table if entry.identity is not None else self._latest_or_none(key, entry.table)
                    if held is not None:
                        return held
                return self._latest(table)
            except TableUnreadableError:
                identity = self.table_identity(table)
                opened = _open_version(self.client, self.table_id(table), at, self.sessions.lance)
        self._keep(key, _Opened(table=opened, until=reusable_until(opened.initial_storage_options, clock=self.clock), identity=identity))
        return opened

    def _kept_lancedb(self, table: str, generation: int) -> _Opened | None:
        """The lancedb table this caller holds of ``table`` on the lancedb session of ``generation``, if any."""
        entry = self._still_the_table(("lancedb", table), table)
        if entry is not None and isinstance(entry.table, lancedb.table.Table) and entry.checked is not None and entry.generation == generation:
            return entry
        return None

    def _keep_lancedb(self, table: str, opened: lancedb.table.Table, checked: lance.LanceDataset, generation: int) -> None:
        """Keep ``opened``, a lancedb table pinned at ``checked``'s version, for reuse as long as the lance open of the
        same table it was checked on (its vend and the identity it was opened with)."""
        with self._opened_lock:
            held = self._opened.get(("lance", table))
        if held is not None:
            self._keep(("lancedb", table), _Opened(table=opened, until=held.until, checked=checked, identity=held.identity, generation=generation))

    def table_identity(self, table: str, *, readable: bool = False) -> str | None:
        """The identity the source gives ``table`` (:func:`table_identity`)."""
        return table_identity(self.client, self.source, self.table_id(table), readable=readable)

    def has_table(self, table: str) -> bool:
        """Whether the catalog holds ``table`` in this dataset, asked without vending a credential for it."""
        try:
            with translate_catalog_errors():
                bounded(lambda: self.client.describe_table(DescribeTableRequest(id=self.table_id(table), vend_credentials=False)))
        except NotFoundError:
            return False
        return True

    @contextmanager
    def _as_it_is_held(self, table: str) -> Generator[None]:
        """Open ``table`` at its newest version in the block. Where Lance cannot read that version of a table the dataset is
        held with, the dataset is opened again whole, held without it, for the read made once more to go by.

        Raises:
            DescribedAnewError: The dataset was held with the table, and is not any more.
            TableUnreadableError: It is held without the table already, or, opened again, still with it: pylance reads the
                table and lancedb, which carries a Lance of its own, does not.
        """
        try:
            yield
        except TableUnreadableError as exc:
            if table not in self.descriptor.tables or table in self._opened_again().descriptor.tables:
                raise
            raise DescribedAnewError(self.id) from exc

    def sync_table_info(self, table: str, ds: lance.LanceDataset) -> None:
        """Fold the facts of ``ds``, an open of ``table`` the caller already holds, into what the handle holds of it
        (:meth:`_folded`). A version of another shape than the description was judged on (:meth:`_TableRead.shaped_as`) opens
        the dataset again whole, once however many reads find it (:meth:`DatasetRegistry._renewed`), and the read starts
        over (:meth:`_start_over`).

        Raises:
            DescribedAnewError: The version is of another shape.
            NotFoundError: The dataset is there no more.
        """
        if not self._folded(table, ds):
            self._start_over()

    def _folded(self, table: str, ds: lance.LanceDataset) -> bool:
        """Fold the facts of ``ds``, an open of ``table`` the caller already holds, into the cached descriptor where it
        knows another version (a write bumped it, or the table is new or made again), and answer True; False, folding
        nothing, where that version is of another shape than the one the description was judged on
        (:meth:`_TableRead.shaped_as`), or is of a table the dataset is held without, so what is held stays what was
        judged together.

        The facts are read from ``ds`` itself, with no second open and outside any lock, so the tables a check finds
        changed are read together; only the rebind is locked, and it is skipped where another sync of the table landed
        meanwhile. The tables dict is rebound rather than mutated, so a reader iterating it never sees it change
        underneath. A failed read is logged and the cached descriptor kept: the caller already holds a good open, and a
        stale fact must not fail its request.
        """
        if table in self.descriptor.unreadable:
            return False
        info = self.descriptor.tables.get(table)
        if info is not None and info.at == TableAt.of(ds):
            return True
        try:
            fresh = _table_read(ds, table)
        except Exception:
            logger.warning("table info sync failed for %s/%s", self.id, table, exc_info=True)
            return True
        if info is not None and not fresh.shaped_as(info, self._descriptions.stamps.get(table)):
            return False
        with self._sync_lock:
            if self.descriptor.tables.get(table) is info:
                self.descriptor.tables = {**self.descriptor.tables, table: fresh.info}
        return True

    def _latest(self, table: str) -> lance.LanceDataset:
        """``table`` at its latest version, on this caller's reusable open or a new one."""
        key = ("lance", table)
        with translate_catalog_errors():
            try:
                entry = self._still_the_table(key, table)
                if entry is not None and isinstance(entry.table, lance.LanceDataset):
                    latest = self._latest_or_none(key, entry.table)
                    if latest is not None:
                        require_bases_declared(latest, self.source, table)
                        return latest
                identity = self.table_identity(table)
                opened = _open(self.source, self.client, self.table_id(table), self.sessions.lance)
            except (ValueError, OSError) as exc:
                if reads_as_absent(exc):
                    raise NotFoundError(f"table {table!r} missing from dataset {self.id!r}") from exc
                if reads_as_store_outage(exc):
                    raise ServiceUnavailableError(f"the store behind {table!r} is not answering") from exc
                raise
        self._keep(key, _Opened(table=opened, until=reusable_until(opened.initial_storage_options, clock=self.clock), identity=identity))
        return opened

    def _still_the_table(self, key: tuple[str, str], table: str) -> _Opened | None:
        """The caller's reusable open of ``table``, while the source still gives the table the identity it was opened
        with: a lakehouse's uuid, asked of its DescribeTable without a vend (no store credential is minted;
        `lance_docs/ns_catalog/spec.yaml:2883-2892`, `:2908-2918`), so an open of a table since dropped or made again
        under its name is never served and a dropped one answers 404. Any other source gives no identity
        (`table_identity`), and its table made again in place is told by its version's commit time (:func:`latest_of`).

        Raises:
            NotFoundError: The catalog holds no such table now.
        """
        entry = self._reusable_entry(key)
        if entry is None or not isinstance(self.source, RaskSource):
            return entry
        if self.table_identity(table) != entry.identity:
            self._forget_open(key)
            return None
        return entry

    def _latest_or_none(self, key: tuple[str, str], held: lance.LanceDataset) -> lance.LanceDataset | None:
        """``held``'s table at its latest version (:func:`latest_of`), or ``None`` (the open forgotten) where the open
        cannot say: nothing is at its location any more, a table dropped there or made again at another one, which the
        next open asks the catalog about again and answers for itself. A store that is not answering is raised, as is a
        newest version Lance cannot read, which an open would only be told again."""
        try:
            with naming_unreadable(key[1]):
                return bounded(lambda: latest_of(held))
        except (ValueError, OSError) as exc:
            if reads_as_store_outage(exc):
                raise ServiceUnavailableError(f"the store behind {key[1]!r} is not answering") from exc
        self._forget_open(key)
        return None

    def _forget_open(self, key: tuple[str, str]) -> None:
        with self._opened_lock:
            self._opened.pop(key, None)

    def _reusable_entry(self, key: tuple[str, str]) -> _Opened | None:
        with self._opened_lock:
            entry = self._opened.get(key)
            if entry is None or entry.until <= self.clock():
                self._opened.pop(key, None)
                return None
            return entry

    def _keep(self, key: tuple[str, str], opened: _Opened) -> None:
        """Keep ``opened`` for reuse; a lancedb table of a generation the handle's connection is no longer on is not kept."""
        with self._opened_lock:
            if key[0] == "lancedb" and (self._connection is None or opened.generation != self._connection_generation):
                return
            self._opened[key] = opened


def _same_version(a: lance.LanceDataset, b: lance.LanceDataset) -> bool:
    """Whether two reads of one location are of the same commit: the version and its commit time."""
    return TableAt.of(a) == TableAt.of(b)


class PinnedHandle(DatasetHandle):
    """A dataset as one read sees it at the versions the read names (`workbench.lancekit.read_at`): each table it opens is
    the caller's held open checked out at the named version (`lance.LanceDataset.checkout_version`, which a catalog that
    manages the table's versions answers through its DescribeTableVersion door, `docs/rask/used-doors.json`), its storage
    bases held to the source at THAT version, and its facts (:attr:`descriptor`'s tables) those of that version, its own
    indices among them: an index is part of the manifest of each version that has it
    (`lance_docs/lance/format/index/index.md` § Loading an index: the index section is read from the manifest), so a
    version before an index has none. Made per request (:meth:`DatasetHandle.at`), on the caller's handle, whose opens,
    lancedb connection and sessions it reads through: it holds no session of its own, so a read at older versions is
    charged to the same ceilings (`workbench.lancekit.sessions`), and it folds nothing into the handle's facts.

    What is kept of an answer is keyed by the versions its tables were opened at (`workbench.lancekit.answers.TableRead`),
    so a read at older versions and one at the latest share a kept answer only where the versions are the same.
    """

    #: The caller's handle this read is made on.
    base: DatasetHandle
    read_at: ReadAt
    #: The tables this read opened, so a door asking twice opens once.
    _mine: dict[str, lance.LanceDataset] = PrivateAttr(default_factory=dict)

    def version_of(self, table: str) -> TableAt:
        """The version this read opens ``table`` at.

        Raises:
            VersionGoneError: The read names no version of it: the versions it names were read before the dataset's
                description named the table (described again since), so the page reads it again at the latest.
        """
        at = self.read_at.versions.get(table)
        if at is None:
            raise VersionGoneError(table, None)
        return at

    def dataset(self, table: str) -> lance.LanceDataset:
        """``table`` at the version the read names (:class:`PinnedHandle`).

        Raises:
            VersionGoneError: The read names no version of it, or that version is gone.
            ForbiddenError: That version registers a storage base outside the source.
            TableUnreadableError: Lance cannot read that version.
        """
        ds = self.at_its_version(table)
        read_summary.opened(self.qualified_table(table), int(ds.version))
        return ds

    def at_its_version(self, table: str) -> lance.LanceDataset:
        """:meth:`dataset` for the read's own facts, which are no answer's: no summary names it."""
        if (mine := self._mine.get(table)) is not None:
            return mine
        with read_summary.opening(self.qualified_table(table)) as got:
            ds = got(self._opened_at(table, self.version_of(table)))
        self._mine[table] = ds
        return ds

    def _opened_at(self, table: str, at: TableAt) -> lance.LanceDataset:
        base = self.base
        try:
            with translate_catalog_errors():
                # Asked for as a latest read asks it at most (on a lakehouse, only the DescribeTable that proves the table
                # is the one opened); a version checked out of it before is reused, so a steady read at a version asks
                # the source no more than a read at the latest.
                held = base._held(table, at)
        except NotFoundError as exc:  # The table as a whole: dropped while the page read it at a version.
            raise VersionGoneError(table, at.version, "the table was dropped") from exc
        with translate_catalog_errors():
            ds = base._checked_out(table, at, held)
            if ds is None:
                ds = checkout(held, table, at)
                require_bases_declared(ds, self.source, table)
                base._keep_checkout(table, at, held, ds)
        return ds

    def pinned(self, table: str) -> tuple[lancedb.table.Table, lance.LanceDataset]:
        """``table`` as a lancedb table and as a Lance dataset, both at the version the read names: the lancedb table the
        caller holds where it is at that version, else one opened at it (one DescribeTable) and held in its place."""
        ds = self.dataset(table)
        base = self.base
        connection, generation = base.connection()
        entry = base._kept_lancedb(table, generation)
        if entry is not None and entry.checked is not None and _same_version(entry.checked, ds) and isinstance(entry.table, lancedb.table.Table):
            return entry.table, entry.checked
        version = int(ds.version)
        # lancedb opens a table's newest version first and moves to the one named (measured on lancedb 0.42.1), so it opens
        # none of a table whose newest version Lance cannot read.
        with translate_catalog_errors(), naming_unreadable(table):
            opened = base._open_in_lancedb(connection, table, version)
        read_summary.called(opened, self.qualified_table(table))
        base._keep_lancedb(table, opened, ds, generation)
        return opened, ds

    def described(self) -> DatasetDescriptor:
        """What the dataset says of itself at the versions this read names."""
        return self.descriptor

    def sync_table_info(self, table: str, ds: lance.LanceDataset) -> None:
        """Nothing: this read's facts are those of the versions it names, and the handle's are the latest it read."""

    def latest_versions(self, *, fresh_within: float = 0.0) -> LatestVersions:
        """The latest versions are the caller's handle's to check (:meth:`DatasetHandle.latest_versions`)."""
        return self.base.latest_versions(fresh_within=fresh_within)


#: Each table version's facts and stamp as :func:`read_of` read them, by its location, version and commit time: a
#: version's manifest never changes, so neither do they. Bounded, the least recently read dropped first.
_READ_OF: OrderedDict[tuple[str, TableAt], _TableRead] = OrderedDict()
_READ_OF_LOCK = threading.Lock()
READ_OF_ENTRIES: Final = 512


def _keep_bounded[K, V](kept: OrderedDict[K, V], key: K, value: V) -> None:
    """Keep ``value`` at ``key`` in ``kept``, at most :data:`MOST_TABLES` entries, the least recently used dropped."""
    kept[key] = value
    kept.move_to_end(key)
    while len(kept) > MOST_TABLES:
        kept.popitem(last=False)


def read_of(ds: lance.LanceDataset, name: str) -> _TableRead:
    """``ds``'s facts and stamp (:func:`_table_read`), read from its manifest once per version and kept (:data:`_READ_OF`)."""
    key = (ds.uri, TableAt.of(ds))
    with _READ_OF_LOCK:
        if (kept := _READ_OF.get(key)) is not None:
            _READ_OF.move_to_end(key)
            return kept.model_copy(update={"info": kept.info.model_copy(update={"name": name})})
    read = _table_read(ds, name)
    with _READ_OF_LOCK:
        _READ_OF[key] = read
        while len(_READ_OF) > READ_OF_ENTRIES:
            _READ_OF.popitem(last=False)
    return read


def table_dataset(handle: DatasetHandle, table: str) -> lance.LanceDataset:
    """One table of ``handle``'s dataset at its latest version; see :meth:`DatasetHandle.dataset`."""
    return handle.dataset(table)


class Listed(BaseModel):
    """What one listing answered, sorted, and whether it was cut at :data:`LISTING_NAMES` or :data:`LISTING_PAGES`."""

    names: list[str]
    truncated: bool = False


def _bounded_names(list_page: Callable[[str | None], tuple[list[str], str | None]]) -> Listed:
    """Every name a paginated listing answers, following ``page_token`` (`lance_docs/ns_catalog/spec.yaml` §
    PageToken) for at most :data:`LISTING_PAGES` pages and :data:`LISTING_NAMES` names: a catalog that answers pages
    without end, empty or not, is cut there."""
    names: list[str] = []
    token: str | None = None
    for _ in range(LISTING_PAGES):
        page, token = list_page(token)
        for name in page:
            if len(names) == LISTING_NAMES:
                return Listed(names=sorted(names), truncated=True)
            names.append(name)
        if not token:
            return Listed(names=sorted(names))
    return Listed(names=sorted(names), truncated=True)


class _Runs(Protocol):
    """How a catalog call is run: on the shared catalog-call threads (:func:`bounded`), or on the caller's own."""

    def __call__[T](self, call: Callable[[], T]) -> T: ...


def _on_this_thread[T](call: Callable[[], T]) -> T:
    return call()


def _list_namespaces(client: LanceNamespace, parent: list[str], *, run: _Runs = bounded) -> Listed:
    def page(token: str | None) -> tuple[list[str], str | None]:
        answer = run(lambda: client.list_namespaces(ListNamespacesRequest(id=parent, page_token=token)))
        return list(answer.namespaces or []), answer.page_token

    return _bounded_names(page)


def _list_tables(client: LanceNamespace, namespace: list[str], *, run: _Runs = bounded) -> Listed:
    def page(token: str | None) -> tuple[list[str], str | None]:
        answer = run(lambda: client.list_tables(ListTablesRequest(id=namespace, page_token=token)))
        return list(answer.tables or []), answer.page_token

    return _bounded_names(page)


class Unlisted(BaseModel):
    """A namespace, or a whole source, whose listing could not be read, and why."""

    id: str
    reason: str


class FoundDataset(BaseModel):
    """A namespace discovery found holding tables, and the tables its ListTables named: what listing it costs, with no
    table opened."""

    id: str
    tables: list[str]


class SourceDiscovery(BaseModel):
    """One source as the caller sees it: the datasets (namespaces holding tables) found, what could not be listed, and
    whether the walk stopped at its bounds before seeing everything."""

    source: str
    kind: str
    title: str
    datasets: list[FoundDataset] = Field(default_factory=list)
    unlisted: list[Unlisted] = Field(default_factory=list)
    truncated: bool = False
    #: Why the source is listed only as far as it answered, when it is: it did not answer within the deadline
    #: (:func:`did_not_answer`), or was not asked for want of a slot (:data:`STILL_WAITING`, :data:`NOT_ANSWERING`). The
    #: datasets it named by then are listed.
    unanswered: str | None = None


def did_not_answer(seconds: float | None = None) -> str:
    """Why a source whose walk its deadline, ``seconds`` (:data:`DISCOVERY_DEADLINE_S`) after it started, ended is
    listed only as far as it answered."""
    return f"it did not answer within {DISCOVERY_DEADLINE_S if seconds is None else seconds:g} s"


#: Why a source is not walked for a list: as many people's walks of it as it may have hold their slots until the deadline.
STILL_WAITING: Final = "it has not yet answered earlier requests for this list; try again in a moment"
#: Why a source is not walked for a list: as many abandoned walks of it as it may have still wait on it.
NOT_ANSWERING: Final = "it has stopped answering requests for this list, and is asked again once it answers one of them"


class _Running:
    """One person's walk of one source: its deadline (``seconds`` after it started, on the registry's clock), until when
    it holds its slot, and whether it was abandoned still waiting."""

    def __init__(self, walk: Walk, deadline: float, seconds: float) -> None:
        self.walk = walk
        self.deadline = deadline
        self.seconds = seconds
        self.slot_until = deadline + SLOT_GRACE_S
        self.future: Future[None] | None = None
        self.abandoned = False


class Walk:
    """One source's walk as it goes: what it found so far, read by the list it is for when the deadline comes first."""

    def __init__(self, found: SourceDiscovery) -> None:
        self._found = found
        self._lock = threading.Lock()

    @contextmanager
    def found(self) -> Generator[SourceDiscovery]:
        """What the walk found, held while the block changes it."""
        with self._lock:
            yield self._found

    def so_far(self) -> SourceDiscovery:
        """A copy of what the walk has found by now."""
        with self._lock:
            return self._found.model_copy(deep=True)


#: A failure as a person reading the dataset list is told it: a short stable reason, with no location, path or exception
#: text, which go to the log beside the request's trace.
_REASONS: Final = (
    (DatasetRefusedError, LISTED_NONE_YOURS),
    (ForbiddenError, "the catalog does not let you read it"),
    (lance_namespace.PermissionDeniedError, "the catalog does not let you read it"),
    (UnauthorizedError, "the catalog did not accept the credential"),
    (lance_namespace.UnauthenticatedError, "the catalog did not accept the credential"),
    (NotFoundError, "it is not there any more"),
    (lance_namespace.TableNotFoundError, "it is not there any more"),
    (lance_namespace.NamespaceNotFoundError, "it is not there any more"),
    (ServiceUnavailableError, "the catalog or its store did not answer"),
    (DatasetAbsentError, LISTED_NOT_WRITTEN),
    (TableTooNewError, TableTooNewError.reason),
    (TableDamagedError, TableDamagedError.reason),
)
COULD_NOT_READ: Final = "it could not be read right now"
#: What a table's own state answers whoever asks, and however often, until somebody changes it: a storage base outside its
#: source, or a newest version Lance cannot read.
_LASTING: Final = (OutsideDeclaredBase, TableUnreadableError)
#: A refusal of the caller's credential, or of the source itself, which answers for every table of the dataset alike.
_REFUSALS: Final = (UnauthorizedError, lance_namespace.UnauthenticatedError, OutsideDeclaredLocations)
#: A refusal of one table to an accepted caller: that table's answer, not the dataset's.
_TABLE_REFUSALS: Final = (ForbiddenError, lance_namespace.PermissionDeniedError)


def reason_for(exc: BaseException) -> str:
    """The reason a person reads for ``exc``."""
    return next((reason for kind, reason in _REASONS if isinstance(exc, kind)), COULD_NOT_READ)


def _left_out(exc: Exception) -> str:
    """Why a dataset is held without the table whose open failed with ``exc``, as a person reads it: its own state keeps
    it from being read (:data:`_LASTING`), the caller is refused its rows, it holds no version to read, or it could not be
    read right now.

    Raises:
        Exception: ``exc``, where it answers for the whole dataset (:data:`_REFUSALS`).
    """
    if isinstance(exc, OutsideDeclaredBase):
        return str(exc)
    if isinstance(exc, _REFUSALS):
        raise exc
    if isinstance(exc, _TABLE_REFUSALS):
        return LISTED_NOT_YOURS
    if isinstance(exc, ValueError | OSError) and reads_as_absent(exc):
        return LISTED_NOT_WRITTEN
    return reason_for(exc)


def _tables_of(source: RaskSource | NamespaceSource | TablesSource, listed: list[str]) -> list[str]:
    if isinstance(source, TablesSource) and source.single is not None:
        return [name for name in listed if name == source.single]
    return listed


def discover(
    source: RaskSource | NamespaceSource | TablesSource,
    client: LanceNamespace,
    deadline: float,
    *,
    clock: Callable[[], float] = time.monotonic,
    walk: Walk | None = None,
) -> SourceDiscovery:
    """Every namespace of ``source`` that holds tables, found by walking ListNamespaces from the root and asking each
    namespace's ListTables: tables may sit at the root, one level down, or at any depth
    (`lance_docs/ns_catalog/namespace/index.md` § Namespace Hierarchy; a V1 directory catalog lists no child namespace
    and every table at the root, `lance_docs/ns_catalog/namespace/supported-catalogs/lance-dir.md` § ListNamespaces).

    Bounded by :data:`DISCOVERY_NAMESPACES`, :data:`DISCOVERY_DEPTH`, :data:`LISTING_NAMES`, :data:`LISTING_PAGES` and
    ``deadline`` (a time on ``clock``), and honest: a namespace whose listing fails, and a child whose name could not be one
    (it holds a delimiter or a path character), is reported with its reason, and a walk cut at a bound says so. A
    lakehouse's warehouses (the first level) serve no tables, so only deeper namespaces are asked for theirs.

    Each listing runs on the calling thread, which waits on it as long as the catalog takes: the list the walk is for
    waits only until its deadline and reads what ``walk`` holds by then (:meth:`DatasetRegistry.survey`), so a listing
    the catalog holds costs that source's own survey thread, and none of the catalog-call threads every other read
    shares (:func:`bounded`).
    """
    walk = walk or Walk(SourceDiscovery(source=source.name, kind=source.kind, title=source.title))
    queue: list[list[str]] = [[]]
    visited = 0
    while queue:
        namespace = queue.pop(0)
        visited += 1
        if visited > DISCOVERY_NAMESPACES:
            with walk.found() as found:
                found.truncated = True
            break
        if clock() > deadline:
            with walk.found() as found:
                found.unanswered = did_not_answer()
            break
        label = qualify(source, namespace)
        lakehouse_container = isinstance(source, RaskSource) and len(namespace) < 2
        try:
            with translate_catalog_errors():
                if not lakehouse_container:
                    tables = _list_tables(client, namespace, run=_on_this_thread)
                    with walk.found() as found:
                        found.truncated |= tables.truncated
                        if names := _tables_of(source, tables.names):
                            found.datasets.append(FoundDataset(id=label, tables=names))
                children = _list_namespaces(client, namespace, run=_on_this_thread) if len(namespace) < DISCOVERY_DEPTH else Listed(names=[], truncated=True)
        except Exception as exc:
            logger.warning("namespace %s could not be listed", label, exc_info=True)
            with walk.found() as found:
                found.unlisted.append(Unlisted(id=label, reason=reason_for(exc)))
            if not namespace:
                # The root itself: the whole source could not be read, which the caller is told as such.
                break
            continue
        with walk.found() as found:
            found.truncated |= children.truncated
            for child in children.names:
                try:
                    queue.append(check_segments([*namespace, child], source.delimiter))
                except ValueError:
                    found.unlisted.append(
                        Unlisted(id=f"{label}{source.delimiter if namespace else ''}{child}", reason="its name holds a delimiter or a path character")
                    )
    return walk.so_far()


def table_identity(client: LanceNamespace, source: RaskSource | NamespaceSource | TablesSource, table_id: list[str], *, readable: bool = False) -> str | None:
    """The identity a source gives a table, which a table made again under the same name does not share: a lakehouse's
    uuid (DescribeTable's :data:`TABLE_UUID_PROPERTY`). Any other source gives none: Lance itself keeps no identity of a
    table beyond its location (`lance_docs/lance/format/table/layout.md`). ``readable`` asks for the vend too, which a
    lakehouse refuses a caller who may describe the table and not read its rows (403): so the question is also whether
    the caller may still read it."""
    if not isinstance(source, RaskSource):
        return None
    with translate_catalog_errors():
        described = bounded(lambda: client.describe_table(DescribeTableRequest(id=table_id, vend_credentials=readable)))
    return (described.properties or {}).get(TABLE_UUID_PROPERTY)


class TablesCheck(StrEnum):
    """What the catalog says of the tables a person's applied record names, for one caller now."""

    #: Each still has its identity, and the caller may still read it.
    SAME = "same"
    #: One was made again, dropped, or refused to this caller: the record does not apply to them now.
    GONE = "gone"
    #: The catalog did not answer: nothing is known.
    UNKNOWN = "unknown"


def check_tables(
    client: LanceNamespace, source: RaskSource | NamespaceSource | TablesSource, namespace: list[str], tables: Mapping[str, str | None]
) -> TablesCheck:
    """Whether every table of ``tables`` (each with the identity recorded for it) is as it was, asked as the caller: any
    answer of the catalog's that refuses or does not find one means the record no longer applies to them, and only one
    that did not come (a timeout, an outage) leaves it unknown."""
    for table, recorded in sorted(tables.items()):
        try:
            if not isinstance(source, RaskSource):
                # No identity to compare: whether each still exists is what such a source can say.
                with translate_catalog_errors():
                    bounded(lambda t=table: client.describe_table(DescribeTableRequest(id=[*namespace, t], vend_credentials=False)))
                continue
            identity = table_identity(client, source, [*namespace, table], readable=True)
        except ServiceUnavailableError:
            return TablesCheck.UNKNOWN
        except DomainError:
            return TablesCheck.GONE
        except Exception:
            logger.warning("the identity of %s could not be read", table, exc_info=True)
            return TablesCheck.UNKNOWN
        if recorded is not None and identity != recorded:
            return TablesCheck.GONE
    return TablesCheck.SAME


def shown_to(
    declared: Declared,
    source: RaskSource | NamespaceSource | TablesSource,
    *,
    opened: Container[str],
    unreadable: Container[str],
    stamp: Declared | None,
) -> Declared:
    """What a person's record declares, as a caller whose read of the dataset opened ``opened`` may be shown it: without its
    graph where that is read from a table they did not open and may not know of. A table their own listing names
    (``unreadable``) or the pipeline's ``stamp`` does, which is on a table they read, they know of; so they do any where
    the source lists to every caller alike (:func:`workbench.sources.lists_alike`)."""
    if declared.graph is None or lists_alike(source):
        return declared
    stamped = stamp.tables_named() if stamp is not None else ()
    unknown = [name for name in declared.graph.absent(opened) if name not in unreadable and name not in stamped]
    return declared.model_copy(update={"graph": None}) if unknown else declared


def _made_again(
    record: PersonDescriptor,
    client: LanceNamespace,
    source: RaskSource | NamespaceSource | TablesSource,
    namespace: list[str],
    tables: dict[str, TableInfo],
    lasting: AbstractSet[str],
) -> frozenset[str] | None:
    """The tables a person's record names that were made again since it was set, of those this caller opened or that their
    own state (``lasting``) keeps from anyone; ``None`` where the record is not this caller's to be told of: a table it
    needs is another they did not open (refused them, hidden from their listing, or gone, which their own listing cannot
    tell apart), or one the catalog does not show them.

    Raises:
        ServiceUnavailableError: The catalog did not answer whether a table it names is still the one it was.
    """
    declared = read_in(record.declared, tables)
    required = declared.tables_required()
    theirs = tables.keys() | lasting
    if not required <= theirs:
        return None
    again: set[str] = set()
    for name in sorted(declared.tables_named() & theirs):
        recorded = record.tables.get(name)
        try:
            identity = table_identity(client, source, [*namespace, name])
        except ServiceUnavailableError:
            raise
        except DomainError:
            return None
        if recorded is not None and identity != recorded:
            again.add(name)
            if name in required:
                break
    return frozenset(again)


def _person_descriptor(
    record: PersonDescriptor,
    source: RaskSource | NamespaceSource | TablesSource,
    tables: dict[str, TableInfo],
    unreadable: Container[str],
    lasting: Mapping[str, str],
    *,
    made_again: AbstractSet[str],
    stamp: Declared | None,
) -> tuple[Declared | None, str | None]:
    """The roles a person's record declares, where it applies to ``tables``, with why it does not, or applies without its
    graph, where that says nothing its caller could not see. A table only its graph is read from costs the graph alone:
    one they did not open leaves it not built (:func:`shown_to`), one made again since leaves it out."""
    declared = read_in(record.declared, tables)
    required = declared.tables_required()
    if again := sorted(required & made_again):
        return None, f"the descriptor a person set names {again[0]!r}, which was made again since it was set, so it no longer applies"
    if why := _kept_from(required, lasting):
        return None, f"the descriptor a person set {why}"
    left_out: str | None = None
    if again := sorted(declared.tables_named() & made_again):
        left_out = f"its graph names {again[0]!r}, which was made again since it was set, so it is left out"
        declared = declared.model_copy(update={"graph": None})
    if problems := validate_descriptor(declared, tables):
        return None, "the descriptor a person set does not fit its tables: " + "; ".join(problems)
    return shown_to(declared, source, opened=tables, unreadable=unreadable, stamp=stamp), left_out


def _kept_from(required: AbstractSet[str], lasting: Mapping[str, str]) -> str | None:
    """What a description that needs the tables ``required`` says of those of them ``lasting`` says cannot be read, each
    with why; ``None`` where every one can."""
    return " and ".join(f"names {name!r}, which cannot be read: {lasting[name]}" for name in sorted(required & lasting.keys())) or None


def _records_unreachable(dataset_id: str, failure: BaseException | None = None) -> ServiceUnavailableError:
    return ServiceUnavailableError(
        f"the descriptor a person may have set on {dataset_id!r} cannot be checked right now: try again shortly",
        headers={"Retry-After": str(OUTAGE_RETRY_AFTER_S)},
        bound=pool_bound(failure),
    )


def applying(*, given: Declared | None, person: Declared | None, stamp: Declared | None) -> tuple[Declared | None, DeclaredBy | None]:
    """Which description of a dataset applies, and whose it is: the deployment's file, then a person's, then the
    pipeline's stamp (ADR 0048). The one place the order is decided; every service reads a dataset through it, each
    description judged first against the tables its caller opened."""
    for declared, by in ((given, DeclaredBy.FILE), (person, DeclaredBy.PERSON), (stamp, DeclaredBy.STAMP)):
        if declared is not None:
            return declared, by
    return None, None


def _judged(
    declared: Declared | None, tables: dict[str, TableInfo], refused: AbstractSet[str], lasting: Mapping[str, str], *, transient: bool
) -> tuple[Declared | None, str | None, bool]:
    """``declared`` (the file's or the stamp's) where the tables this caller opened hold what it names, else why it cannot
    be used, and whether that is the caller's own answer (a table they are refused) rather than a fault in the data."""
    if declared is None:
        return None, None, False
    if transient:
        return None, "a table could not be read right now, so its descriptor is not used until it can be", False
    # One only the graph is read from leaves the graph not built, as one the dataset does not hold does.
    required = declared.tables_required()
    if needed := sorted(required & refused):
        return None, f"its descriptor names {', '.join(needed)}, which {LISTED_NOT_YOURS}", True
    if why := _kept_from(required, lasting):
        return None, f"its descriptor {why}", False
    if problems := validate_descriptor(declared, tables):
        return None, "its descriptor does not fit its tables: " + "; ".join(problems), False
    return declared, None, False


def _opened_tables(
    source: RaskSource | NamespaceSource | TablesSource, client: LanceNamespace, namespace: list[str], names: Sequence[str], session: lance.Session
) -> dict[str, _TableRead | Exception]:
    """Each of ``names`` opened and read (:func:`_table_read`), or why it could not be, on :data:`_VERSION_ASKS`, at most
    :data:`VERSIONS_FAN_OUT` at once, in the caller's context (its trace and token): one after another, a lakehouse's
    seven tables are seven rounds of catalog calls and of a vend each. Every open is waited for (each bounded by its
    catalog calls' own), so nothing of it outlives the read."""
    slots = threading.Semaphore(VERSIONS_FAN_OUT)

    def opened(name: str) -> _TableRead | Exception:
        try:
            check_segments([name], source.delimiter)
            with read_summary.opening(qualify(source, [*namespace, name])) as got:
                return _table_read(got(_open(source, client, [*namespace, name], session)), name)
        except Exception as exc:
            return exc
        finally:
            slots.release()

    opens: dict[str, Future[_TableRead | Exception]] = {}
    for name in names:
        slots.acquire()
        context = contextvars.copy_context()
        opens[name] = _VERSION_ASKS.submit(lambda name=name, context=context: context.run(opened, name))
    return {name: future.result() for name, future in opens.items()}


class _Descriptions(BaseModel):
    """What may describe a dataset as one caller reads it, whichever applies: the deployment's file, the record a person
    set and the stamps its tables carry, with the tables the caller could not read. :meth:`judged` decides between them
    against tables at any versions, asking nothing of anyone: what a dataset says is always said of the tables a read
    of it opens."""

    model_config = ConfigDict(arbitrary_types_allowed=True)

    dataset_id: str
    source: RaskSource | NamespaceSource | TablesSource
    #: The deployment's file, the last word where there is one.
    given: Declared | None
    #: The record a person set, where it is this caller's to be told of, the tables of it made again since
    #: (:func:`_made_again`), and the revision the dataset is held at whether it is or not.
    record: PersonDescriptor | None
    made_again: frozenset[str]
    record_revision: int | None
    #: Each table that carries a stamp, at the version its facts are held at.
    stamps: dict[str, bytes]
    unreadable: dict[str, str]
    #: The tables of ``unreadable`` whose own state keeps them from being read, whoever asks and however often: a storage
    #: base outside the source, or a newest version Lance cannot read.
    lasting: frozenset[str]
    transient: bool
    listing_truncated: bool

    def judged(self, tables: dict[str, TableInfo], stamps: Mapping[str, bytes]) -> tuple[DatasetDescriptor, bool]:
        """The dataset as it is described at ``tables``, whose stamps are ``stamps``, and whether a description that
        cannot be used is so by the caller's own answer (a table they are refused) rather than a fault in the data."""
        stamped, digest, problem = _stamped(stamps)
        unreadable = {name: reason for name, reason in self.unreadable.items() if name not in tables}
        refused = {name for name, reason in unreadable.items() if reason == LISTED_NOT_YOURS}
        lasting = {name: reason for name, reason in unreadable.items() if name in self.lasting}
        # The deployment's file is the last word where there is one; else the stamp is judged here and a person's record next.
        written = self.given if self.given is not None else stamped
        if written is not None:
            written = read_in(written, tables)
        usable, why, callers_answer = _judged(written, tables, refused, lasting, transient=self.transient)
        problem = why if written is not None else problem
        if written is None and problem is None and lasting:
            # The descriptor may be stamped on a table that is not read: why it was not is the dataset's answer.
            problem = "; ".join(f"it may be stamped on {name!r}, which cannot be read: {reason}" for name, reason in lasting.items())
        stamp = usable if self.given is None else None
        person: Declared | None = None
        person_problem: str | None = None
        if self.record is not None:
            person, person_problem = _person_descriptor(self.record, self.source, tables, unreadable, lasting, made_again=self.made_again, stamp=stamp)
        declared, declared_by = applying(given=self.given and usable, person=person, stamp=stamp)
        if declared is not None or person_problem is not None:
            problem = None if declared is not None else person_problem
            callers_answer = False
        applied = self.record if person is not None and declared_by is DeclaredBy.PERSON else None
        named = declared.tables_named() & tables.keys() if applied and declared else set()
        described = DatasetDescriptor(
            id=self.dataset_id,
            source=self.source.name,
            kind=self.source.kind,
            tables=tables,
            declared=declared,
            declared_by=declared_by,
            problem=problem,
            unreadable=unreadable,
            read_only=annotatable(self.source),
            transient=self.transient,
            record_revision=self.record_revision,
            listing_truncated=self.listing_truncated,
            stamp=stamp,
            stamp_digest=digest if stamp is not None else None,
            person_answers=answers_in(applied.answers, declared) if applied and declared else None,
            # What is checked again while it is held: the tables this caller opened, of the roles they are shown.
            person_tables={name: held for name, held in applied.tables.items() if name in named} if applied else {},
            person_set_by=applied.set_by if applied else None,
            person_set_at=applied.set_at if applied else None,
            person_stamp=applied.stamp if applied else None,
            person_problem=person_problem,
            person_unchecked=self.record_revision == RECORD_UNREAD,
        )
        return described, callers_answer


def _described_at(held: DatasetDescriptor, descriptions: _Descriptions, others: Mapping[str, _TableRead]) -> DatasetDescriptor:
    """What ``held`` says of the dataset where ``others`` are its tables at other versions than it holds them at, or at one
    it can be read at where it is held without it.

    Where each is of the columns and stamp ``held`` was judged on, what ``held`` says stands, with their facts. Else it is
    judged at them: the file's or the person's description where it fits them, else the one stamped on them, so a page
    goes on reading by the description its versions carry whatever was stamped since, and one that read the dataset again
    elsewhere is answered by the newer one here. Where none fits, versions older than those held are described as the
    dataset is now, where something describes it, for a view that needs what they lack to say so; any other are described
    by nothing, with why."""
    tables = {**held.tables, **{name: read.info for name, read in others.items()}}
    stands = held.model_copy(update={"tables": tables, "unreadable": {name: why for name, why in held.unreadable.items() if name not in others}})
    newer, reshaped = False, False
    for name, read in others.items():
        info = held.tables.get(name)
        if info is None or not read.shaped_as(info, descriptions.stamps.get(name)):
            reshaped = True
            newer |= info is not None and read.info.committed_at > info.committed_at
    if not reshaped:
        return stands
    stamps = {name: stamp for name, stamp in descriptions.stamps.items() if name not in others}
    stamps |= {name: read.stamp for name, read in others.items() if read.stamp is not None}
    there, _callers_answer = descriptions.judged(tables, stamps)
    return stands if there.declared is None and held.declared is not None and not newer else there


def _stamped(stamps: Mapping[str, bytes]) -> tuple[Declared | None, str | None, str | None]:
    """The descriptor its writer stamped on a dataset, the first by its table's name, with its digest
    (:func:`workbench.lancekit.descriptor.stamp_digest`), or why that one is not read."""
    for name, stamp in sorted(stamps.items()):
        try:
            written = json.loads(stamp.decode())
            return Declared.model_validate(written), stamp_digest(written), None
        except (ValueError, ValidationError) as exc:
            return None, None, f"the descriptor stamped on {name!r} is not one the workbench reads: {exc}"
    return None, None, None


def load_dataset_descriptor(
    client: LanceNamespace,
    source: RaskSource | NamespaceSource | TablesSource,
    dataset_id: str,
    namespace: list[str],
    descriptor_dir: Path,
    session: lance.Session,
    records: DescriptorStore | None = None,
    *,
    outage_reads_plain: bool = True,
) -> tuple[DatasetDescriptor, _Descriptions]:
    """Discover a dataset's tables, read its declared roles, and check the one against the other, answered with what may
    describe it (:class:`_Descriptions`), by which a read at other versions of its tables is judged.

    The declared roles come from ``<descriptor_dir>/<dataset_id>.json`` when that file exists (git's word), else from
    the record a person set (``records``), which applies only once this caller opened every table it names and each still
    has the identity it had when the record was set, else from the ``lance_media.descriptor`` schema-metadata stamp on the
    first table (by name) that carries one (its writer's), the order :func:`applying` decides. A dataset with none, or
    whose roles name a table or column it lacks, is served with no declared roles (a plain table, the reason kept in
    ``problem``): nothing is guessed. A table only its graph is read from costs, where this caller did not open it, the
    graph alone. A
    table ListTables names that cannot be opened is kept out of ``tables`` and named in ``unreadable`` with why: absent,
    refused, or (any other failure) unreadable right now, which is not absence, so the dataset is then not cached
    (``transient``) and its declared roles are not judged against the tables it has.
    """
    tables: dict[str, TableInfo] = {}
    stamps: dict[str, bytes] = {}
    unreadable: dict[str, str] = {}
    lasting: set[str] = set()
    transient = False
    listed = _list_tables(client, namespace)
    for name, opened in _opened_tables(source, client, namespace, _tables_of(source, listed.names), session).items():
        if isinstance(opened, _TableRead):
            tables[name] = opened.info
            if opened.stamp is not None:
                stamps[name] = opened.stamp
            continue
        reason = unreadable[name] = _left_out(opened)
        if reason == LISTED_NOT_YOURS:
            logger.info("table %s of %s is listed to the caller and its rows refused", name, dataset_id)
        elif reason == LISTED_NOT_WRITTEN:
            # An expected condition (a table declared and never written, or its data removed): one line, which names the
            # table and not where its data was looked for.
            logger.warning("table %s of %s is listed but holds no version to read", name, dataset_id)
        else:
            logger.warning("table %s of %s could not be opened", name, dataset_id, exc_info=opened)
        if isinstance(opened, _LASTING):
            lasting.add(name)
        transient |= reason == COULD_NOT_READ or isinstance(opened, ServiceUnavailableError)
    override = descriptor_dir / f"{dataset_id}.json"
    if override.resolve().parent != descriptor_dir.resolve():
        raise UnknownDatasetError(f"dataset id {dataset_id!r} names no file of the descriptor directory")
    given = Declared.model_validate_json(override.read_text()) if override.exists() else None
    record: PersonDescriptor | None = None
    record_revision: int | None = None
    made_again: frozenset[str] | None = None
    if given is None and not transient and records is not None:
        try:
            record = records.read(dataset_id)
        except psycopg.Error as exc:
            if not outage_reads_plain:
                logger.warning("the descriptor a person may have set on %s could not be read", dataset_id, exc_info=True)
                raise _records_unreachable(dataset_id, exc) from exc
            # Reading data never waits on the descriptors' database: the dataset reads by its stamp, or as a plain table,
            # cached as any other, and its record is asked again after `RECORD_RECHECK_S`.
            logger.warning("the descriptor a person may have set on %s could not be read: it is shown without one", dataset_id, exc_info=True)
            record_revision = RECORD_UNREAD
        if record is not None:
            record_revision = record.revision
            try:
                made_again = _made_again(record, client, source, namespace, tables, lasting)
            except ServiceUnavailableError as exc:
                if not outage_reads_plain:
                    raise
                logger.warning("whether the descriptor a person set on %s applies could not be checked: %s", dataset_id, exc)
                record_revision = RECORD_UNREAD
    descriptions = _Descriptions(
        dataset_id=dataset_id,
        source=source,
        given=given,
        record=None if made_again is None else record,
        made_again=made_again or frozenset(),
        record_revision=record_revision,
        stamps=stamps,
        unreadable=unreadable,
        lasting=frozenset(lasting),
        transient=transient,
        listing_truncated=listed.truncated,
    )
    descriptor, callers_answer = descriptions.judged(tables, stamps)
    if callers_answer:
        logger.info("dataset %s is shown to the caller as a plain table: %s", dataset_id, descriptor.problem)
    elif descriptor.problem is not None:
        logger.warning("dataset %s is shown as a plain table: %s", dataset_id, descriptor.problem)
    return descriptor, descriptions


class ListedDataset(BaseModel):
    """One dataset as a listing shows it: the tables discovery found in it, its descriptor when the caller already
    holds an open of it, and why it cannot be opened when their last open found it so. A listing opens no
    dataset: one not yet opened has neither here, and its facts are read when it is (:meth:`DatasetRegistry.get`)."""

    id: str
    tables: list[str]
    descriptor: DatasetDescriptor | None = None
    #: Why it cannot be opened, while the caller's last open found it so, within :data:`ABSENT_RECHECK_S`:
    #: :data:`LISTED_NOT_WRITTEN` (no table of it holds a version to read) or :data:`LISTED_NONE_YOURS` (the catalog
    #: refuses the caller every table's rows); else ``None``.
    unopenable: str | None = None


class Survey(BaseModel):
    """One source as a listing shows it: what discovery found, each dataset with what is known of it without opening
    it, and why the source's datasets cannot be annotated (``None`` when they can)."""

    discovery: SourceDiscovery
    read_only: str | None
    datasets: list[ListedDataset] = Field(default_factory=list)


class DatasetRegistry:
    """The datasets of every declared source, as each caller sees them, with a bounded cache of the handles opened."""

    def __init__(self, settings: MediaSettings, *, clock: Callable[[], float] = time.monotonic) -> None:
        self._settings = settings
        reads = settings.descriptor_reads()
        #: Where the descriptors people set are read (`workbench.descriptors`); ``None`` reads none.
        self._records: DescriptorStore | None = None if reads is None else PostgresDescriptors(reads)
        #: When each cached handle's person-set descriptor was last found current, by (caller, dataset).
        self._record_checked: dict[tuple[str, str], float] = {}
        #: The highest revision each (caller, dataset) stated and had checked, and when a stated revision last forced a check.
        self._known: dict[tuple[str, str], int] = {}
        self._forced_at: dict[tuple[str, str], list[float]] = {}
        #: One lock per (caller, dataset) a check of its record runs under, so concurrent requests share one check.
        self._check_locks: dict[tuple[str, str], threading.Lock] = {}
        #: The one clock the registry and its handles read (a survey's deadline, `ABSENT_RECHECK_S`, the reuse of an open
        #: until shortly before its vend's wall-clock expiry, `reusable_until`): monotonic, a test's own where it names one.
        self._clock = clock
        self._handles: OrderedDict[tuple[str, str], DatasetHandle] = OrderedDict()
        #: The whole opens under way of datasets already held, by (caller, dataset), which a read that finds the same waits on.
        self._renewals: dict[tuple[str, str], Future[DatasetHandle]] = {}
        #: When a cached handle's dataset is looked at again (:meth:`_still_gone`), by (caller, dataset): one entry per
        #: cached handle, dropped with it.
        self._recheck: dict[tuple[str, str], float] = {}
        #: The (caller, dataset)s found holding nothing to read, or every table of which the catalog refuses the caller,
        #: with until when they are answered so unopened and which answer: per caller, since what a catalog lists and
        #: refuses is the caller's answer, and at most as many as the handle cache holds, the least recently found dropped
        #: first.
        self._unopenable: OrderedDict[tuple[str, str], tuple[float, Unopenable]] = OrderedDict()
        #: Every kept caller's sessions, by (source, caller), the least recently read first, and when each was last read.
        self._sessions: OrderedDict[tuple[str, str], CallerSessions] = OrderedDict()
        self._read_at: dict[tuple[str, str], float] = {}
        #: The cache room the pod's memory budget leaves the callers' sessions, divided among those kept now.
        self._pool = SessionPool(settings.memory.session_share, lancedb=settings.memory.lancedb)
        self._room = settings.memory.session_share
        self._lock = threading.Lock()
        self._handle_cap = HANDLES_PER_SOURCE * len(settings.sources.items)
        #: Each person's walk of each source holding its slot, by (source, caller), and how many abandoned walks of each
        #: source still wait on it; changed and told under the condition. On threads enough for every source's at once,
        #: so a walk never waits in a queue behind another source's.
        self._walks: dict[tuple[str, str], _Running] = {}
        self._abandoned = dict.fromkeys((source.name for source in settings.sources.items), 0)
        self._walks_changed = threading.Condition()
        self._surveys = ThreadPoolExecutor(
            max_workers=(SURVEYS_PER_SOURCE + ABANDONED_PER_SOURCE) * max(1, len(self._abandoned)), thread_name_prefix="source-survey"
        )
        _MEASURED.add(self)

    def client(self, source: RaskSource | NamespaceSource | TablesSource, caller: LakehouseCaller) -> LanceNamespace:
        """The namespace client ``source`` is read through for ``caller``: a lakehouse with the token its identity names,
        any other source with none, once the caller may read it (`workbench.sources.connect_as`)."""
        return connect_as(source, caller)

    def _walk(self, source: RaskSource | NamespaceSource | TablesSource, caller: LakehouseCaller, deadline: float, run: _Running) -> None:
        """Walk ``source`` into ``run``'s walk, then give back its slot, or its count among the abandoned."""
        try:
            discover(source, self.client(source, caller), deadline, clock=self._clock, walk=run.walk)
        except Exception as exc:
            logger.warning("source %s could not be listed", source.name, exc_info=True)
            with run.walk.found() as found:
                found.unlisted.append(Unlisted(id=qualify(source, []), reason=reason_for(exc)))
        finally:
            with self._walks_changed:
                if run.abandoned:
                    self._abandoned[source.name] -= 1
                elif self._walks.get(key := (source.name, caller.subject)) is run:
                    del self._walks[key]
                self._walks_changed.notify_all()

    def _abandon_overdue(self) -> float | None:
        """Give back the slot of every walk past its deadline and grace, counting it abandoned, and say so in the log;
        under the condition. How long until the next slot is due back, on the registry's clock, or ``None`` when none is
        held."""
        now = self._clock()
        for key, run in list(self._walks.items()):
            if run.slot_until <= now:
                source = key[0]
                del self._walks[key]
                run.abandoned = True
                self._abandoned[source] += 1
                abandoned = self._abandoned[source]
                logger.warning(
                    "source %s: a walk of it is still waiting on its catalog %g s past its deadline and is abandoned; %d abandoned now",
                    source,
                    SLOT_GRACE_S,
                    abandoned,
                )
                if abandoned == ABANDONED_PER_SOURCE:
                    logger.warning(
                        "source %s: %d abandoned walks still wait on its catalog; it is asked nothing until one of them ends",
                        source,
                        abandoned,
                    )
        return min((run.slot_until - now for run in self._walks.values()), default=None)

    def _listed(self, source: RaskSource | NamespaceSource | TablesSource, found: SourceDiscovery, caller: LakehouseCaller) -> Survey:
        survey = Survey(discovery=found, read_only=annotatable(source))
        for dataset in found.datasets:
            try:
                held = self._held(dataset.id, caller)
            except (DatasetAbsentError, DatasetRefusedError) as exc:
                survey.datasets.append(ListedDataset(id=dataset.id, tables=dataset.tables, unopenable=reason_for(exc)))
                continue
            survey.datasets.append(ListedDataset(id=dataset.id, tables=dataset.tables, descriptor=held))
        return survey

    def _held(self, dataset_id: str, caller: LakehouseCaller) -> DatasetDescriptor | None:
        """The descriptor of the caller's cached handle on ``dataset_id``, or ``None`` when they hold none; nothing is
        opened or asked of the catalog.

        Raises:
            DatasetAbsentError: The caller's last open of it found nothing to read, within :data:`ABSENT_RECHECK_S`.
            DatasetRefusedError: The caller's last open of it was refused every table, within :data:`ABSENT_RECHECK_S`.
        """
        key = (caller.subject, dataset_id)
        with self._lock:
            self._raise_if_unopenable(key, dataset_id)
            handle = self._handles.get(key)
            return None if handle is None else handle.descriptor

    def survey(self, caller: LakehouseCaller) -> list[Survey]:
        """The sources the caller is admitted to (``caller.admitted``), each walked on its own thread at once and waited
        for until :data:`DISCOVERY_DEADLINE_S` from the call, in the declaration's order: one that cannot be read is
        reported with why, and one whose walk is not done by then is listed as far as it answered with why
        (:attr:`SourceDiscovery.unanswered`), so it never holds or hides the others.

        A walk is the caller's own, made on their token and admission: a list of theirs asked while their walk of a source
        holds its slot reads that walk, answered at once when that walk's deadline has passed. A source walked for
        :data:`SURVEYS_PER_SOURCE` people at once is waited for until the deadline and then named as still waiting
        (:data:`STILL_WAITING`), as is one whose walk this list started only after waiting for its slot and that is not
        done by the deadline. A walk holds its slot until it ends, or until :data:`SLOT_GRACE_S` past its deadline on the
        registry's clock, after which its thread, which a catalog call that never answers may hold for good, is counted
        abandoned and logged; at :data:`ABANDONED_PER_SOURCE` of them no new walk of the source starts, the source is
        named as not answering (:data:`NOT_ANSWERING`) at once and asked nothing until one ends, logged once as it
        reaches them.

        A survey lists and opens nothing: what it costs is each source's ListNamespaces and ListTables walk, whatever the
        datasets found hold. A dataset the caller has opened is listed with its descriptor, one they have not with the
        tables its namespace lists, and one their last open could not open with its tables and why.
        """
        sources = [source for source in self._settings.sources.items if source.name in caller.admitted]
        # What this call waits is real time, whatever clock the walks' own cut-off and slots read.
        answer_by = time.monotonic() + DISCOVERY_DEADLINE_S
        runs: list[_Running | None] = [None] * len(sources)
        #: Why a source has no walk for this list: refused for want of a slot, or its walk could not be started.
        refused: list[str | None] = [None] * len(sources)
        failed: list[str | None] = [None] * len(sources)
        #: Whether this list started the source's walk only after waiting for a slot.
        waited = [False] * len(sources)

        def settled(at: int, *, after_waiting: bool) -> bool:
            """Whether ``sources[at]`` needs no more waiting for: the caller's own running walk, one started now in a free
            slot, or an answer without one (refused as not answering, or its walk not started); under the condition."""
            source = sources[at]
            key = (source.name, caller.subject)
            if (run := self._walks.get(key)) is not None:
                runs[at] = run
                return True
            if self._abandoned[source.name] >= ABANDONED_PER_SOURCE:
                refused[at] = NOT_ANSWERING
                return True
            if sum(name == source.name for name, _ in self._walks) >= SURVEYS_PER_SOURCE:
                refused[at] = STILL_WAITING
                return False
            seconds = DISCOVERY_DEADLINE_S
            run = _Running(Walk(SourceDiscovery(source=source.name, kind=source.kind, title=source.title)), self._clock() + seconds, seconds)
            context = contextvars.copy_context()
            try:
                run.future = self._surveys.submit(lambda: context.run(self._walk, source, caller, run.deadline, run))
            except RuntimeError as exc:
                # The pool is shut down with the service: the source is answered as one that could not be read.
                logger.warning("source %s could not be walked", source.name, exc_info=True)
                failed[at] = reason_for(exc)
                return True
            runs[at] = self._walks[key] = run
            refused[at] = None
            waited[at] = after_waiting
            return True

        # Every source with a walk for the caller at once; each of the rest as soon as a slot of its own frees, by a walk
        # ending or its slot falling due, until the deadline.
        with self._walks_changed:
            due = self._abandon_overdue()
            waiting = [at for at in range(len(sources)) if not settled(at, after_waiting=False)]
            while waiting and (left := answer_by - time.monotonic()) > 0:
                self._walks_changed.wait(left if due is None else max(0.01, min(left, due)))
                due = self._abandon_overdue()
                waiting = [at for at in waiting if not settled(at, after_waiting=True)]
        surveys: list[Survey] = []
        for at, source in enumerate(sources):
            run = runs[at]
            if run is None or run.future is None:
                found = SourceDiscovery(source=source.name, kind=source.kind, title=source.title, unanswered=refused[at])
                if (failure := failed[at]) is not None:
                    found.unlisted.append(Unlisted(id=qualify(source, []), reason=failure))
            else:
                # A walk past its own deadline (one this caller started for an earlier list) is answered as it stands.
                wait = 0.0 if self._clock() > run.deadline else max(0.0, answer_by - time.monotonic())
                try:
                    run.future.result(timeout=wait)
                    found = run.walk.so_far()
                except FutureTimeoutError:
                    found = run.walk.so_far()
                    # A walk this list waited a slot for began late: the next list reads it, so the true word is "soon".
                    found.unanswered = found.unanswered or (STILL_WAITING if waited[at] else did_not_answer(run.seconds))
            surveys.append(self._listed(source, found, caller))
        return surveys

    def get(self, dataset_id: str, caller: LakehouseCaller, *, known_revision: int | None = None) -> DatasetHandle:
        """The caller's handle on ``dataset_id`` (``<source>~<namespace>``), opened on first use and cached for this caller
        alone; a dataset a table of which could not be read right now is not cached, so the next request reads it again.
        A held one's namespace is listed again after :data:`ABSENT_RECHECK_S` (:meth:`_still_gone`): where the catalog
        lists other tables than the handle holds (one made or dropped since), or a table it is held without can be read now,
        the dataset is opened again whole, so a table made after it was held is served; and with no listing first where a
        check of its versions found a table its description was not judged on.

        Raises:
            UnknownDatasetError: The id names no declared source, is not a namespace id the source admits, or the source
                holds no such namespace.
            DatasetAbsentError: No table the catalog lists in it holds a version to read; answered so, unopened, for
                :data:`ABSENT_RECHECK_S`.
            DatasetRefusedError: The catalog lists every table of the dataset to the caller and refuses them each one's
                rows; answered so, unopened, for :data:`ABSENT_RECHECK_S`.
            ForbiddenError: The source is the workbench's to decide and the caller is not one of its readers; asked before
                the caller's cached handle is served (`workbench.sources.require_admitted`).
        """
        try:
            located = self._settings.sources.dataset(dataset_id)
        except ValueError as exc:
            raise UnknownDatasetError(f"invalid dataset id {dataset_id!r}: {exc}") from exc
        require_admitted(located.source, caller)
        key = (caller.subject, dataset_id)
        with self._lock:
            now = self._clock()
            self._touch((located.source.name, caller.subject), now)
            self._raise_if_unopenable(key, dataset_id)
            handle = self._handles.get(key)
            due = handle is not None and self._record_due(key, handle, now, known_revision)
            if handle is not None and self._recheck.get(key, now + 1) > now and not due:
                self._handles.move_to_end(key)
                return handle
            if due and known_revision is not None and known_revision > self._known.get(key, 0):
                self._known[key] = known_revision
                self._forced_at[key] = [*self._forced_at.get(key, []), now][-FORCED_CHECKS:]
        if handle is not None and due and self._records is not None:
            with self._check_lock(key):
                # One check per caller and dataset at a time: one waiting on another's serves what it found.
                with self._lock:
                    already = self._record_checked.get(key, 0) >= now
                if already:
                    with self._lock:
                        handle = self._handles.get(key)
                else:
                    handle = self._current_or_none(key, dataset_id, handle)
            if handle is not None and self._recheck.get(key, now + 1) > now:
                return handle
        client = self.client(located.source, caller)
        sessions = self.caller_sessions(located.source.name, caller.subject)
        if handle is None:
            return self._open_whole(key, located.source, located.identifier, client, sessions)
        if not handle._outgrown and self._still_gone(client, located.source, located.identifier, handle.descriptor, sessions.lance):
            # Nothing that can have changed has: the handle stands, the tables it is held without asked again after the next interval.
            with self._lock:
                self._recheck[key] = self._clock() + ABSENT_RECHECK_S
                self._handles.move_to_end(key)
            return handle
        return self._renewed(key, handle)

    def _open_whole(
        self,
        key: tuple[str, str],
        source: RaskSource | NamespaceSource | TablesSource,
        namespace: list[str],
        client: LanceNamespace,
        sessions: CallerSessions,
    ) -> DatasetHandle:
        """The dataset ``key`` names, for its caller, opened whole and held for them alone: its namespace listed, every
        table of it opened, what describes it read and judged (:func:`load_dataset_descriptor`). One a table of which
        could not be read right now is not held, nor is what was held of it. Raises as :meth:`get` does."""
        subject, dataset_id = key
        try:
            with signals.step("open a dataset") as span, translate_catalog_errors():
                descriptor, descriptions = load_dataset_descriptor(
                    client,
                    source,
                    dataset_id,
                    namespace,
                    self._settings.descriptor_dir,
                    sessions.lance,
                    self._records,
                    outage_reads_plain=self._settings.descriptor_outage_reads_plain,
                )
                if descriptor.tables:
                    # Named once it is known to be a dataset: until then the id is what a person typed.
                    span.set_attribute("workbench.dataset", dataset_id)
        except NotFoundError as exc:
            raise UnknownDatasetError(f"dataset {dataset_id!r} not found: {exc}") from exc
        if not descriptor.tables and not descriptor.unreadable:
            raise UnknownDatasetError(f"dataset {dataset_id!r} holds no table")
        unreadable = set(descriptor.unreadable.values())
        # Every table it lists refused to this caller (they are refused the dataset, as a read of it would be), or none
        # holding a version to read (it is answered as absent): either way not opened again for a while.
        kind: Unopenable | None = None
        if not descriptor.tables and unreadable == {LISTED_NOT_YOURS}:
            kind = DatasetRefusedError
        elif not descriptor.tables and unreadable == {LISTED_NOT_WRITTEN}:
            kind = DatasetAbsentError
        if kind is not None:
            with self._lock:
                self._handles.pop(key, None)
                self._recheck.pop(key, None)
                self._unopenable[key] = (self._clock() + ABSENT_RECHECK_S, kind)
                self._unopenable.move_to_end(key)
                while len(self._unopenable) > self._handle_cap:
                    self._unopenable.popitem(last=False)
            raise _unopenable(kind, dataset_id)
        handle = DatasetHandle(
            id=dataset_id,
            source=source,
            namespace=namespace,
            descriptor=descriptor,
            client=client,
            sessions=sessions,
            clock=self._clock,
        )
        handle._descriptions, handle._renew = descriptions, functools.partial(self._renewed, key)
        if descriptor.transient:
            with self._lock:
                self._handles.pop(key, None)
                self._recheck.pop(key, None)
            return handle
        with self._lock:
            if self._sessions.get((source.name, subject)) is not sessions:
                # The caller's sessions were dropped while this opened: served once and kept nowhere, so every pair the
                # registry keeps alive is one the budget divides by.
                return handle
            self._unopenable.pop(key, None)
            self._handles[key] = handle
            self._handles.move_to_end(key)
            self._record_checked[key] = self._clock()
            # Every held dataset's namespace is listed again after a while, so a table made, written or granted since is
            # seen: one ListTables per caller and dataset per interval, and a whole open only where it changed.
            self._recheck[key] = self._clock() + ABSENT_RECHECK_S
            while len(self._handles) > self._handle_cap:
                self._drop_handle(next(iter(self._handles)))
        logger.info("opened dataset %s (%d tables)", dataset_id, len(descriptor.tables))
        return handle

    def _renewed(self, key: tuple[str, str], handle: DatasetHandle) -> DatasetHandle:
        """The handle to read ``key``'s dataset on in place of ``handle``, whose tables have outgrown what it holds: the
        one held since, where another read opened it again, else the dataset opened again whole, once however many
        reads ask at the same time. Raises as :meth:`get` does."""
        with self._lock:
            held = self._handles.get(key)
            if held is not None and held is not handle:
                return held
            opening = self._renewals.get(key)
            mine = opening is None
            if opening is None:
                opening = self._renewals[key] = Future()
        if not mine:
            return opening.result()
        try:
            try:
                renewed = self._open_whole(key, handle.source, handle.namespace, handle.client, handle.sessions)
            finally:
                # Over before anyone is answered by it: a read that finds the handle it answers outgrown too opens the next.
                with self._lock:
                    del self._renewals[key]
        except BaseException as exc:
            opening.set_exception(exc)
            raise
        # Every table was opened at its latest just now: the rest of the Refresh that asked for it checks none again.
        renewed._versions_checked = (self._clock(), LatestVersions(tables={name: info.at for name, info in renewed.descriptor.tables.items()}))
        opening.set_result(renewed)
        return renewed

    def held(self, dataset_id: str, caller: LakehouseCaller) -> DatasetHandle | None:
        """The caller's handle on ``dataset_id`` as it is held now, or ``None`` where it is not; asked as no read.

        Unlike :meth:`get` it opens nothing, and neither marks the caller's sessions read nor moves the handle up the
        handles kept: what only looks at a dataset (a check of its latest versions, polled while a page is shown) never
        keeps a caller's share of the pod's room past :data:`SESSION_IDLE_S` from their last read.

        Raises:
            UnknownDatasetError: The id names no declared source, or is not a namespace id the source admits.
            ForbiddenError: The source is the workbench's to decide and the caller is not one of its readers.
        """
        try:
            located = self._settings.sources.dataset(dataset_id)
        except ValueError as exc:
            raise UnknownDatasetError(f"invalid dataset id {dataset_id!r}: {exc}") from exc
        require_admitted(located.source, caller)
        with self._lock:
            handle = self._handles.get((caller.subject, dataset_id))
            if handle is None or self._sessions.get((located.source.name, caller.subject)) is not handle.sessions:
                return None
            return handle

    def _record_due(self, key: tuple[str, str], handle: DatasetHandle, now: float, known_revision: int | None) -> bool:
        """Whether the person-set descriptor ``handle`` was opened with is to be asked again before it is served, for a
        dataset git's file does not declare (one its writer stamped may be overridden since): once every :data:`RECORD_RECHECK_S`, and at once when
        the caller states a revision newer than any they held or stated before (they saw a save or a clear land), at most
        :data:`FORCED_CHECKS` times in :data:`FORCED_WINDOW_S` for that caller and dataset, each other read stating it waiting
        on the one check while it is under way (a page's reads after a save go out together). The caller reaches this only for a dataset they
        hold open, so a stated revision asks nothing of a dataset they may not read."""
        held = handle.descriptor
        if self._records is None or held.declared_by is DeclaredBy.FILE:
            return False
        if now - self._record_checked.get(key, now) >= RECORD_RECHECK_S:
            return True
        if held.record_revision is not None and held.declared_by is not DeclaredBy.PERSON and held.person_problem is None:
            # A record this caller is shown nothing of, neither its roles nor why they do not fit: a revision they name does
            # nothing for them.
            return False
        if known_revision is None or known_revision <= (held.record_revision or 0):
            return False
        forced = self._forced_at.get(key, [])
        if known_revision <= self._known.get(key, 0):
            # Stated before: while the check that statement asked for has not ended, this read waits on it (one check at a
            # time, `get`) rather than being served what it may replace. Once it has, the handle held is its answer.
            return bool(forced) and self._record_checked.get(key, 0) < forced[-1]
        return len([at for at in forced if now - at < FORCED_WINDOW_S]) < FORCED_CHECKS

    def _check_lock(self, key: tuple[str, str]) -> threading.Lock:
        with self._lock:
            return self._check_locks.setdefault(key, threading.Lock())

    def _current_or_none(self, key: tuple[str, str], dataset_id: str, handle: DatasetHandle) -> DatasetHandle | None:
        """Check ``handle``'s person-set descriptor: the handle while it is current, None when the dataset must be read
        again (a record set, changed or cleared since, or one that no longer applies to this caller). The check's time
        is kept whatever it finds, so a check that fails is not asked again before the next bound; only the annotator's
        refusal while the store or the catalog is away is asked again at once.

        Raises:
            ServiceUnavailableError: The annotator's answer while the store or the catalog does not answer.
        """
        refuses = not self._settings.descriptor_outage_reads_plain
        revision = self._record_revision(dataset_id)
        held = handle.descriptor
        if revision == RECORD_UNREAD and refuses:
            raise _records_unreachable(dataset_id)
        tables = TablesCheck.SAME
        if revision != RECORD_UNREAD and revision == held.record_revision and held.declared_by is DeclaredBy.PERSON:
            tables = check_tables(handle.client, handle.source, handle.namespace, held.person_tables)
            if tables is TablesCheck.UNKNOWN and refuses:
                raise _records_unreachable(dataset_id)
        with self._lock:
            self._record_checked[key] = self._clock()
        if revision == RECORD_UNREAD and held.declared_by is not DeclaredBy.PERSON:
            # The store is away and nothing of it is held: the dataset is served as it is until the next check.
            return handle
        if revision == RECORD_UNREAD:
            # A person's descriptor that can no longer be checked is not served past its bound: read again without it.
            pass
        elif tables is TablesCheck.UNKNOWN or (revision == held.record_revision and tables is TablesCheck.SAME):
            # A catalog that did not answer leaves what is held standing until the next check.
            return handle
        with self._lock:
            # Dropped at once, so a request that waited on this check reads the dataset again too.
            if self._handles.get(key) is handle:
                self._handles.pop(key, None)
        return None

    def _record_revision(self, dataset_id: str) -> int | None:
        """The record's revision, ``None`` when nobody set one, :data:`RECORD_UNREAD` when the store did not answer."""
        assert self._records is not None
        try:
            return self._records.revision(dataset_id)
        except psycopg.Error:
            logger.warning("the descriptor a person may have set on %s could not be checked", dataset_id, exc_info=True)
            return RECORD_UNREAD

    def forget(self, dataset_id: str) -> None:
        """Drop every caller's handle of ``dataset_id``, so the next read of it opens it again: what the service that saved
        or cleared its descriptor does at once."""
        with self._lock:
            for key in [key for key in self._handles if key[1] == dataset_id]:
                self._handles.pop(key, None)
                self._recheck.pop(key, None)
                self._record_checked.pop(key, None)

    def close(self) -> None:
        """Release the descriptors' pool and the survey threads, at the service's shutdown: a walk still waiting on its
        catalog is not waited for."""
        self._surveys.shutdown(wait=False, cancel_futures=True)
        if self._records is not None:
            self._records.close()

    def _raise_if_unopenable(self, key: tuple[str, str], dataset_id: str) -> None:
        """Raise the answer an open of ``key``'s dataset found, while it stands; the caller holds the lock."""
        found = self._unopenable.get(key)
        if found is not None and found[0] > self._clock():
            raise _unopenable(found[1], dataset_id)

    @staticmethod
    def _still_gone(
        client: LanceNamespace,
        source: RaskSource | NamespaceSource | TablesSource,
        namespace: list[str],
        descriptor: DatasetDescriptor,
        session: lance.Session,
    ) -> bool:
        """Whether a cached dataset is as it was: the catalog lists the same tables (one ListTables), and each it is held
        without is left out for the reason it was (one open each: nothing written to it since, no grant given, nobody
        mended it). Its readable tables are not described again: they are reopened for a read when their vend runs out
        (`DatasetHandle`). Any other answer, or a failure, is a change, and the dataset is opened again whole."""
        try:
            with translate_catalog_errors():
                listed = set(_tables_of(source, _list_tables(client, namespace).names))
                if listed != set(descriptor.tables) | set(descriptor.unreadable):
                    return False
                for name, reason in descriptor.unreadable.items():
                    try:
                        _open(source, client, [*namespace, name], session)
                    except Exception as exc:
                        if _left_out(exc) == reason:
                            continue
                    return False
        except DomainError:
            return False
        return True

    def caller_sessions(self, source: str, caller: str) -> CallerSessions:
        """``caller``'s sessions on ``source``, made on first use and given their share of the pool's room
        (`workbench.lancekit.sessions.SessionPool`); the least recently read on ``source`` are dropped past
        :data:`CALLER_SESSIONS` callers on it (a busy source never takes a quiet one's callers' room), and any pair unread
        for :data:`SESSION_IDLE_S`, and with them every handle of that pair, so the room is divided among the pairs kept
        now. An open for one request on the caller's own source
        (`open_once`) takes its session from here too.

        Per source as well as per caller: a session reuses a live store for a location whatever credential the next open
        carries, so a store one source's catalog vended is never reused for another source's table at the same place.
        """
        key = (source, caller)
        with self._lock:
            sessions = self._sessions.get(key)
            if sessions is None:
                # The least recently read on the source are dropped before the new caller is admitted, so the pool never
                # divides its room among more than CALLER_SESSIONS callers there, even for a moment. Per source, so one
                # busy source never takes a quiet one's callers' room.
                on_source = [kept for kept in self._sessions if kept[0] == source]
                for oldest in on_source[: max(0, len(on_source) - CALLER_SESSIONS + 1)]:
                    self._drop_sessions(oldest)
                sessions, retired = self._pool.admit()
                self._sessions[key] = sessions
                self._let_go_of_lancedb(retired)
            self._touch(key, self._clock())
            return sessions

    def sessions_charged(self) -> tuple[int, int]:
        """What the callers' sessions are charged against the pod's room now, and the most they ever were
        (`workbench.lancekit.sessions.SessionPool.charged`): the process's gauges (:data:`_MEASURED`)."""
        return self._pool.charged()

    @property
    def sessions_room(self) -> int:
        """The room the pod's memory budget leaves the callers' sessions."""
        return self._room

    def _touch(self, key: tuple[str, str], now: float) -> None:
        """Mark ``key``'s sessions read at ``now``, drop every caller's unread for :data:`SESSION_IDLE_S`, and give the
        kept pairs the room of draining lancedb sessions since let go; under the registry's lock.

        Read means asked for here, at a request's start (:meth:`get`, :meth:`caller_sessions`): a single read running
        past :data:`SESSION_IDLE_S` with no other request of its caller on that source may see its pair dropped under it,
        and goes on, answering right, on a lance session that keeps nothing (measured: a session at capacity 0 answers,
        `workbench.lancekit.sessions`)."""
        self._let_go_of_lancedb(self._pool.settle())
        if key in self._sessions:
            self._sessions.move_to_end(key)
            self._read_at[key] = now
        while self._sessions:
            oldest = next(iter(self._sessions))
            if now - self._read_at[oldest] < SESSION_IDLE_S:
                break
            self._drop_sessions(oldest)

    def _drop_sessions(self, key: tuple[str, str]) -> None:
        """Drop ``key``'s sessions, every handle that holds them, and their room; under the registry's lock."""
        sessions = self._sessions.pop(key)
        self._read_at.pop(key, None)
        for held in [k for k, handle in self._handles.items() if handle.sessions is sessions]:
            # A request still holding the handle keeps it; what it opened through lancedb is let go here, so only a
            # table that request holds keeps the dropped lancedb session (charged to the room until then).
            self._handles[held].release_lancedb()
            self._drop_handle(held)
        self._let_go_of_lancedb(self._pool.release(sessions))

    def _let_go_of_lancedb(self, retired: list[CallerSessions]) -> None:
        """Have every kept handle of a caller whose lancedb session the pool retired let go of what it opened on it, so
        the retired session lives on only in reads under way; under the registry's lock."""
        if retired:
            for handle in self._handles.values():
                if any(handle.sessions is sessions for sessions in retired):
                    handle.release_lancedb()

    def _drop_handle(self, key: tuple[str, str]) -> None:
        """Forget the handle ``key`` and what is kept beside it; under the registry's lock."""
        self._handles.pop(key, None)
        self._recheck.pop(key, None)
        self._record_checked.pop(key, None)
        self._known.pop(key, None)
        self._forced_at.pop(key, None)
        self._check_locks.pop(key, None)

    def default(self, caller: LakehouseCaller) -> DatasetHandle:
        """The caller's handle on the configured default dataset.

        Raises:
            UnknownDatasetError: No default dataset is configured.
        """
        if self._settings.default_dataset is None:
            raise UnknownDatasetError("the request names no dataset and WORKBENCH_DEFAULT_DATASET is not set")
        return self.get(self._settings.default_dataset, caller)


#: Every registry of the process, whose callers' sessions the gauges below report: one per service, more only in a test.
_MEASURED: weakref.WeakSet[DatasetRegistry] = weakref.WeakSet()


def _measured(read: Callable[[DatasetRegistry], int]) -> Callable[[metrics.CallbackOptions], Iterator[metrics.Observation]]:
    """A gauge's callback: ``read`` summed over the process's registries, each read under its pool's lock."""

    def observe(_: metrics.CallbackOptions) -> Iterator[metrics.Observation]:
        yield metrics.Observation(sum(read(registry) for registry in list(_MEASURED)))

    return observe


_METER: Final = metrics.get_meter("workbench.lancekit")
_METER.create_observable_gauge(
    "workbench.lance.sessions.room",
    callbacks=[_measured(lambda registry: registry.sessions_room)],
    unit="By",
    description="The cache room the pod's memory budget leaves the callers' Lance sessions.",
)
_METER.create_observable_gauge(
    "workbench.lance.sessions.charged",
    callbacks=[_measured(lambda registry: registry.sessions_charged()[0])],
    unit="By",
    description="The cache ceilings the callers' Lance sessions are charged now, those of lancedb sessions draining included.",
)
_METER.create_observable_gauge(
    "workbench.lance.sessions.charged.max",
    callbacks=[_measured(lambda registry: registry.sessions_charged()[1])],
    unit="By",
    description="The most the callers' Lance sessions were ever charged, counted at every single resize.",
)
