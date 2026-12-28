"""The lakehouse side of the publish saga — the concrete :class:`~annotator.projects.saga.Publisher`.

Posts through the catalog's REST API over the stock Lance Namespace SDK (`workbench.lancekit.catalog`) — **the annotator
never writes Lance directly** (§7.1): the catalog is what places the new table in its namespace's authorization graph
and records every commit's run on lineage.

Every write carries an ``Idempotency-Key`` (`docs/sjobod/catalog-openapi.json`, the keyed doors: the namespace's create,
the table's create and its insert). A resend of the same bytes under the key is answered with the first request's
answer and commits nothing; another body under it is refused (code 13). So a write whose answer did not say whether it
applied (a 503, code 18, none in time) is sent again exactly as it was, at most :data:`WRITE_ATTEMPTS` times in all: the
catalog either answers the commit that landed or makes it now. The table's create also posts ``mode=exist_ok``, which
keeps a table this publish already made.

A refusal is the catalog's final answer about a write and is never sent again: the run fails with the catalog's reason.
These doors commit in the catalog, so its refusal reaches the client as the spec's typed error (400 code 13 as
``ValidationError``), never as pylance's "Commit result for version N is unknown", which pylance 15.0.0 raises for a
commit a stock client makes itself at ``version/create`` (measured 2026-12-03 against the stand-in lakehouse: a refused
insert is the catalog's refusal, sent once).

The publish tags nothing. A tag in the lakehouse is a publication pointer, created and moved by an owner or a publisher,
and the workbench's identity is neither: a service is never made the owner of what it creates, and its grant is writer
on the publish warehouse. The version the last batch committed, which the project records, is the publish's reference.

**The saga publishes as the annotator's own identity**: its pod's projected ServiceAccount token for the lakehouse's
audience, read at each call, after the annotator's own `can_publish` check passed. The lakehouse decides whether that
identity (`kubernetes~system:serviceaccount:<ns>:<sa>`) may write the target, and ``x-lance-originator`` names the person the publish
is for, so the commit's run names them. The saga outlives the person's request, so it never acts on their token.

:class:`PublishRunner` drives the saga: the `publish` door hands it the project once the transition commits, and each
replica's re-drive claims any publishing project whose run stopped. A run holds a lease on its project's row, so one
run at a time drives a publish across every replica.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import random
import socket
import uuid
from collections.abc import Awaitable, Callable, Coroutine
from typing import TYPE_CHECKING, Any, Final
from urllib.parse import quote

import httpx
import lance
import lance_namespace
from lance_namespace import CreateNamespaceRequest, DescribeNamespaceRequest, LanceNamespace
from opentelemetry.trace import Span

from annotator.core.config import get_annotator_settings
from annotator.projects.models import PublishFence, PublishFenced
from annotator.projects.publish import PublishRefusal
from annotator.projects.run_ends import PUBLISHES, RunEnd, counted
from annotator.projects.saga import LostLease, Publisher, PublishOutcome, PublishRun, VersionProvenance, not_taken, run_publish
from workbench import signals
from workbench.deadline import request_within
from workbench.exceptions import ForbiddenError, NotFoundError, ServiceUnavailableError
from workbench.governed.token_exchange import ServiceToken
from workbench.lancekit.catalog import (
    CALL_TIMEOUT_S,
    CommitOutcomeUnknownError,
    KeyInFlightError,
    NamespaceCatalogWriteTransport,
    NamespaceExistsError,
    bounded,
    connect_catalog,
    create_namespace,
    translate_catalog_errors,
)
from workbench.naming import CATALOG_DELIMITER
from workbench.sources import SOURCE_SEPARATOR


if TYPE_CHECKING:
    from annotator.state.store import AnnotatorStore


logger = logging.getLogger(__name__)

#: The catalog Context headers that name a write's run and its inputs (`docs/sjobod/WRITE-GOVERNANCE.md`,
#: `docs/sjobod/COMMIT-EVENTS.md`): the run is the commit's OpenLineage parent, a UUID run id with its job's namespace and
#: name, all three or none.
RUN_ID_HEADER = "x-sjobod-run-id"
JOB_NAMESPACE_HEADER = "x-sjobod-job-namespace"
JOB_HEADER = "x-sjobod-job"
INPUTS_HEADER = "x-sjobod-inputs"
#: The header a keyed write door reads its key from.
IDEMPOTENCY_KEY_HEADER = "Idempotency-Key"
#: The namespace property under which the catalog requires every data write beneath to name its run and inputs.
REQUIRES_RUN_PROPERTY = "sjobod.requires_run"
#: The job a publish is a run of.
PUBLISH_JOB = ("annotator", "annotate.publish")
#: The whole of one call to a table's management door (its provenance, what the workbench may do on an input), from
#: its connect to its answer's last byte (`workbench.deadline.request_within`): a catalog trickling its answer is cut
#: here like one that does not answer.
MANAGEMENT_DEADLINE_S: Final = CALL_TIMEOUT_S
#: What the lakehouse names the permission to read a table's rows (`docs/sjobod/catalog-openapi.json`, MyPermissionsResponse).
CAN_READ_DATA: Final = "can_read_data"

#: Attempts at one write before it fails the saga run. A dropped connection or an unanswered call is sent again here
#: rather than failing the publish, and sending it again is safe by construction: the same bytes under the same key
#: (module docstring). pylance's REST client retries nothing itself (measured 2026-11-02 on 13.0.0: one attempt against a
#: reset connection, then an error; on 15.0.0 a 503 is one attempt, `test_catalog_publisher.py`).
WRITE_ATTEMPTS = 5
#: The pause before the second attempt, doubled before each later one: 15 s in all, past the 5 s the lakehouse asks a
#: refused write to wait (`Retry-After`) while the pods that write its rows are replaced.
WRITE_BACKOFF_S = 1.0
#: Extends the run's publish lease, raising `LostLease` once the run holds none.
type Renew = Callable[[], Awaitable[None]]
#: Told once a write, when the catalog first answers that an earlier request under its key has not finished.
type Waiting = Callable[[], Awaitable[None]]
#: The waits before each resend of a write the catalog answered 409 code 14, an earlier request under its key not
#: finished. pylance's error carries no response headers, so no `Retry-After` can be read (and Sjöbod's problem mapping sets
#: one on a 503 only: `lakehouse/problems/ns_errors.py` at `a4b14703c`); together, 1,275 s, these outlast the 15 minutes
#: after which Sjöbod takes over what a cut-short request left (`services/request_lease.py` `LEASE` at `c9ccb8bc0`), when a
#: resend is answered from the commit the first attempt made, or runs. They end there because the same code also says that
#: an outcome cannot be known, which no wait changes: what stands in the lakehouse is read then. None is longer than 160 s,
#: so that each fits the run's lease (`publish_lease_seconds`, 240 s at the least), and one write has them once however its
#: answers alternate, so that it ends within the hour its key outlives its trust (`AnnotatorSettings.key_trusted_seconds`).
IN_FLIGHT_WAITS_S: tuple[float, ...] = (5.0, 10.0, 20.0, 40.0, 80.0, *(160.0,) * 7)


class CatalogPublisher:
    """`saga.Publisher` over the catalog's REST API, through the stock Lance Namespace SDK.

    Each call is a blocking SDK call, so it runs in a worker thread; a namespace client is built per call, carrying that
    call's bearer and context headers."""

    def __init__(
        self,
        base_url: str,
        *,
        source: str,
        delimiter: str = CATALOG_DELIMITER,
        token: Callable[[], str] | None = None,
        originator: str | None = None,
        session: lance.Session,
        sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
    ) -> None:
        self._source = source
        #: What passes the waits between two sends of one write.
        self._sleep = sleep
        #: The session its read-back opens on: one of the annotator's own the pod's memory budget counts
        #: (`AnnotatorSettings.reserved_memory`).
        self._session = session
        self._base_url = base_url
        self._delimiter = delimiter
        self._token = token
        self._originator = originator

    @property
    def lakehouse(self) -> str:
        return self._source

    def _in_lakehouse(self, table: str) -> list[str]:
        """A captured input's lakehouse id: its qualified name (``<source>~<id>``, `workbench.sources`) without the source;
        the saga passes only the lakehouse's own tables as inputs (`annotator.projects.publish.publish_inputs`).

        Raises:
            PublishRefusal: The input names another source.
        """
        source, separator, identifier = table.partition(SOURCE_SEPARATOR)
        if not separator or source != self._source:
            raise PublishRefusal(f"input {table!r} is not a table of the lakehouse {self._source!r}")
        return identifier.split(self._delimiter)

    def _headers(self) -> dict[str, str]:
        """This call's static headers: the person the publish is for.

        The token is the workbench's own credential and the catalog authors every resulting event as that identity, so
        the originator is the only place the person survives. It authorizes nothing, which is why it may ride beside a
        service's token.
        """
        return {"x-lance-originator": self._originator} if self._originator else {}

    def _client(self, headers: dict[str, str] | None = None) -> LanceNamespace:
        return connect_catalog(self._base_url, token=self._token, delimiter=self._delimiter, headers={**self._headers(), **(headers or {})})

    async def create_namespace(self, namespace: str, *, key: str, renew: Renew | None = None, waiting: Waiting | None = None) -> None:
        """Create ``namespace`` with ``ExistOk`` under ``key``, declaring no property; one the catalog answers exists
        (code 2, and only that) is success too, as a catalog may answer an ``ExistOk`` create of an existing namespace
        (lance-namespace's ``dir`` on pylance 13.0.0, measured 2026-11-30; on 15.0.0 it answers the create, measured
        2026-12-03). One still held by an earlier request's key after every wait is looked for.

        Raises:
            CannotGoOn: The catalog did not take the create after every wait, and the namespace does not exist.
        """
        client = self._client({IDEMPOTENCY_KEY_HEADER: key})
        request = CreateNamespaceRequest(id=namespace.split(self._delimiter), mode="ExistOk")
        try:
            await _sent_again(f"the namespace {namespace}'s create", lambda: _create_namespace(client, request), renew, waiting, self._sleep)
        except KeyInFlightError as exc:
            if not await asyncio.to_thread(_exists, self._client(), namespace.split(self._delimiter)):
                raise not_taken(f"the namespace {namespace}", exc) from exc
            logger.info("the create of namespace %s was never answered, and it exists: the publish goes on", namespace)

    async def write_batch(
        self, table_id: str, body: bytes, *, create: bool, key: str, run: PublishRun, renew: Renew | None = None, waiting: Waiting | None = None
    ) -> int:
        """Write one batch under ``key``: the table's create (``exist_ok``) or an insert. Answers its version."""
        headers = {IDEMPOTENCY_KEY_HEADER: key, RUN_ID_HEADER: run.run_id, JOB_NAMESPACE_HEADER: PUBLISH_JOB[0], JOB_HEADER: PUBLISH_JOB[1]}
        if run.inputs:
            headers[INPUTS_HEADER] = json.dumps([{"table": self._in_lakehouse(table), "version": version} for table, version in run.inputs])
        door = NamespaceCatalogWriteTransport(self._client(headers), table_id.split(self._delimiter))
        what = f"the create of {table_id}" if create else f"an insert into {table_id}"

        def write() -> int | None:
            return door.create(body, mode="exist_ok") if create else door.insert(body)

        version = await _sent_again(what, write, renew, waiting, self._sleep)
        if version is None:
            raise CommitOutcomeUnknownError(f"{what} was answered with no version, so what it committed is unknown")
        return version

    async def table_rows(self, table_id: str) -> tuple[int, int] | None:
        """The table's latest version and how many rows it holds, read with stock pylance through the catalog as the
        workbench, on the credential it vends; None when the catalog holds no table at ``table_id``."""
        return await asyncio.to_thread(self._table_rows, table_id)

    def _table_rows(self, table_id: str) -> tuple[int, int] | None:
        client = self._client()
        try:
            dataset = bounded(lambda: lance.dataset(namespace_client=client, table_id=table_id.split(self._delimiter), session=self._session))  # noqa: TID251 - publish's read-back, outside WB-157
        except lance_namespace.TableNotFoundError:
            return None
        return dataset.version, bounded(dataset.count_rows)

    async def requires_run(self, namespace: str) -> bool:
        """Whether any namespace on ``namespace``'s path, the warehouse first, declares the run rule, read as the catalog
        reads it (`docs/sjobod/WRITE-GOVERNANCE.md`): ``sjobod.requires_run = "true"`` among its properties. A namespace that
        does not exist declares nothing.

        Raises:
            PublishRefusal: The catalog refused to describe a namespace on the path, so whether the target requires a run
                cannot be told; the publish is refused rather than guessed.
        """
        path = namespace.split(self._delimiter)
        return await asyncio.to_thread(_declares_run_rule, self._client(), path, self._delimiter)

    async def unreadable(self, tables: list[str]) -> list[str]:
        """Of ``tables``, those the workbench's identity may not read, asked at the lakehouse's own door as that identity:
        ``POST /management/v1/table/{id}/access/my-permissions`` (`docs/sjobod/catalog-openapi.json`). A table it will not
        even describe to the workbench (401, 403, 404) is one it may not read.

        Raises:
            ServiceUnavailableError: The lakehouse did not answer, so whether it would take the inputs cannot be told.
        """
        return await asyncio.to_thread(self._unreadable, tables)

    def _unreadable(self, tables: list[str]) -> list[str]:
        refused: list[str] = []
        with httpx.Client(follow_redirects=False) as http:
            for table in tables:
                answer = self._management(http, "post", self._in_lakehouse(table), "access/my-permissions", {})
                if answer.status_code in (401, 403, 404) or answer.json().get("permissions", {}).get(CAN_READ_DATA) is not True:
                    refused.append(table)
        return refused

    async def provenance(self, table_id: str, version: int) -> VersionProvenance | None:
        """``GET /management/v1/table/{id}/provenance?version=`` as the workbench (`docs/sjobod/catalog-openapi.json`,
        VersionProvenance): None where the lakehouse recorded no commit of that version (404)."""
        return await asyncio.to_thread(self._provenance, table_id, version)

    def _provenance(self, table_id: str, version: int) -> VersionProvenance | None:
        with httpx.Client(follow_redirects=False) as http:
            answer = self._management(http, "get", table_id.split(self._delimiter), "provenance", {"version": str(version)})
        if answer.status_code == 404:
            return None
        body = answer.json()
        return VersionProvenance(
            version=body["version"],
            run_id=body.get("run_id"),
            inputs=sorted(f"{self._source}{SOURCE_SEPARATOR}{entry['name']}" for entry in body.get("inputs", [])),
            complete=body.get("complete", True),
        )

    def _management(self, http: httpx.Client, method: str, table_id: list[str], door: str, params: dict[str, str]) -> httpx.Response:
        """One call to a table's management door as the workbench, its id written with the catalog's delimiter.

        Raises:
            ServiceUnavailableError: No answer, or one other than 200 and the refusals 401, 403 and 404.
        """
        identifier = quote(self._delimiter.join(table_id), safe="")
        headers = {**self._headers(), **({"Authorization": f"Bearer {self._token()}"} if self._token is not None else {})}
        url = f"{self._base_url.rstrip('/')}/management/v1/table/{identifier}/{door}"
        try:
            answer = request_within(http, method.upper(), url, seconds=MANAGEMENT_DEADLINE_S, params={"delimiter": self._delimiter, **params}, headers=headers)
        except httpx.HTTPError as exc:
            raise ServiceUnavailableError(f"the lakehouse did not answer at {door}") from exc
        if answer.status_code not in (200, 401, 403, 404):
            raise ServiceUnavailableError(f"the lakehouse answered {answer.status_code} at {door} of {self._delimiter.join(table_id)}")
        return answer


