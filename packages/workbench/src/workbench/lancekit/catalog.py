"""A client's side of the catalog's doors, on the stock Lance Namespace SDK.

A client reaches the catalog through pylance's ``RestNamespace`` (what ``lance_namespace.connect("rest", ...)`` builds): the
Python SDK `lance_docs/ns_catalog/namespace/index.md` names for engines and frameworks; locally and in the offline suite
the same doors answer from lance-namespace's stock ``dir`` catalog (`workbench.sources`). It depends on a lakehouse
only through that spec.

A table is read by opening it through the namespace (:mod:`workbench.lancekit.registry`). The one write a client
makes, a publish's create, goes through the catalog's door, :class:`NamespaceCatalogWriteTransport`, so the catalog
governs it (its authorization, its run rule and its announcement on lineage). Every error the SDK raises is one of the spec's
typed errors, and :func:`translate_catalog_errors` maps its code onto the workbench's DomainError hierarchy.

pylance 13.0.0's ``RestNamespace`` bounds no call (measured 2026-11-02): a catalog that accepts a connection and never
answers held a call past 45 s, with no setting and under every timeout key tried, and the REST page documents only
``uri``, ``delimiter`` and the ``header.*`` properties. So each call runs on :data:`_CALLS`, a small pool of its own (:func:`bounded`),
and its caller waits :data:`CALL_TIMEOUT_S` at most: a hung catalog costs a caller a 503, and holds at most the pool's
threads until it answers.
"""

from __future__ import annotations

import contextvars
import logging
from collections.abc import Callable, Generator, Mapping
from concurrent.futures import Future, ThreadPoolExecutor
from contextlib import contextmanager
from typing import TYPE_CHECKING, Final

from lance.namespace import DynamicContextProvider, RestNamespace
from lance_namespace import (
    CreateTableRequest,
    DescribeTableRequest,
    ErrorCode,
    LanceNamespaceError,
)
from opentelemetry import propagate

from workbench.exceptions import ConflictError, DomainError, ForbiddenError, NotFoundError, ServiceUnavailableError, UnauthorizedError, ValidationError
from workbench.naming import CATALOG_DELIMITER


if TYPE_CHECKING:
    from lance_namespace import LanceNamespace


log = logging.getLogger(__name__)

#: How long a caller waits on one catalog call, the bound the spec's generated client was given per request.
CALL_TIMEOUT_S: Final = 30.0
#: The threads catalog calls run on. Bounded so a catalog that holds its connections open holds at most these: further
#: calls wait in the queue and their callers time out, rather than each taking a thread of its own.
_CALLS: Final = ThreadPoolExecutor(max_workers=16, thread_name_prefix="catalog-call")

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
        del info
        carrier: dict[str, str] = {}
        propagate.inject(carrier)
        if self._token is not None:
            carrier["Authorization"] = f"Bearer {self._token()}"
        return {f"headers.{name}": value for name, value in carrier.items()}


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
    """A catalog call its caller stopped waiting for: the call may still be running, and may still apply."""


def bounded[T](call: Callable[[], T]) -> T:
    """``call`` on :data:`_CALLS`, its caller waiting :data:`CALL_TIMEOUT_S` at most.

    The call runs in a copy of the caller's context, so what it reads of the caller's context variables (the current
    span, which :class:`TraceContext` sends on) is the caller's, not the pool thread's.
    """
    context = contextvars.copy_context()
    future: Future[T] = _CALLS.submit(lambda: context.run(call))
    try:
        return future.result(timeout=CALL_TIMEOUT_S)
    except TimeoutError as exc:
        raise CallTimeoutError(f"the catalog did not answer within {CALL_TIMEOUT_S:.0f} s") from exc


class CommitOutcomeUnknownError(DomainError):
    """A write whose outcome its answer does not tell: it may have applied, or may still apply.

    pylance reports as code 18 (`InternalError`) a 500 from the catalog, which rask answers for a commit it cannot prove
    rolled back, and as much as a gateway's 502 or 504 and a connection reset after the request was sent; a call the
    caller stopped waiting for (:class:`CallTimeoutError`) is the same. Such a write is never sent again blindly: the
    object is read back first.
    """

    title = "Commit Outcome Unknown"


class NamespaceCatalogWriteTransport:
    """The catalog's create door for one table, through the stock SDK."""

    def __init__(self, namespace: LanceNamespace, table_id: list[str]) -> None:
        self._namespace = namespace
        self._id = list(table_id)

    @property
    def namespace(self) -> LanceNamespace:
        """The namespace client the doors are reached through, with the identity and context headers it carries."""
        return self._namespace

    def create(self, data: bytes, *, mode: str, properties: Mapping[str, str]) -> int | None:
        """Create the table from an Arrow IPC stream body, answering the version the catalog committed.

        ``mode="exist_ok"`` keeps a table that already exists and answers its version, which is what makes a replayed create
        safe. ``properties`` reach the catalog as the spec's JSON-encoded query parameter.

        Raises:
            CommitOutcomeUnknownError: The answer was code 18, or none came in time, so the create may have applied: read
                the table back (:meth:`version`) before sending it again.
        """
        request = CreateTableRequest(id=self._id, mode=mode, properties=dict(properties))
        try:
            response = bounded(lambda: self._namespace.create_table(request, data))
        except CallTimeoutError as exc:
            raise CommitOutcomeUnknownError(f"the create's outcome is unknown: {exc}") from exc
        except LanceNamespaceError as exc:
            if exc.code == ErrorCode.INTERNAL:
                raise CommitOutcomeUnknownError("the create's outcome is unknown: the catalog could not say whether its commit applied") from exc
            raise _translated(exc) from exc
        return response.version

    def version(self) -> int | None:
        """The version of the table as the catalog holds it now, or ``None`` when it holds none by this id."""
        try:
            with translate_catalog_errors():
                described = bounded(lambda: self._namespace.describe_table(DescribeTableRequest(id=self._id, vend_credentials=False)))
        except NotFoundError:
            return None
        return described.version
