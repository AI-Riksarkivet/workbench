"""A client's side of the catalog's doors, on the stock Lance Namespace SDK.

A client reaches the catalog through pylance's ``RestNamespace`` (what ``lance_namespace.connect("rest", ...)`` builds): the
Python SDK `lance_docs/ns_catalog/namespace/index.md` names for engines and frameworks; locally and in the offline suite
the same doors answer from lance-namespace's stock ``dir`` catalog (`workbench.sources`). It depends on a lakehouse
only through that spec.

A table is read by opening it through the namespace (:mod:`workbench.lancekit.registry`). The writes a client makes, a
publish's create and inserts, go through the catalog's doors, :class:`NamespaceCatalogWriteTransport`, so the catalog
governs them (its authorization, its run rule and its announcement on lineage). Every error the SDK raises is one of the spec's
typed errors, and :func:`translate_catalog_errors` maps its code onto the workbench's DomainError hierarchy.

pylance's ``RestNamespace`` bounds no call: on pylance 15.0.0 (measured 2026-12-20) a call to a socket that accepts a
connection and never answers was still waiting after 400 s, and the client takes no timeout property (the REST page
documents ``uri``, ``delimiter`` and ``headers.*``; the client reads ``tls.*`` besides). So each call runs on
:data:`_CALLS`, a small pool of its own (:func:`bounded`), and its caller waits :data:`CALL_TIMEOUT_S` at most: a hung
catalog costs a caller a 503, and holds at most the pool's threads until it answers.
"""

from __future__ import annotations

import contextvars
import logging
import uuid
from collections.abc import Callable, Generator, Mapping
from concurrent.futures import Future, ThreadPoolExecutor
from contextlib import contextmanager
from typing import TYPE_CHECKING, Final

from lance.namespace import DynamicContextProvider, RestNamespace
from lance_namespace import (
    CreateNamespaceRequest,
    CreateTableRequest,
    DescribeTableRequest,
    DescribeTableResponse,
    DescribeTableVersionRequest,
    DescribeTableVersionResponse,
    ErrorCode,
    InsertIntoTableRequest,
    LanceNamespace,
    LanceNamespaceError,
    ListTableVersionsRequest,
    ListTableVersionsResponse,
)
from opentelemetry import propagate

from workbench.exceptions import ConflictError, DomainError, ForbiddenError, NotFoundError, ServiceUnavailableError, UnauthorizedError, ValidationError
from workbench.lancekit.confined import as_request
from workbench.naming import CATALOG_DELIMITER


if TYPE_CHECKING:
    from lance_namespace import LanceNamespace


log = logging.getLogger(__name__)

#: How long a caller waits on one catalog call, the bound the spec's generated client was given per request.
CALL_TIMEOUT_S: Final = 30.0
#: Who is asked where a table is opened: its catalog and the store that holds it, or the store alone for a bare table.
DATA_SOURCE: Final = "the data's source"
#: How long a caller waits on one write door's call: a write carries a batch of up to its byte budget
#: (`ANNOTATOR_PUBLISH_BATCH_BYTES`, 16 MiB), which the catalog decodes, writes to the store and commits. Measured
#: 2026-11-30 on the loopback (pylance 13.0.0's client to a server that decodes the stream and writes it with Lance):
#: a 30 MiB body took 0.1 s end to end, so 120 s leaves a 16 MiB batch room on a link down to about 150 KB/s.
WRITE_TIMEOUT_S: Final = 120.0
#: The threads catalog calls run on. Bounded so a catalog that holds its connections open holds at most these: further
#: calls wait in the queue and their callers time out, rather than each taking a thread of its own.
CALL_THREADS: Final = 32
_CALLS: Final = ThreadPoolExecutor(max_workers=CALL_THREADS, thread_name_prefix="catalog-call")

