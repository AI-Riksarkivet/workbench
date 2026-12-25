"""Live updates: what changed in a project, told to the browsers that have it open (ADR 0012, 0025, 0040).

A change of a project's items is announced by the transaction that writes it (`annotator.state.store.LIVE_CHANNEL`), and
the database delivers the announcement, at that transaction's commit, to every replica's listening session. So a change
made through one replica reaches a browser whose stream another replica holds, on the PostgreSQL the annotator already
keeps its state in.

`LiveHub` is one replica's side of that: its listening session, and the streams open on this replica. It hands each
stream the changes of its project and decides nothing about who may be told what: the stream's door judges every change
for its own receiver (`annotator.api.v1.endpoints.live`), by the rule the doors read by.

**An announcement is never believed.** Any session of the database may NOTIFY the channel, so a payload is parsed
strictly and nothing it says is passed on. A change that names a task is delivered with that task's own record and its
draft's revision, both read here: the project it belongs to is the record's, never the payload's, and one naming a task
of another project, or none, is dropped. An `items` announcement names no row: all it can do is make the people who may
view the project it names read that project's list again, at the list's own door.

**Everything is bounded.** A replica holds at most `streams` streams, and `per_person` of one person's; a stream that has
`backlog` changes waiting is dropped, since its browser is not taking them (changes that pile up while the stream's own
receiver is being judged are not the browser's doing: they become one `resync`); and a draining replica ends every
stream at once, so uvicorn's drain has no stream to wait for. Each project with a stream open here has its own queue of
at most `ANNOUNCEMENTS_WAITING` announcements and its own reader of the tasks they name, so a slow read holds back that
project's streams and no other's; a queue that fills is emptied into one `resync`.

**A listening session that is lost says so.** Every stream is ended and new ones are refused (503) until a session hears
the channel again, so a browser never shows itself as live while nothing can reach it; the app reads everything again
when its next stream opens. A session replaced on schedule hands over without a gap (`AnnotatorStore.announcements`),
and no stream is told anything of it.
"""

from __future__ import annotations

import asyncio
import logging
from collections import deque
from collections.abc import Awaitable, Callable
from contextlib import aclosing, suppress
from http import HTTPStatus
from typing import Annotated, Final, Literal

import psycopg
from pydantic import BaseModel, ConfigDict, Field
from pydantic import ValidationError as PydanticValidationError

from annotator.projects.models import Task
from annotator.state.store import LISTEN_SECONDS, AnnotatorStore
from workbench.exceptions import DomainError, ServiceUnavailableError
from workbench.signals import Bound, outside_any_trace


logger = logging.getLogger(__name__)

#: How often a replica looks whether it is draining. The drain's flag has no event of its own (`workbench.lifecycle`),
#: and half a second is nothing against the seconds uvicorn gives requests in flight.
DRAIN_POLL_SECONDS: Final = 0.5

#: How long a replica waits before it tries a lost listening session again: doubling from the first to the second.
RETRY_SECONDS: Final = (1.0, 15.0)

#: How many announcements may wait for one project's reader before they are replaced by one `resync`.
ANNOUNCEMENTS_WAITING: Final = 1024

#: What a refused stream is told to wait before asking again.
RETRY_AFTER: Final = {"Retry-After": "5"}

_ID: Final = r"^[A-Za-z0-9_-]{1,64}$"

#: Why a stream ended, as its last frame says it: the replica is draining, its listening session was lost, or the
#: stream's browser was not taking what it was sent (which gets no frame: it is not reading).
type EndReason = Literal["draining", "unavailable", "slow"]


class Announcement(BaseModel):
    """What a transaction announced on the channel: ids, strictly, and nothing of what changed."""

    model_config = ConfigDict(frozen=True, extra="forbid", strict=True)

    k: Literal["task", "draft", "items"]
    p: Annotated[str, Field(pattern=_ID)]
    t: Annotated[str, Field(pattern=_ID)] | None = None


class Change(BaseModel):
    """One change as a stream is handed it: its kind, and for a task's record or draft the task as this replica read it,
    which the stream's door judges its receiver by and never sends."""

    model_config = ConfigDict(frozen=True)

    kind: Literal["task", "draft", "items", "resync"]
    task: Task | None = None
    revision: int | None = None


class TooManyStreams(DomainError):
    """One person holds as many live streams on this replica as it gives a person."""

    status_code = HTTPStatus.TOO_MANY_REQUESTS
    title = "Too Many Requests"
    bound = Bound.LIVE_STREAMS_PER_PERSON


