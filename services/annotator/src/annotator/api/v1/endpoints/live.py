"""The live stream of one project: what changed, told as it happens to a person who has the project open (ADR 0040).

`GET /projects/{project_id}/live` answers a stream of server-sent events the app reads with `fetch`, so the request
carries the person's token and its DPoP proof in its headers as every other request does (a browser's `EventSource`
can set neither). The door verifies the person and their `can_view` on the project before it opens anything, exactly
as the project's read does.

**An event says what changed, and of the work never the change.** `change` names a kind and, for one item, its task id. A
draft's change says its revision alone. A record's says the state the item is in and who holds it, as the project's
listing shows them to everyone who may view it, so a page reads only what the change concerns of what it shows
(`GET /projects/{id}/tasks?task=`), and a page it does not concern reads nothing. A save into a claim renews its lease and
changes nothing else of the record: that is told as `renewed`, with the lease, and no page reads anything for it. No
label, text or name travels here.

**Every change is judged for its receiver, when it is sent**, by the rule the doors read by:

- any change needs `can_view` on the project, asked of the workbench's store again for each batch sent, so a person whose
  role was revoked is told nothing more and their stream ends (`forbidden`);
- a change of a task's draft needs `tasks.may_read_work` on that task, the rule the work's own doors apply: a consensus
  replica's work is its annotator's until someone who may review it compares, so a fellow annotator of the group is
  never told that it changed, nor at which revision it stands.

A check that cannot be answered ends the stream (`unavailable`): nothing is sent on a guess.

**A stream never outlives the token it was opened with**, nor `ANNOTATOR_LIVE_STREAM_SECONDS`: at the sooner of the two
it ends (`token-expired`, `renew`) and the app opens the next one, which passes the whole door again, on the token the
session holds by then. A stream that will end for its age says so `RENEW_NOTICE_SECONDS` ahead (a `renew` frame), so the
app opens the next one while this one still tells it everything, and misses nothing between the two. The other ends are
`draining` (this replica is stopping), `unavailable` (it lost its listening session, or the receiver could not be
judged) and a browser that is not reading, which is cut with no frame (`annotator.live`).

The frames: `ready` first (with the heartbeat the app may expect), then `change`, `resync` (read everything again:
changes may have been missed) and `renew`, a comment line as a heartbeat whenever nothing else left for a heartbeat's
time, and `end` with its reason, after which the door closes.
"""

from __future__ import annotations

import asyncio
import json
import logging
import time
from collections.abc import Awaitable, Callable
from datetime import datetime
from typing import Annotated, Final, Literal

from fastapi import APIRouter, Depends, Path, Request, status
from pydantic import BaseModel
from starlette.responses import Response
from starlette.types import Receive, Scope, Send

from annotator.api.dependencies import StoreDep
from annotator.api.security import AuthorizerDep, CheckerDep, CurrentSubject, CurrentToken, require_view, unseen_project
from annotator.api.v1.endpoints.tasks import may_read_work
from annotator.audit_actions import AnnotatorAuditAction
from annotator.live import Change, LiveHub, Subscriber
from annotator.people import RECORDS_PERSON
from annotator.projects.models import TaskState
from workbench.exceptions import DomainError, NotFoundError, ServiceUnavailableError
from workbench.governed.audit import AuditOutcome, audit
from workbench.governed.deps import ALLOW_ALL, FgaChecker


logger = logging.getLogger(__name__)

router = APIRouter(prefix="/projects", tags=["annotation-projects"], dependencies=RECORDS_PERSON)

ProjectId = Annotated[str, Path(min_length=1, max_length=64, pattern=r"^[A-Za-z0-9_-]+$")]

#: How long judging one batch for its receiver may take before the stream is ended.
JUDGE_SECONDS: Final = 10.0

#: How long before it ends for its age a stream tells the app to open the next one; half its life when that is less.
RENEW_NOTICE_SECONDS: Final = 10.0

#: Why a stream ended, as its last frame says it.
type End = Literal["token-expired", "renew", "forbidden", "draining", "unavailable"]


class Ready(BaseModel):
    """The first frame: the stream is open, and a silence longer than a few heartbeats means it is not any more."""

    heartbeat_seconds: float