#: The spec's error codes a caller can act on, each as the workbench error that carries it: the code-to-status table of
#: `lance_docs/ns_catalog/namespace/supported-catalogs/lance-rest.md` § Error Code to HTTP Status Mapping. Every other code
#: (unsupported, unavailable, internal, throttled) is the catalog's trouble, not the caller's.
_BY_CODE: Final[dict[ErrorCode, tuple[type[DomainError], str]]] = {
    **dict.fromkeys(
        (
            ErrorCode.NAMESPACE_NOT_FOUND,
            ErrorCode.TABLE_NOT_FOUND,
            ErrorCode.TABLE_INDEX_NOT_FOUND,
            ErrorCode.TABLE_TAG_NOT_FOUND,
            ErrorCode.TRANSACTION_NOT_FOUND,
            ErrorCode.TABLE_VERSION_NOT_FOUND,
            ErrorCode.TABLE_COLUMN_NOT_FOUND,
            ErrorCode.TABLE_BRANCH_NOT_FOUND,
        ),
        (NotFoundError, "not found in the catalog"),
    ),
    **dict.fromkeys(
        (
            ErrorCode.NAMESPACE_ALREADY_EXISTS,
            ErrorCode.NAMESPACE_NOT_EMPTY,
            ErrorCode.TABLE_ALREADY_EXISTS,
            ErrorCode.TABLE_INDEX_ALREADY_EXISTS,
            ErrorCode.TABLE_TAG_ALREADY_EXISTS,
            ErrorCode.CONCURRENT_MODIFICATION,
            ErrorCode.INVALID_TABLE_STATE,
            ErrorCode.TABLE_BRANCH_ALREADY_EXISTS,
        ),
        (ConflictError, "catalog write conflict"),
    ),
    **dict.fromkeys((ErrorCode.INVALID_INPUT, ErrorCode.TABLE_SCHEMA_VALIDATION_ERROR), (ValidationError, "catalog rejected the request")),
    ErrorCode.PERMISSION_DENIED: (ForbiddenError, "catalog denied the request"),
    # 401 stays 401: a missing or invalid credential read as "you lack a grant" sends its reader after an FGA tuple that
    # was never the problem.
    ErrorCode.UNAUTHENTICATED: (UnauthorizedError, "catalog rejected the credential"),
}


def connect_catalog(
    base_url: str, *, token: Callable[[], str] | None, delimiter: str = CATALOG_DELIMITER, headers: Mapping[str, str] | None = None
) -> LanceNamespace:
    """The stock REST namespace for one caller: ``token`` answers the bearer every request carries, asked per request.

    One per caller rather than one shared: the bearer names the caller, and a shared client would answer the next caller
    under the previous one's identity. ``token`` is asked before each operation (:class:`CallContext`), so a client kept
    across requests presents a token that has not lapsed: measured 2026-11-14 on pylance 13.0.0 against a socket, each
    call carries the ``Authorization`` the provider answered for it, over a static ``header.Authorization`` too.
    ``headers`` are the request's static context headers (`lance_docs/ns_catalog/catalog/rest/index.md` § Context Header
    Mapping). Measured 2026-11-02, a namespace and its describe cost 3.8 ms, and 200 of them left the process's thread
    count where it was.
    """
    properties = {"uri": base_url, "delimiter": delimiter} | {f"header.{name}": value for name, value in (headers or {}).items()}
    return RestNamespace(context_provider=CallContext(token), **properties)


class CallContext(DynamicContextProvider):
    """The headers of the call being made, asked for before every namespace operation: the caller's bearer and the trace.

    Per call, not per client: a client outlives the request that built it (the registry caches it per caller), so a
    bearer or a ``traceparent`` fixed at construction would outlive the token's expiry and put every later call in the
    first request's trace. pylance's ``RestNamespace`` asks its context provider before each operation and sends its
    ``headers.``-prefixed keys as HTTP headers (pylance 13.0.0, ``lance/namespace.py`` ``DynamicContextProvider``); the
    SDK's client is Rust, which no Python instrumentor reaches, so the trace context travels here too.
    """

    def __init__(self, token: Callable[[], str] | None) -> None:
        self._token = token

    def provide_context(self, info: dict[str, str]) -> dict[str, str]:
        carrier: dict[str, str] = {}
        propagate.inject(carrier)
        if self._token is not None:
            carrier["Authorization"] = f"Bearer {self._token()}"
        return {f"headers.{name}": value for name, value in carrier.items()}