class Subscriber:
    """One open stream's side of the hub: the changes waiting for it, and why it ended."""

    def __init__(self, project_id: str, subject: str, backlog: int) -> None:
        self.project_id = project_id
        self.subject = subject
        self._backlog = backlog
        self._waiting: deque[Change] = deque()
        self._wake = asyncio.Event()
        self.ended: EndReason | None = None
        #: Set when the stream is dropped as slow: its writer may be held in a send that will not return.
        self.cut = asyncio.Event()
        #: Set by the stream's writer while it asks whether its receiver may be told a batch: what piles up meanwhile
        #: waited for that answer, not for the browser.
        self.judging = False

    def offer(self, change: Change) -> None:
        """Queue ``change`` for the stream. A stream with its backlog already waiting is dropped, its browser not
        taking them; while its receiver is being judged the backlog becomes one ``resync`` instead."""
        if self.ended is not None:
            return
        if len(self._waiting) >= self._backlog:
            if not self.judging:
                self.end("slow")
                return
            self._waiting.clear()
            change = Change(kind="resync")
        self._waiting.append(change)
        self._wake.set()

    def end(self, reason: EndReason) -> None:
        """End the stream, once: the first reason stands."""
        if self.ended is not None:
            return
        self.ended = reason
        self._waiting.clear()
        self._wake.set()
        if reason == "slow":
            self.cut.set()

    async def take(self, timeout: float) -> list[Change]:
        """The changes waiting, in order, once there is one or the stream ended; none after ``timeout`` seconds."""
        with suppress(TimeoutError):
            await asyncio.wait_for(self._wake.wait(), timeout)
        self._wake.clear()
        taken = list(self._waiting)
        self._waiting.clear()
        return taken


