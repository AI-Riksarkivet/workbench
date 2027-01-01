"""The runs this process drives: a publish to the lakehouse (ADR 0038) and an export to a granted location (ADR 0039).

Both are recorded first and written after, by one background runner a replica, and PostgreSQL is its queue. A door
records what is to be written and has this replica's runner take it up at once where there is room
(:meth:`Runner.spawn_publish`, :meth:`Runner.spawn_export`); every replica's sweep takes up the rest: what waits for room, and what a run
left when it stopped, cut by a shutdown or dead with its process.

A run holds a lease on the row it writes for (the project's for a publish, the export's own for an export), which a
heartbeat renews every third of it whatever step the run is in, so a live process never loses it to a slow step, and it
holds no connection between store calls. Two runs of one thing overlap only when a process stops renewing (frozen, or
cut off from the database): every write of the stale one is then fenced out (`AnnotatorStore`'s fenced calls), and what
each wrote is told apart by the lakehouse's key or the export's table.

Each claim is counted until a batch is written. Something in it may be what kills the run that takes it up, so after
:data:`MAX_CLAIMS` claims with nothing written between it is ended as failed and not tried again until a person starts
it. A run stopped by a clean shutdown gives its claim back uncounted.

At most ``concurrency`` runs go at once in one replica, of either kind: what one holds is reserved in the pod's memory
budget (`annotator.core.config.RUN_BYTES`).
"""

from __future__ import annotations

import asyncio
import logging
import os
import random
import socket
import uuid
from collections.abc import Callable, Coroutine
from typing import TYPE_CHECKING, Any, Final, Protocol

from opentelemetry.trace import Span

from annotator.audit_actions import AnnotatorAuditAction
from annotator.core.config import AnnotatorSettings, get_annotator_settings
from annotator.projects.export_store import ExportRefused, StoreSettings
from annotator.projects.exports import NO_STORE, fail_export, require_granted, run_export, session_for
from annotator.projects.lakehouse import CatalogPublisher
from annotator.projects.models import PublishFence, PublishFenced
from annotator.projects.run_ends import EXPORTS, PUBLISHES, RunEnd, counted
from annotator.projects.saga import PUBLISH_AGAIN, LostLease, Publisher, PublishOutcome, fail_publish, run_publish
from annotator.projects.store_writes import StillWriting
from annotator.state.store import ExportFenced
from workbench import signals
from workbench.exceptions import ConflictError, DomainError
from workbench.governed.audit import AuditOutcome, audit
from workbench.governed.token_exchange import ServiceToken


if TYPE_CHECKING:
    from annotator.state.store import AnnotatorStore


logger = logging.getLogger(__name__)

#: How many runs in a row may take one thing up and stop before they write any of it.
MAX_CLAIMS: Final = 3
#: Why what was claimed past that is not tried again, in the words a person reads.
GIVEN_UP: Final = f"The workbench stopped {MAX_CLAIMS} times in a row before it wrote anything more of this. If it happens again, tell whoever runs it."

#: How long a shutdown waits for the writes its runs have in threads: within what `workbench.app.TELEMETRY_CLOSE_S` leaves
#: of the chart's `lifecycle.teardownSeconds` (5 of 10 s), so what this shutdown logs is still sent.
CLOSE_SECONDS: Final = 4.0

#: Makes the publisher a run posts through, for the person the publish is for; `None` when there is no catalog to post to.
type PublisherFactory = Callable[[str], Publisher | None]


def store_settings(settings: AnnotatorSettings) -> StoreSettings:
    """The object store this deployment exports to.

    Raises:
        ConflictError: It names none.
    """
    if settings.export_store_url is None or settings.export_store_token_file is None:
        logger.info("an export was refused: this deployment names no object store (ANNOTATOR_EXPORT_STORE_URL)")
        raise ConflictError(NO_STORE)
    return StoreSettings(
        url=settings.export_store_url.rstrip("/"),
        sts_url=settings.export_store_sts_url,
        region=settings.export_store_region,
        token_file=settings.export_store_token_file,
        role_arn=settings.export_store_role_arn,
        session_seconds=settings.export_store_session_seconds,
    )


class _Held(Protocol):
    """One thing this process claimed: what it is, how its lease is kept and given up, and its run."""

    @property
    def what(self) -> str: ...

    async def renew(self) -> bool: ...

    async def release(self, *, uncounted: bool) -> None: ...

    async def run(self, span: Span) -> None: ...