class Told(BaseModel):
    """What a `change` frame carries: the kind, and for one item its task, with its draft's revision or the few facts of its
    record a page tells by whether the change concerns what it shows."""

    kind: Literal["task", "draft", "items"]
    task: str | None = None
    revision: int | None = None
    #: The item's state and who holds it now, as every listing of the project shows them to whoever may view it.
    state: TaskState | None = None
    assignee: str | None = None
    #: That a save renewed the claim's lease and the record is otherwise as it was, and until when it now runs.
    renewed: Literal[True] | None = None
    lease_expires_at: datetime | None = None


def _frame(event: str, data: BaseModel | dict[str, str]) -> bytes:
    body = data.model_dump_json(exclude_none=True) if isinstance(data, BaseModel) else json.dumps(data)
    return f"event: {event}\ndata: {body}\n\n".encode()


class LiveStream(Response):
    """The stream's response, written by hand rather than as a `StreamingResponse`: a writer held in a send to a browser
    that stopped reading has to be cut from outside it, which a generator the response iterates cannot be."""

    media_type = "text/event-stream"

    def __init__(
        self,
        hub: LiveHub,
        subscriber: Subscriber,
        admit: Callable[[list[Change]], Awaitable[list[Told] | End]],
        *,
        heartbeat: float,
        ends_at: float,
        ends_as: End,
        renew_at: float | None,
    ) -> None:
        super().__init__(
            content=None,
            # No intermediary keeps or batches a frame: each is for now.
            headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"},
        )
        del self.headers["content-length"]
        self._hub = hub
        self._subscriber = subscriber
        self._admit = admit
        self._heartbeat = heartbeat
        self._ends_at = ends_at
        self._ends_as = ends_as
        self._renew_at = renew_at

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        del scope
        writer = asyncio.create_task(self._write(send))
        gone = asyncio.create_task(_disconnected(receive))
        cut = asyncio.create_task(self._subscriber.cut.wait())
        try:
            await asyncio.wait({writer, gone, cut}, return_when=asyncio.FIRST_COMPLETED)
        finally:
            self._hub.unsubscribe(self._subscriber)
            for task in (writer, gone, cut):
                task.cancel()
            done = await asyncio.gather(writer, gone, cut, return_exceptions=True)
        if isinstance(done[0], Exception):
            raise done[0]

    async def _write(self, send: Send) -> None:
        async def out(body: bytes, *, more: bool = True) -> None:
            self._subscriber.sending = True
            await asyncio.wait_for(send({"type": "http.response.body", "body": body, "more_body": more}), self._hub.send_seconds)
            self._subscriber.sending = False

        try:
            await asyncio.wait_for(send({"type": "http.response.start", "status": self.status_code, "headers": self.raw_headers}), self._hub.send_seconds)
            await out(_frame("ready", Ready(heartbeat_seconds=self._heartbeat)))
            end = await self._pump(out)
            if end is not None:
                await out(_frame("end", {"reason": end}))
            await out(b"", more=False)
        except TimeoutError:
            logger.info("live: a stream whose browser took nothing for %g s was ended", self._hub.send_seconds)

    async def _pump(self, out: Callable[[bytes], Awaitable[None]]) -> End | None:
        """Send what the receiver may be told until the stream ends; answer why, or nothing for a browser cut as slow."""
        subscriber = self._subscriber
        # The heartbeat is timed from the last bytes that left: batches the receiver may be told nothing of send none.
        wrote = time.monotonic()
        while True:
            left = self._ends_at - time.time()
            if left <= 0:
                return self._ends_as
            if self._renew_at is not None:
                if time.time() >= self._renew_at:
                    await out(_frame("renew", {}))
                    wrote, self._renew_at = time.monotonic(), None
                    continue
                left = self._renew_at - time.time()
            quiet = self._heartbeat - (time.monotonic() - wrote)
            if quiet <= 0:
                await out(b": \n\n")
                wrote = time.monotonic()
                continue
            changes = await subscriber.take(max(0.0, min(quiet, left)))
            match subscriber.ended:
                case "slow":
                    return None
                case "draining" | "unavailable" as ended:
                    return ended
                case None:
                    pass
            if not changes:
                continue
            try:
                admitted = await asyncio.wait_for(self._admit(changes), JUDGE_SECONDS)
            except TimeoutError:
                logger.warning("live: a receiver was not judged within %g s; their stream is ended", JUDGE_SECONDS)
                return "unavailable"
            if isinstance(admitted, str):
                return admitted
            if any(change.kind == "resync" for change in changes):
                # It reads everything again, so it stands for whatever else the batch held.
                await out(_frame("resync", {}))
                wrote = time.monotonic()
            elif admitted:
                # A burst that says one thing many times says it once.
                await out(b"".join(dict.fromkeys(_frame("change", told) for told in admitted)))
                wrote = time.monotonic()