class LiveHub:
    """One replica's listening session and the streams open on it. Built and closed by the service's lifespan."""

    def __init__(
        self,
        store: AnnotatorStore,
        *,
        streams: int,
        per_person: int,
        backlog: int,
        stream_seconds: float,
        heartbeat_seconds: float,
        send_seconds: float,
        draining: Callable[[], bool],
        listen_seconds: float = LISTEN_SECONDS,
        wait: Callable[[float], Awaitable[None]] = asyncio.sleep,
    ) -> None:
        self._store = store
        #: How long one listening session lasts before the next replaces it, and how the hub waits before it tries a
        #: lost one again.
        self._listen_seconds = listen_seconds
        self._wait = wait
        #: How long one stream may last, how often a quiet one says it is still open, and how long one of its frames may
        #: take to leave (`api.v1.endpoints.live`).
        self.stream_seconds = stream_seconds
        self.heartbeat_seconds = heartbeat_seconds
        self.send_seconds = send_seconds
        self._streams = streams
        self._per_person = per_person
        self._backlog = backlog
        self._draining = draining
        self._subscribers: dict[str, set[Subscriber]] = {}
        #: Per project with a stream open here: the announcements waiting, and the task that reads what they name.
        self._waiting: dict[str, asyncio.Queue[Announcement]] = {}
        self._readers: dict[str, asyncio.Task[None]] = {}
        self._tasks: list[asyncio.Task[None]] = []
        self._heard = asyncio.Event()
        self._closing = False

    @property
    def listening(self) -> bool:
        """Whether this replica hears the channel now: only then is a stream on it live."""
        return self._heard.is_set()

    async def heard(self) -> None:
        """Wait until this replica hears the channel."""
        await self._heard.wait()

    def start(self) -> None:
        self._tasks = [asyncio.create_task(self._listen(), name="annotator-live-listen"), asyncio.create_task(self._watch_drain(), name="annotator-live-drain")]

    async def close(self) -> None:
        self._closing = True
        self._end_all("draining")
        ending = [*self._tasks, *self._readers.values()]
        for task in ending:
            task.cancel()
        await asyncio.gather(*ending, return_exceptions=True)
        self._tasks = []
        self._readers.clear()
        self._waiting.clear()

    def subscribe(self, project_id: str, subject: str) -> Subscriber:
        """Open a stream of ``project_id``'s changes for ``subject``.

        Raises:
            ServiceUnavailableError: this replica is draining, hears no channel, or holds every stream it may.
            TooManyStreams: the person holds every stream this replica gives one person.
        """
        if self._closing or self._draining():
            raise ServiceUnavailableError("this replica is stopping and opens no live stream", headers=RETRY_AFTER)
        if not self.listening:
            raise ServiceUnavailableError("live updates are unavailable: the annotator is not hearing its database's changes", headers=RETRY_AFTER)
        everyone = [s for held in self._subscribers.values() for s in held]
        if len(everyone) >= self._streams:
            raise ServiceUnavailableError(f"this replica already holds its {self._streams} live streams", headers=RETRY_AFTER, bound=Bound.LIVE_STREAMS)
        if sum(1 for s in everyone if s.subject == subject) >= self._per_person:
            raise TooManyStreams(f"you already hold {self._per_person} live streams: close a tab of the workbench", headers=RETRY_AFTER)
        subscriber = Subscriber(project_id, subject, self._backlog)
        self._subscribers.setdefault(project_id, set()).add(subscriber)
        if project_id not in self._readers:
            waiting: asyncio.Queue[Announcement] = asyncio.Queue(ANNOUNCEMENTS_WAITING)
            self._waiting[project_id] = waiting
            # It reads for every stream of the project for as long as one is open, so its reads are no part of the request
            # that opened the first.
            with outside_any_trace():
                self._readers[project_id] = asyncio.create_task(self._read(project_id, waiting), name=f"annotator-live-read-{project_id}")
        return subscriber

    def unsubscribe(self, subscriber: Subscriber) -> None:
        held = self._subscribers.get(subscriber.project_id)
        if held is None:
            return
        held.discard(subscriber)
        if not held:
            del self._subscribers[subscriber.project_id]
            self._waiting.pop(subscriber.project_id, None)
            if (reader := self._readers.pop(subscriber.project_id, None)) is not None:
                reader.cancel()

    def streams(self, project_id: str | None = None) -> int:
        """How many streams are open on this replica, or on one project of it."""
        if project_id is not None:
            return len(self._subscribers.get(project_id, ()))
        return sum(len(held) for held in self._subscribers.values())

    def _end_all(self, reason: EndReason) -> None:
        for held in list(self._subscribers.values()):
            for subscriber in list(held):
                subscriber.end(reason)

    def _tell(self, project_id: str | None, change: Change) -> None:
        targets = self._subscribers.values() if project_id is None else [self._subscribers.get(project_id, set())]
        for held in list(targets):
            for subscriber in list(held):
                subscriber.offer(change)

    def _session_hears(self) -> None:
        self._heard.set()

    def _session_lost(self) -> None:
        self._heard.clear()
        self._end_all("unavailable")

    async def _listen(self) -> None:
        """Hear the channel for as long as the replica runs, one session after another."""
        wait = RETRY_SECONDS[0]
        while True:
            try:
                async with aclosing(self._store.announcements(self._session_hears, session_seconds=self._listen_seconds)) as payloads:
                    async for payload in payloads:
                        wait = RETRY_SECONDS[0]
                        self._deliver(payload)
            except Exception:
                # Whatever ended the session, the replica must hear the channel again: this loop is all that does.
                self._session_lost()
                logger.warning("live: the listening session was lost; streams are ended until the next one hears the channel", exc_info=True)
                await self._wait(wait)
                wait = min(wait * 2, RETRY_SECONDS[1])

    async def _watch_drain(self) -> None:
        while not self._draining():
            await asyncio.sleep(DRAIN_POLL_SECONDS)
        self._end_all("draining")

    def _deliver(self, payload: str) -> None:
        """Queue one announcement for its project's reader. The listener waits on no read of its own."""
        try:
            said = Announcement.model_validate_json(payload)
        except PydanticValidationError:
            logger.warning("live: an announcement that is not one of the annotator's was dropped")
            return
        waiting = self._waiting.get(said.p)
        if waiting is None:
            return
        try:
            waiting.put_nowait(said)
        except asyncio.QueueFull:
            # More was announced than this project's reader has read: its streams read everything again instead.
            while not waiting.empty():
                waiting.get_nowait()
            logger.warning("live: project %s had %d announcements waiting; its streams read again", said.p, ANNOUNCEMENTS_WAITING)
            self._tell(said.p, Change(kind="resync"))

    async def _read(self, project_id: str, waiting: asyncio.Queue[Announcement]) -> None:
        """Hand one project's announcements to its streams, in order, each with what it names as this replica reads it."""
        while True:
            said = await waiting.get()
            if said.k == "items":
                self._tell(project_id, Change(kind="items"))
                continue
            if said.t is None:
                continue
            try:
                read = await self._store.live_task(said.t)
            except (DomainError, psycopg.Error):
                # What changed could not be read here, so nobody can be judged for it: every stream of the project reads
                # again, each read judged at its own door.
                logger.warning("live: a changed task could not be read; its project's streams read again", exc_info=True)
                self._tell(project_id, Change(kind="resync"))
                continue
            if read is None or read[0].project_id != project_id:
                continue
            task, revision = read
            if said.k == "task":
                self._tell(project_id, Change(kind="task", task=task))
            elif revision > 0:
                self._tell(project_id, Change(kind="draft", task=task, revision=revision))