class OpeningNamespace(LanceNamespace):
    """A caller's client of a lakehouse as one open of one table is made and read through it, and what the catalog said of the
    table as it was opened.

    Lance keeps a table's live store under the client's id and the table's, and gives it to the next open that names the same
    ones, whatever that open was vended (measured on pylance 15.0.0 against a store that tells keys apart: a second open's
    reads were signed with the first's key, and once that lapsed Lance asked the FIRST client for another, which failed where
    its token was dead). In a session that callers share, an open that names itself as another does is therefore served on
    another's credential, so each names itself by a random id of its own: no open reads on a credential vended to any other,
    not even the same person's older one. The id is in Lance's errors, so it says nothing of whom it is for.

    It has the calls an open of a table and its versions makes, and no other.
    """

    def __init__(self, client: LanceNamespace) -> None:
        self._client = client
        self._id = uuid.uuid4().hex
        #: The catalog's answer the table was last opened on, or its credential renewed.
        self.described: DescribeTableResponse | None = None

    def namespace_id(self) -> str:
        return f"open {self._id}"

    def describe_table(self, request: DescribeTableRequest) -> DescribeTableResponse:
        """Asked for the credential by name. Lance leaves it to the catalog, and a lakehouse then answers a caller who may see
        the table and not read it with none at all, which only the store would refuse: and what other callers read is in the
        session's caches, where no store is asked."""
        asked = as_request(DescribeTableRequest, request)
        self.described = self._client.describe_table(asked.model_copy(update={"vend_credentials": True}))
        return self.described

    def list_table_versions(self, request: ListTableVersionsRequest) -> ListTableVersionsResponse:
        return self._client.list_table_versions(as_request(ListTableVersionsRequest, request))

    def describe_table_version(self, request: DescribeTableVersionRequest) -> DescribeTableVersionResponse:
        return self._client.describe_table_version(as_request(DescribeTableVersionRequest, request))


@contextmanager
def translate_catalog_errors() -> Generator[None]:
    """Map the SDK's typed spec errors onto the workbench's DomainError hierarchy, so a catalog refusal renders as a
    problem+json instead of an opaque 500.

    A refusal keeps the catalog's own detail, which its handlers redact. Anything else is logged and answered with a stable
    sentence, since its responder may be an ingress or a sidecar rather than the catalog.
    """
    try:
        yield
    except LanceNamespaceError as exc:
        raise _translated(exc) from exc


def _translated(exc: LanceNamespaceError) -> DomainError:
    """The workbench error that carries the catalog's ``exc``."""
    mapped = _BY_CODE.get(exc.code)
    if mapped is None:
        log.exception("catalog_unavailable", extra={"code": int(exc.code)})
        return ServiceUnavailableError("the catalog is unavailable")
    error, sentence = mapped
    return error(f"{sentence}: {exc}")


class CallTimeoutError(ServiceUnavailableError):
    """A call its caller stopped waiting for: it may still be running, and may still apply."""


def bounded[T](call: Callable[[], T], *, timeout: float | None = None, who: str = "the catalog") -> T:
    """``call`` on :data:`_CALLS`, its caller waiting ``timeout`` (:data:`CALL_TIMEOUT_S`) at most, and told that ``who`` did
    not answer.

    The call runs in a copy of the caller's context, so what it reads of the caller's context variables (the current
    span, which :class:`CallContext` sends on) is the caller's, not the pool thread's.
    """
    return answer_of(begun(call), timeout=timeout, who=who)


def begun[T](call: Callable[[], T]) -> Future[T]:
    """``call`` under way on :data:`_CALLS`, for a caller with something else to ask meanwhile (:func:`answer_of`)."""
    context = contextvars.copy_context()
    return _CALLS.submit(lambda: context.run(call))


def answer_of[T](future: Future[T], *, timeout: float | None = None, who: str = "the catalog") -> T:
    """What a call :func:`begun` answers, waited for ``timeout`` (:data:`CALL_TIMEOUT_S`) from now at most, of ``who``."""
    timeout = CALL_TIMEOUT_S if timeout is None else timeout
    try:
        return future.result(timeout=timeout)
    except TimeoutError as exc:
        raise CallTimeoutError(f"{who} did not answer within {timeout:.0f} s") from exc