async def _disconnected(receive: Receive) -> None:
    while (await receive())["type"] != "http.disconnect":
        pass


def _admission(checker: FgaChecker, subject: str, project_id: str) -> Callable[[list[Change]], Awaitable[list[Told] | End]]:
    """The judge of one receiver: which of a batch of changes ``subject`` may be told, or why their stream ends."""

    async def admit(changes: list[Change]) -> list[Told] | End:
        try:
            if not await checker(user=subject, relation="can_view", obj=f"project:{project_id}"):
                audit(AnnotatorAuditAction.ANNOTATOR_AUTHORIZE, AuditOutcome.FAILURE, subject=subject, resource=f"project:{project_id}", relation="can_view")
                return "forbidden"
            told: list[Told] = []
            reads: dict[str, bool] = {}
            for change in changes:
                task = change.task
                if change.kind == "resync":
                    continue
                if change.kind == "items" or task is None:
                    told.append(Told(kind="items"))
                    continue
                if change.kind == "draft":
                    if task.task_id not in reads:
                        reads[task.task_id] = await may_read_work(task, checker, subject)
                    if not reads[task.task_id]:
                        continue
                    told.append(Told(kind="draft", task=task.task_id, revision=change.revision))
                    continue
                record = Told(kind="task", task=task.task_id, state=task.state, assignee=task.assignee)
                told.append(record.model_copy(update={"renewed": True, "lease_expires_at": task.lease_expires_at}) if change.renewed else record)
        except DomainError:
            logger.warning("live: a receiver could not be judged; their stream is ended", exc_info=True)
            return "unavailable"
        return told

    return admit


def get_hub(request: Request) -> LiveHub:
    """This replica's live hub, or 503: a service with no state store has no changes to tell."""
    hub: LiveHub | None = getattr(request.app.state, "live", None)
    if hub is None:
        raise ServiceUnavailableError("live updates are unavailable on this replica")
    return hub


HubDep = Annotated[LiveHub, Depends(get_hub)]


@router.get(
    "/{project_id}/live",
    response_class=LiveStream,
    status_code=status.HTTP_200_OK,
    responses={200: {"content": {"text/event-stream": {}}, "description": "The project's changes, as server-sent events: ready, change, resync, renew, end."}},
)
async def live(
    project_id: ProjectId, store: StoreDep, hub: HubDep, checker: CheckerDep, authz: AuthorizerDep, subject: CurrentSubject, caller: CurrentToken
) -> LiveStream:
    """Open the stream of a project's changes for the caller, who may view it."""
    await require_view(checker, subject, f"project:{project_id}", unseen_project(project_id))
    if await store.get_project(project_id) is None:
        raise NotFoundError(unseen_project(project_id))
    now = time.time()
    oldest = now + hub.stream_seconds
    expires = float(caller.claims.exp) if caller is not None else oldest
    subscriber = hub.subscribe(project_id, subject)
    return LiveStream(
        hub,
        subscriber,
        # Every receiver of a round is judged in the same turn: their questions are sent to the store together.
        _admission(ALLOW_ALL if authz is None else authz.check_together, subject, project_id),
        heartbeat=hub.heartbeat_seconds,
        ends_at=min(oldest, expires),
        ends_as="token-expired" if expires <= oldest else "renew",
        # Only an end for age is announced ahead: the next stream of a token about to end would end with it.
        renew_at=None if expires <= oldest else oldest - min(RENEW_NOTICE_SECONDS, hub.stream_seconds / 2),
    )