def _create_namespace(client: LanceNamespace, request: CreateNamespaceRequest) -> None:
    try:
        create_namespace(client, request)
    except NamespaceExistsError:
        logger.info("namespace %s exists already", request.id)


def _exists(client: LanceNamespace, path: list[str]) -> bool:
    try:
        with translate_catalog_errors():
            bounded(lambda: client.describe_namespace(DescribeNamespaceRequest(id=path)))
    except NotFoundError:
        return False
    return True


def _declares_run_rule(client: LanceNamespace, path: list[str], delimiter: str) -> bool:
    for depth in range(1, len(path) + 1):
        try:
            with translate_catalog_errors():
                described = bounded(lambda depth=depth: client.describe_namespace(DescribeNamespaceRequest(id=path[:depth])))
        except NotFoundError:
            continue
        except ForbiddenError as exc:
            namespace = delimiter.join(path[:depth])
            raise PublishRefusal(
                f"the catalog does not let the workbench read namespace {namespace}, so whether a publish into it must name its run "
                "cannot be told: grant the workbench's client a role on the publish target"
            ) from exc
        if (described.properties or {}).get(REQUIRES_RUN_PROPERTY) == "true":
            return True
    return False


async def _sent_again[T](what: str, write: Callable[[], T], renew: Renew | None, waiting: Waiting | None, sleep: Callable[[float], Awaitable[None]]) -> T:
    """``write`` (a blocking call, run off the loop), sent again as it was, the same bytes under the same key, after an
    answer that did not say whether it applied, until :data:`WRITE_ATTEMPTS` are spent; and after a 409 code 14 (an
    earlier request under the key not finished) once the next of :data:`IN_FLIGHT_WAITS_S` has passed, ``waiting`` told
    before the first of them.

    ``renew`` extends the run's publish lease before every send and every wait, and raises `LostLease` once the run holds
    none, so no send or wait outlasts the lease: the longest stretch between two renewals is one send
    (`WRITE_TIMEOUT_S`) or one wait (the longest of :data:`IN_FLIGHT_WAITS_S`).

    Raises:
        CommitOutcomeUnknownError: The last attempt's outcome is unknown.
        ServiceUnavailableError: The last attempt was refused 503.
        KeyInFlightError: The key was still held by an unfinished request after every wait.
    """
    attempt = 1
    waits = iter(IN_FLIGHT_WAITS_S)
    told = False
    while True:
        if renew is not None:
            await renew()
        try:
            return await asyncio.to_thread(write)
        except KeyInFlightError as exc:
            wait = next(waits, None)
            if wait is None:
                raise
            if waiting is not None and not told:
                told = True
                await waiting()
            logger.warning("%s met an earlier request under its key that has not finished; sending it again in %.0f s", what, wait, exc_info=exc)
        except (CommitOutcomeUnknownError, ServiceUnavailableError) as exc:
            if attempt == WRITE_ATTEMPTS:
                raise
            wait = WRITE_BACKOFF_S * 2 ** (attempt - 1)
            logger.warning("%s met '%s' (attempt %d of %d); sending it again under its key", what, exc, attempt, WRITE_ATTEMPTS)
            attempt += 1
        if renew is not None:
            await renew()
        await sleep(wait)