class CommitOutcomeUnknownError(DomainError):
    """A write whose outcome its answer does not tell: it may have applied, or may still apply.

    pylance reports as code 18 (`InternalError`) a 500 from the catalog, which Sjöbod answers for a commit it cannot prove
    rolled back, and as much as a gateway's 502 or 504 and a connection reset after the request was sent; a call the
    caller stopped waiting for (:class:`CallTimeoutError`) is the same. Such a write is sent again only as the same
    request under the same ``Idempotency-Key``, which the catalog answers with the first request's response where that
    one landed (`docs/sjobod/catalog-openapi.json`, the keyed doors).
    """

    title = "Commit Outcome Unknown"


class KeyInFlightError(ConflictError):
    """The catalog answered a keyed write 409 code 14 (`ConcurrentModification`): an earlier request under the same key
    has not finished, or the catalog still settles what one cut short left, which it takes over after 15
    minutes (Sjöbod `services/request_lease.py` at `c9ccb8bc0`). The same
    request is sent again under the same key once it has waited: the catalog answers it from the first attempt's outcome,
    or runs it. The code also says that an outcome cannot be known (the name is another object now), which only its words
    tell apart and no wait changes, so whoever waits stops at a bound."""


class NamespaceExistsError(ConflictError):
    """The catalog answered a namespace's create that the namespace exists (code 2, `NamespaceAlreadyExists`): the one
    answer that means so, never code 14 (:class:`KeyInFlightError`)."""


def create_namespace(namespace: LanceNamespace, request: CreateNamespaceRequest) -> None:
    """A namespace's create through its door, a keyed write like the table's (:func:`_committed`).

    Raises:
        NamespaceExistsError: The namespace exists.
        KeyInFlightError: An earlier request under the key has not finished, or how it ended cannot be known.
        CommitOutcomeUnknownError: The answer was code 18, or none came in time.
    """
    _committed("namespace's create", lambda: namespace.create_namespace(request))


class NamespaceCatalogWriteTransport:
    """The catalog's write doors for one table, through the stock SDK: its create and its insert.

    Each write is the namespace client's own request, so the context headers it carries (the run, the person it is for,
    the ``Idempotency-Key`` that makes a resend of the same bytes safe) are the client's: build one per write.
    """

    def __init__(self, namespace: LanceNamespace, table_id: list[str]) -> None:
        self._namespace = namespace
        self._id = list(table_id)

    def create(self, data: bytes, *, mode: str) -> int | None:
        """Create the table from an Arrow IPC stream body, answering the version the catalog committed.

        ``mode="exist_ok"`` keeps a table that already exists and answers its version.

        Raises:
            CommitOutcomeUnknownError: The answer was code 18, or none came in time, so the create may have applied.
        """
        request = CreateTableRequest(id=self._id, mode=mode)
        return _committed("create", lambda: self._namespace.create_table(request, data)).version

    def insert(self, data: bytes) -> int | None:
        """Append an Arrow IPC stream body's rows to the table, answering the version the catalog committed.

        Raises:
            CommitOutcomeUnknownError: The answer was code 18, or none came in time, so the insert may have applied.
        """
        request = InsertIntoTableRequest(id=self._id)
        return _committed("insert", lambda: self._namespace.insert_into_table(request, data)).version


def _committed[T](what: str, call: Callable[[], T]) -> T:
    """``call``, a write, bounded; an answer that does not say whether it applied is :class:`CommitOutcomeUnknownError`."""
    try:
        return bounded(call, timeout=WRITE_TIMEOUT_S)
    except CallTimeoutError as exc:
        raise CommitOutcomeUnknownError(f"the {what}'s outcome is unknown: {exc}") from exc
    except LanceNamespaceError as exc:
        if exc.code == ErrorCode.INTERNAL:
            raise CommitOutcomeUnknownError(f"the {what}'s outcome is unknown: the catalog could not say whether its commit applied") from exc
        if exc.code == ErrorCode.CONCURRENT_MODIFICATION:
            raise KeyInFlightError(f"the {what} met an earlier request under its key: {exc}") from exc
        if exc.code == ErrorCode.NAMESPACE_ALREADY_EXISTS:
            raise NamespaceExistsError(f"the {what} found it exists: {exc}") from exc
        raise _translated(exc) from exc