class Runner:
    """This replica's runs (module docstring)."""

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
        close_seconds: float = CLOSE_SECONDS,
    ) -> None:
        self.store = store
        self._own = own
        self.lease_seconds = lease_seconds
        #: How often a run's heartbeat renews its lease: a third of the lease unless named.
        self._heartbeat_seconds = heartbeat_seconds if heartbeat_seconds is not None else lease_seconds / 3
        self._redrive_seconds = redrive_seconds
        self._close_seconds = close_seconds
        self._concurrency = concurrency
        self.publisher_for = publisher_for or self._catalog_publisher
        #: The name this process's runs claim leases under.
        self.owner = f"{socket.gethostname()}:{os.getpid()}:{uuid.uuid4().hex[:8]}"
        #: The runs in flight, each by the id of its project or export: strong references (the event loop holds only a
        #: weak one) and the count the concurrency bound reads.
        self._runs: dict[str, asyncio.Task[bool]] = {}
        #: Slots a sweep has promised to the runs it is claiming.
        self._reserved = 0
        self._loop_task: asyncio.Task[None] | None = None
        #: Set when a run ended well and left room, so what waits for it is taken up now and not at the next sweep.
        self._room = asyncio.Event()

    def start(self) -> None:
        """Start this replica's sweeps: one at once, then one every `redrive_seconds` with jitter, and one whenever a run
        ends well."""
        self._loop_task = asyncio.get_running_loop().create_task(self._redrive())

    async def close(self) -> None:
        """Stop the sweeps, cancel the runs in flight and wait for them. Each ends once the write it has in a thread has
        (`annotator.projects.store_writes`) and releases its lease on the way out, so another replica claims its work at
        its next sweep. One whose write is not over after ``close_seconds`` keeps its lease: the thread ends with this
        process, and another replica takes the work up once the lease lapsed."""
        if self._loop_task is not None:
            self._loop_task.cancel()
            await asyncio.gather(self._loop_task, return_exceptions=True)
            # What the last sweep claimed starts before it is stopped: a run never started would give nothing up.
            await asyncio.sleep(0)
        runs = list(self._runs.values())
        for run in runs:
            run.cancel()
        if runs:
            _ended, writing = await asyncio.wait(runs, timeout=self._close_seconds)
            for run in writing:
                logger.warning("a run's write did not end in time for this shutdown; its lease is left to lapse")
                run.cancel()
        await asyncio.gather(*runs, return_exceptions=True)

    @property
    def driving(self) -> frozenset[str]:
        """The projects and exports this replica has a run of in flight."""
        return frozenset(self._runs)

    async def idle(self) -> None:
        """Wait for the runs in flight to end, each having given its lease up: the ones tracked when this is called and
        any tracked while it waits. A sweep that is still claiming when the last of them ends may start a run after
        this returns."""
        while self._runs:
            await asyncio.gather(*self._runs.values(), return_exceptions=True)

    def spawn_publish(self, project_id: str) -> asyncio.Task[bool] | None:
        """Start a run for the project the door just moved to `publishing`, if this replica has room; otherwise, or
        when another run holds its lease, the publish is left to a sweep."""
        return self._spawn(project_id, self._claim_publish)

    def spawn_export(self, export_id: str) -> asyncio.Task[bool] | None:
        """Start a run for the export the door just recorded, as :meth:`spawn_publish` does for a publish."""
        return self._spawn(export_id, self._claim_export)

    def _spawn(self, key: str, claim: Callable[[str], Coroutine[Any, Any, bool]]) -> asyncio.Task[bool] | None:
        if key in self._runs:
            return None
        if self._busy() >= self._concurrency:
            # Held by runs, one of which wakes the sweep as it ends, or by a sweep that looked before this was recorded.
            self._room.set()
            return None
        return self._track(key, claim(key))

    async def sweep(self) -> list[str]:
        """Claim and start runs for the publishes and exports no live run holds, up to this replica's free room, the
        publishes first."""
        free = self._concurrency - self._busy()
        if free <= 0:
            return []
        self._reserved += free
        found: dict[str, _Held] = {}
        try:
            with signals.polled(signals.Poll.RUN_SWEEP):
                holding = list(self._runs)
                publishes = await self.store.claim_publishes(self.owner, self.lease_seconds, limit=free, holding=holding)
                found |= {project_id: _Publish(self, project_id, claims) for project_id, claims in publishes.items()}
                exports = await self.store.claim_exports(self.owner, self.lease_seconds, limit=free - len(found), holding=holding)
                found |= {export_id: _Export(self, claimed.project_id, export_id, claimed.attempts) for export_id, claimed in exports.items()}
        finally:
            self._reserved -= free
            for key, held in found.items():
                if key not in self._runs:
                    self._track(key, self._drive(held))
        return list(found)

    def _busy(self) -> int:
        return len(self._runs) + self._reserved

    def _track(self, key: str, run: Coroutine[Any, Any, bool]) -> asyncio.Task[bool]:
        """Keep the run while it goes. One that answers true ended and left room: what waits for it is taken up now."""

        def over(done: asyncio.Task[bool]) -> None:
            self._runs.pop(key, None)
            if not done.cancelled() and done.exception() is None and done.result():
                self._room.set()

        task = asyncio.get_running_loop().create_task(run)
        self._runs[key] = task
        task.add_done_callback(over)
        return task

    async def _redrive(self) -> None:
        while True:
            self._room.clear()
            try:
                await self.sweep()
            except Exception:
                logger.exception("the sweep for publishes and exports did not finish; it is tried again at its next tick")
            wait = self._redrive_seconds * random.uniform(0.8, 1.2)  # noqa: S311 - jitter, not secrecy
            try:
                await asyncio.wait_for(self._room.wait(), timeout=wait)
            except TimeoutError:
                continue

    async def _claim_publish(self, project_id: str) -> bool:
        claimed = await self.store.claim_publishes(self.owner, self.lease_seconds, project_id=project_id)
        if project_id not in claimed:
            logger.debug("a publish of %s is held by another run; this one stands down", project_id)
            return False
        return await self._drive(_Publish(self, project_id, claimed[project_id]))

    async def _claim_export(self, export_id: str) -> bool:
        claimed = await self.store.claim_exports(self.owner, self.lease_seconds, export_id=export_id)
        if export_id not in claimed:
            logger.debug("export %s is held by another run; this one stands down", export_id)
            return False
        return await self._drive(_Export(self, claimed[export_id].project_id, export_id, claimed[export_id].attempts))

    async def _drive(self, held: _Held) -> bool:
        """Run what was claimed to its end, then give its lease up, whatever ended it but a write still in its thread. Whether it ended well: what failed
        may fail again, and the next sweep is soon enough for it."""

        async def heartbeat() -> None:
            while True:
                await asyncio.sleep(self._heartbeat_seconds)
                try:
                    if not await held.renew():
                        logger.info("the lease on %s lapsed; its run's next write is fenced out", held.what)
                        return
                except Exception:
                    logger.warning("the lease on %s could not be renewed this beat", held.what, exc_info=True)

        beating = asyncio.get_running_loop().create_task(heartbeat())
        stopped = writing = False
        try:
            # One span, of the request that started it or, claimed by a sweep, a trace of its own.
            with signals.work("export" if isinstance(held, _Export) else "publish") as span:
                await held.run(span)
        except (LostLease, PublishFenced, ExportFenced):
            logger.info("%s moved to another run, or is not to be written any more", held.what)
        except StillWriting:
            writing = True
            raise
        except asyncio.CancelledError:
            stopped = True
            raise
        except Exception as exc:
            # A run that failed has recorded why, a resting state a person starts it again from, and this log is the
            # operator-facing trace. One that could not record its failure leaves its work waiting, and this log is then
            # its only report: a sweep claims it once this lease is released. Its class alone beside what the run itself
            # logged: an export's error may hold what was taken out of the reason it recorded.
            logger.warning("%s failed", held.what, extra={"error_class": type(exc).__name__})
            return False
        finally:
            beating.cancel()
            await asyncio.gather(beating, return_exceptions=True)
            try:
                if not writing:
                    await held.release(uncounted=stopped)
            except Exception:
                # The lease then lapses at its expiry instead; whatever ended the run above stays what is reported.
                logger.warning("could not release the lease on %s; it lapses at its expiry", held.what, exc_info=True)
        return True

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