# --------------------------------------------------------------------------------------------------
# The runner
# --------------------------------------------------------------------------------------------------


#: Makes the publisher a run posts through, for the person the publish is for; `None` when there is no catalog to post to.
type PublisherFactory = Callable[[str], Publisher | None]


class PublishRunner:
    """Drives publishes in this process, each under a lease on its project's row (`AnnotatorStore.claim_publish`).

    A run starts when the publish door's transition commits (`spawn`), or when this replica's re-drive (`start`, every
    `redrive_seconds` with jitter) finds a publishing project whose lease is absent or expired: one whose run finished
    without ending the publish, was cancelled at a shutdown, or died with its process. A run renews its lease between
    the saga's steps and releases it when it ends, and holds no connection between store calls. At most `concurrency`
    runs go at once in one replica; a publish beyond that waits for the next sweep, here or in another replica.

    A run's lease is renewed by a heartbeat every third of the lease for as long as the run lasts, whatever step it is in
    (building a plan, encoding a batch, a write and its waits), besides the renewal before each step, send and wait; so a
    live process never loses its lease to a slow step. Two runs of one publish overlap only when a process stops
    renewing (frozen, or cut off from the database): every write of the stale one is then fenced out
    (`annotator.projects.models.PublishFence`), and each write's key makes the overlap safe in the lakehouse.
    """

    def __init__(
        self,
        store: AnnotatorStore,
        own: ServiceToken | None,
        *,
        lease_seconds: int,
        redrive_seconds: float,
        concurrency: int,
        publisher_for: PublisherFactory | None = None,
        heartbeat_seconds: float | None = None,
    ) -> None:
        self._store = store
        self._own = own
        self._lease_seconds = lease_seconds
        #: How often a run's heartbeat renews its lease: a third of the lease unless named.
        self._heartbeat_seconds = heartbeat_seconds if heartbeat_seconds is not None else lease_seconds / 3
        self._redrive_seconds = redrive_seconds
        self._concurrency = concurrency
        self._publisher_for = publisher_for or self._catalog_publisher
        #: The name this process's runs claim leases under.
        self.owner = f"{socket.gethostname()}:{os.getpid()}:{uuid.uuid4().hex[:8]}"
        #: The runs in flight, by project: strong references (the event loop holds only a weak one) and the count the
        #: concurrency bound reads.
        self._runs: dict[str, asyncio.Task[None]] = {}
        #: Slots a sweep has promised to the runs it is claiming.
        self._reserved = 0
        self._loop_task: asyncio.Task[None] | None = None

    def start(self) -> None:
        """Start this replica's re-drive: it sweeps at once, then every `redrive_seconds` with jitter."""
        self._loop_task = asyncio.get_running_loop().create_task(self._redrive())

    async def close(self) -> None:
        """Stop the re-drive, cancel the runs in flight and wait for them. Each releases its lease on the way out, so
        another replica claims its publish at its next sweep."""
        tasks = [*self._runs.values(), *([self._loop_task] if self._loop_task else [])]
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)

    @property
    def driving(self) -> frozenset[str]:
        """The projects this replica has a run of in flight."""
        return frozenset(self._runs)

    async def idle(self) -> None:
        """Wait for the runs in flight to end, each having given its lease up: the ones tracked when this is called and
        any tracked while it waits. A sweep that is still claiming when the last of them ends may start a run after
        this returns."""
        while self._runs:
            await asyncio.gather(*self._runs.values(), return_exceptions=True)

    def spawn(self, project_id: str) -> asyncio.Task[None] | None:
        """Start a run for the project the door just moved to `publishing`, if this replica has room; otherwise, or
        when another run holds its lease, the publish is left to a sweep."""
        if project_id in self._runs or self._busy() >= self._concurrency:
            return None
        return self._track(project_id, self._claim_and_drive(project_id))

    async def sweep(self) -> list[str]:
        """Claim and start runs for the publishing projects no live run holds, up to this replica's free room."""
        free = self._concurrency - self._busy()
        if free <= 0:
            return []
        self._reserved += free
        try:
            with signals.polled(signals.Poll.PUBLISH_SWEEP):
                claimed = await self._store.claim_publish(self.owner, self._lease_seconds, limit=free, holding=list(self._runs))
        finally:
            self._reserved -= free
        for project_id in claimed:
            if project_id not in self._runs:
                self._track(project_id, self._drive(project_id))
        return claimed

    def _busy(self) -> int:
        return len(self._runs) + self._reserved

    def _track(self, project_id: str, run: Coroutine[Any, Any, None]) -> asyncio.Task[None]:
        task = asyncio.get_running_loop().create_task(run)
        self._runs[project_id] = task
        task.add_done_callback(lambda _done: self._runs.pop(project_id, None))
        return task

    async def _redrive(self) -> None:
        while True:
            try:
                await self.sweep()
            except Exception:
                logger.exception("the publish re-drive could not sweep; it tries again at its next tick")
            await asyncio.sleep(self._redrive_seconds * random.uniform(0.8, 1.2))  # noqa: S311 - jitter, not secrecy

    async def _claim_and_drive(self, project_id: str) -> None:
        if not await self._store.claim_publish(self.owner, self._lease_seconds, project_id=project_id):
            logger.debug("a publish of %s is held by another run; this one stands down", project_id)
            return
        await self._drive(project_id)

    async def _drive(self, project_id: str) -> None:
        """Run one claimed publish to its end, then give its lease up, whatever ended it: one span, of the request that
        started it or, claimed by a sweep, a trace of its own."""
        with signals.work("publish") as span:
            await self._driven(project_id, span)

    async def _driven(self, project_id: str, span: Span) -> None:

        async def renew() -> None:
            if not await self._store.renew_publish(project_id, self.owner, self._lease_seconds):
                raise LostLease(f"the publish lease on project {project_id} is no longer {self.owner}'s")

        async def heartbeat() -> None:
            while True:
                await asyncio.sleep(self._heartbeat_seconds)
                try:
                    await renew()
                except LostLease:
                    logger.info("the publish lease on project %s lapsed; the run's next write is fenced out", project_id)
                    return
                except Exception:
                    logger.warning("the publish lease on project %s could not be renewed this beat", project_id, exc_info=True)

        beating = asyncio.get_running_loop().create_task(heartbeat())
        try:
            with counted(PUBLISHES, span, LostLease) as ending:
                outcome = await self.run(project_id, renew=renew, owner=self.owner)
                if outcome is None:
                    ending.end = RunEnd.REFUSED
            if outcome is not None:
                logger.info(
                    "published project %s: table %s v%d (%d rows, %d shapes)%s",
                    outcome.project_id,
                    outcome.table_id,
                    outcome.version,
                    outcome.rows,
                    outcome.shapes,
                    " [converged]" if outcome.already_published else "",
                )
        except (LostLease, PublishFenced):
            logger.info("the publish of project %s moved to another run", project_id)
        except Exception:
            # A saga that failed has already fired `publish_failed` with the reason, a resting state the publish door
            # retries from, and this log is the operator-facing trace. A run that could not record its failure leaves the
            # project `publishing`, and this log is then its only report: a sweep claims it once this lease is released.
            logger.exception("publish saga failed for project %s", project_id)
        finally:
            beating.cancel()
            await asyncio.gather(beating, return_exceptions=True)
            try:
                await self._store.release_publish(project_id, self.owner)
            except Exception:
                # The lease then lapses at its expiry instead; whatever ended the run above stays what is reported.
                logger.warning("could not release the publish lease on project %s; it lapses at its expiry", project_id, exc_info=True)

    async def run(self, project_id: str, *, renew: Callable[[], Awaitable[None]] | None = None, owner: str | None = None) -> PublishOutcome | None:
        """Run the saga for one project.

        Reads the pinned target namespace and the person the publish is for off the project — the door authorized THAT
        namespace, so this never guesses one.
        """
        project = await self._store.get_project(project_id)
        if project is None:
            logger.warning("a publish of project %s was started, and the project does not exist", project_id)
            return None
        settings = get_annotator_settings()
        namespace = project.pending_target_namespace or settings.publish_target(project.tenant)
        subject = project.pending_publish_by or "system"

        publisher = self._publisher_for(subject)
        if publisher is None:
            # No transport is a CONFIGURATION failure, and it surfaces as one: `publish_failed` with a reason the UI can
            # show, rather than a project left `publishing` against a catalog that was never named. A failure to record
            # it is the driver's to report, as any other failure of a run is.
            await self._store.fire_project(
                project_id,
                event="publish_failed",
                actor=subject,
                error="no Sjöbod lakehouse source is read over its REST door, so a publish has no catalog to post to",
                fence=PublishFence(publish_id=project.pending_publish_id, owner=owner),
            )
            return None
        return await run_publish(
            store=self._store,
            project_id=project_id,
            publisher=publisher,
            namespace=namespace,
            subject=subject,
            batch_bytes=settings.publish_batch_bytes,
            key_trusted_seconds=settings.key_trusted_seconds,
            renew=renew,
            owner=owner,
        )

    def _catalog_publisher(self, subject: str) -> Publisher | None:
        """The publisher over the catalog's REST door, as the annotator's own pod (its projected token read per call; one
        that cannot be read fails the call it was for, which surfaces as `publish_failed` with the reason)."""
        lakehouse = get_annotator_settings().sources.lakehouse
        if lakehouse is None or lakehouse.uri is None:
            return None
        return CatalogPublisher(
            lakehouse.uri,
            source=lakehouse.name,
            delimiter=lakehouse.delimiter,
            token=self._own.read if self._own is not None else None,
            originator=subject,
            session=get_annotator_settings().memory.own_session(),
        )