class _Publish:
    """A project's publish, under the lease on the project's row."""

    def __init__(self, runner: Runner, project_id: str, claims: int) -> None:
        self._runner, self._project_id, self._claims = runner, project_id, claims

    @property
    def what(self) -> str:
        return f"the publish of project {self._project_id}"

    async def renew(self) -> bool:
        return await self._runner.store.renew_publish(self._project_id, self._runner.owner, self._runner.lease_seconds)

    async def release(self, *, uncounted: bool) -> None:
        await self._runner.store.release_publish(self._project_id, self._runner.owner, uncounted=uncounted)

    async def _held(self) -> None:
        if not await self.renew():
            raise LostLease(f"the publish lease on project {self._project_id} is no longer {self._runner.owner}'s")

    async def run(self, span: Span) -> None:
        with counted(PUBLISHES, span, LostLease) as ending:
            outcome = await self._run()
            if outcome is None:
                ending.end = RunEnd.REFUSED if self._claims <= MAX_CLAIMS else RunEnd.FAILED
                return
        logger.info(
            "published project %s: table %s v%d (%d rows, %d shapes)%s",
            outcome.project_id,
            outcome.table_id,
            outcome.version,
            outcome.rows,
            outcome.shapes,
            " [converged]" if outcome.already_published else "",
        )

    async def _run(self) -> PublishOutcome | None:
        """Run the saga. Reads the pinned target namespace and the person the publish is for off the project: the door
        authorized THAT namespace, so this never guesses one."""
        store = self._runner.store
        project = await store.get_project(self._project_id)
        if project is None:
            logger.warning("a publish of project %s was started, and the project does not exist", self._project_id)
            return None
        settings = get_annotator_settings()
        subject = project.pending_publish_by or "system"
        fence = PublishFence(publish_id=project.pending_publish_id, owner=self._runner.owner)
        if self._claims > MAX_CLAIMS:
            logger.error("%s was claimed %d times with nothing written between: it is not tried again", self.what, self._claims - 1)
            await fail_publish(store, self._project_id, fence, subject, f"{GIVEN_UP} {PUBLISH_AGAIN}")
            return None
        publisher = self._runner.publisher_for(subject)
        if publisher is None:
            # No transport is a CONFIGURATION failure, and it surfaces as one: `publish_failed` with a reason the UI can
            # show, rather than a project left `publishing` against a catalog that was never named. A failure to record
            # it is the driver's to report, as any other failure of a run is.
            reason = settings.nowhere_to_publish or "This publish was given nothing to write through."
            await store.fire_project(self._project_id, event="publish_failed", actor=subject, error=reason, fence=fence)
            return None
        return await run_publish(
            store=store,
            project_id=self._project_id,
            publisher=publisher,
            namespace=project.pending_target_namespace or settings.publish_target(project.tenant),
            subject=subject,
            batch_bytes=settings.publish_batch_bytes,
            key_trusted_seconds=settings.key_trusted_seconds,
            renew=self._held,
            owner=self._runner.owner,
        )


class _Export:
    """One export, under the lease on its own row."""

    def __init__(self, runner: Runner, project_id: str, export_id: str, claims: int) -> None:
        self._runner, self._project_id, self._export_id, self._claims = runner, project_id, export_id, claims

    @property
    def what(self) -> str:
        return f"export {self._export_id} of project {self._project_id}"

    async def renew(self) -> bool:
        return await self._runner.store.renew_export(self._export_id, self._runner.owner, self._runner.lease_seconds)

    async def release(self, *, uncounted: bool) -> None:
        await self._runner.store.release_export(self._export_id, self._runner.owner, uncounted=uncounted)

    async def run(self, span: Span) -> None:
        store, owner = self._runner.store, self._runner.owner
        export = await store.get_export(self._export_id)
        project = await store.get_project(self._project_id)
        if export is None or project is None:
            logger.warning("%s was claimed, and is not there any more", self.what)
            return
        said = {"subject": export.asked_by, "resource": project.authz_object, "export": export.export_id, "uri": export.uri}
        try:
            with counted(EXPORTS, span, ExportFenced) as ending:
                if self._claims > MAX_CLAIMS:
                    logger.error("%s was claimed %d times with nothing written between: it is not tried again", self.what, self._claims - 1)
                    await fail_export(store, export, owner, GIVEN_UP)
                    ending.end = RunEnd.FAILED
                    audit(AnnotatorAuditAction.PROJECT_EXPORT, AuditOutcome.FAILURE, **said)
                    return
                settings = get_annotator_settings()
                try:
                    require_granted(export.location, settings.export_grants)
                    session = session_for(store_settings(settings), export, settings.memory.own_session())
                except DomainError as refused:
                    # A place no longer granted is refused to a resume too: the way on is an export to another.
                    await fail_export(store, export, owner, refused.detail, goes_on=not isinstance(refused, ExportRefused))
                    raise
                written = await run_export(store=store, project=project, export=export, session=session, owner=owner, batch_bytes=settings.publish_batch_bytes)
        except ExportFenced:
            raise
        except Exception:
            audit(AnnotatorAuditAction.PROJECT_EXPORT, AuditOutcome.FAILURE, **said)
            raise
        audit(AnnotatorAuditAction.PROJECT_EXPORT, AuditOutcome.SUCCESS, rows=str(written.rows), **said)
