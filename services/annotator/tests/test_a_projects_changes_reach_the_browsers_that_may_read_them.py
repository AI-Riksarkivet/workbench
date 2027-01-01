"""A project's changes are told, as they happen, to the people who have it open and may read them (ADR 0040).

The live door (`GET /projects/{id}/live`) on the real annotator: its state in a PostgreSQL database of the test's own,
whose NOTIFY carries each change to every replica's listening session, and its roles in a store of the test's own on
the pinned OpenFGA. A stream is driven at the ASGI seam, the app called with the test's own `receive` and `send`, since a
test client answers only once a response is whole and this one is not until its stream ends.

acme: olga administers it and alice, a member, owns the project. fay and rita annotate it, each holding one replica of
the consensus item g1; rex reviews it; mallory holds nothing.
"""

from __future__ import annotations

import asyncio
import json
import queue
import threading
import time
from collections.abc import Awaitable, Callable, Iterator
from concurrent.futures import Future
from contextlib import ExitStack
from datetime import datetime
from functools import partial
from pathlib import Path
from typing import Any

import psycopg
import pyarrow as pa
import pytest
from fastapi.testclient import TestClient
from starlette.types import Message

from annotator.core.config import AnnotatorSettings
from annotator.projects.models import ExportKind, ExportState, ExportTarget, ProjectExport, Task
from tests.annotator_replica import FAR, PERSON_HEADER, Caught, Store, replica_app, served_replica
from tests.media_catalog import write_table
from tests.openfga import OpenFgaStore
from tests.postgres import StateDatabase
from tests.telemetry_sinks import MemorySinks
from workbench.config import Settings
from workbench.otel import TelemetrySinks, setup_otel


DOC = "a" * 16
UNIT = f"{DOC}/0/19"
DATASET = "lake~acme$media"
#: How long a test waits for something that is on its way. A ceiling for a broken build, never a pace.
ARRIVES_WITHIN = 30.0


class Stream:
    """One open stream as its browser sees it: the status it was answered, its frames in order, and its end. ``stalled``
    is a browser that takes the answer's head and then reads nothing more."""

    def __init__(self, client: TestClient, path: str, *, stalled: bool = False) -> None:
        self._portal = client.portal
        assert self._portal is not None, "the client is not running the app"
        self._frames: queue.Queue[str] = queue.Queue()
        #: What each frame carried, in the order they came, as its browser reads it.
        self.carried: list[dict[str, Any]] = []
        self._status: queue.Queue[int] = queue.Queue()
        self._left: asyncio.Event | None = None
        self._stalled = stalled
        scope = {
            "type": "http",
            "asgi": {"version": "3.0"},
            "http_version": "1.1",
            "method": "GET",
            "scheme": "http",
            "path": path,
            "raw_path": path.encode(),
            "query_string": b"",
            "root_path": "",
            "headers": [],
            "server": ("testserver", 80),
            "client": ("testclient", 50000),
            "state": {},
        }
        self.closed: Future[None] = self._portal.start_task_soon(self._run, client.app, scope)
        self.status = self._status.get(timeout=ARRIVES_WITHIN)

    async def _run(self, app: Any, scope: dict[str, Any]) -> None:
        self._left = asyncio.Event()
        asked = False

        async def receive() -> Message:
            nonlocal asked
            if not asked:
                asked = True
                return {"type": "http.request", "body": b"", "more_body": False}
            assert self._left is not None
            await self._left.wait()
            return {"type": "http.disconnect"}

        opened = False

        async def send(message: Message) -> None:
            nonlocal opened
            if message["type"] == "http.response.start":
                opened = int(message["status"]) == 200
                self._status.put(int(message["status"]))
                return
            if not opened:
                return
            if self._stalled:
                await asyncio.Event().wait()
            for frame in message.get("body", b"").decode().split("\n\n"):
                lines = dict(line.split(": ", 1) for line in frame.splitlines() if not line.startswith(":"))
                if not lines:
                    continue
                data = json.loads(lines["data"])
                self.carried.append(data)
                self._frames.put(":".join([lines["event"], *(str(data[k]) for k in ("reason", "kind", "task", "revision") if k in data)]))

        await app(scope, receive, send)

    def next(self) -> str:
        """The stream's next frame, as `<event>[:<kind>[:<task>[:<revision>]]]` or `end:<reason>`."""
        try:
            return self._frames.get(timeout=ARRIVES_WITHIN)
        except queue.Empty:
            raise AssertionError(f"no frame arrived within {ARRIVES_WITHIN:.0f} s") from None

    def until(self, last: str) -> list[str]:
        """Every frame up to and including ``last``."""
        seen: list[str] = []
        while not seen or seen[-1] != last:
            seen.append(self.next())
        return seen

    def ended(self) -> bool:
        """Whether the annotator ended the stream by itself, within the wait."""
        try:
            self.closed.result(timeout=ARRIVES_WITHIN)
        except TimeoutError:
            return False
        return True

    def leave(self) -> None:
        """The browser goes away."""
        assert self._portal is not None
        if self._left is not None and not self.closed.done():
            self._portal.call(self._left.set)
        self.closed.result(timeout=ARRIVES_WITHIN)


class Replica:
    """One annotator replica in the suite's process over the shared database and store: its doors, and who the next
    request is."""

    def __init__(self, client: TestClient, caught: Caught, streams: list[Stream]) -> None:
        self.client, self._caught, self._streams = client, caught, streams

    def as_(self, person: str) -> TestClient:
        self._caught.who = f"keycloak~{person}"
        return self.client

    def opens(self, person: str, project: str, *, expires: int = FAR, stalled: bool = False) -> Stream:
        """``person`` opens the project's live stream on a token that ends at ``expires``; answered once the door has."""
        self._caught.who, self._caught.expires = f"keycloak~{person}", expires
        stream = Stream(self.client, f"/projects/{project}/live", stalled=stalled)
        self._streams.append(stream)
        return stream

    def seed(self, task: Task) -> None:
        portal = self.client.portal
        assert portal is not None
        portal.call(self.client.app.state.store.send_tasks, task.project_id, [task])

    def fires(self, project: str, event: str) -> None:
        """Move ``project`` by ``event``, as its events door does once it has let the person."""
        portal = self.client.portal
        assert portal is not None
        portal.call(partial(self.client.app.state.store.fire_project, project, event=event, actor=None))

    def streams(self, project: str) -> int:
        """How many streams of ``project`` this replica holds."""
        return self.client.app.state.live.streams(project)

    def hears(self) -> None:
        """Wait until this replica hears the database's announcements."""
        portal = self.client.portal
        assert portal is not None
        portal.call(asyncio.wait_for, self.client.app.state.live.heard(), ARRIVES_WITHIN)


@pytest.fixture
def lakehouse(openfga_store: OpenFgaStore, tmp_path: Path) -> str:
    """The directory catalog every replica reads the items from, and acme's admin and member in the store."""
    chunks = pa.table({"doc_id": [DOC], "speech_id": pa.array([0], pa.int64()), "chunk_id": pa.array([19], pa.int64())})
    write_table(tmp_path, ["acme", "media", "chunks"], chunks, descriptor={"identity": {"key_fields": ["doc_id", "speech_id", "chunk_id"]}})
    openfga_store.write(("user:keycloak~olga", "admin", "org:acme"), ("user:keycloak~alice", "member", "org:acme"))
    return str(tmp_path)


@pytest.fixture
def replica(openfga_store: OpenFgaStore, state_settings: AnnotatorSettings, lakehouse: str) -> Iterator[Callable[..., Replica]]:
    """Start one more annotator replica in the suite's process on the test's database and store; ``backlog`` is how many
    changes may wait for one of its streams, ``stream_seconds`` how old a stream may grow, ``listen_seconds`` how long one
    of its listening sessions lasts, ``wait`` how it waits before trying a lost one again, and ``telemetry`` where its
    traces go. A frame may take an hour to
    leave, so a stream is never ended for the time a send took."""
    running = ExitStack()
    streams: list[Stream] = []
    store = Store(url=openfga_store.url, store_id=openfga_store.store_id, model_id=openfga_store.model_id)

    def start(
        *,
        backlog: int = 256,
        stream_seconds: float = 3600.0,
        listen_seconds: float = 3600.0,
        wait: Callable[[float], Awaitable[None]] = asyncio.sleep,
        telemetry: TelemetrySinks | None = None,
    ) -> Replica:
        settings = state_settings.model_copy(update={"live_backlog": backlog, "live_send_seconds": 3600.0, "live_stream_seconds": stream_seconds})
        caught = Caught()
        app = replica_app(settings, lakehouse, store, lambda _request: caught, listen_seconds=listen_seconds, wait=wait)
        if telemetry is not None:
            exporting = setup_otel(app, "annotator", Settings.model_validate({"WORKBENCH_OTEL_ENABLED": True}), telemetry)
            assert exporting is not None
            running.callback(exporting.close)
        return Replica(running.enter_context(TestClient(app)), caught, streams)

    with running:
        try:
            yield start
        finally:
            for stream in streams:
                stream.leave()


def _project(on: Replica, openfga_store: OpenFgaStore) -> str:
    """alice's project with its people, and the consensus item g1 as fay's replica and rita's. It answers once ``on`` has
    told a stream of each item sent, so no stream a test opens on it afterwards is told of the seed."""
    created = on.as_("alice").post("/projects", json={"tenant": "acme", "slug": "charters"})
    assert created.status_code == 201, created.text
    project = created.json()["project_id"]
    told = on.opens("alice", project)
    assert told.next() == "ready"
    openfga_store.write(
        ("user:keycloak~fay", "annotator", f"project:{project}"),
        ("user:keycloak~rita", "annotator", f"project:{project}"),
        ("user:keycloak~rex", "reviewer", f"project:{project}"),
    )
    for task_id, holder in (("g1-r1", "fay"), ("g1-r2", "rita")):
        document = {
            "task_id": task_id,
            "project_id": project,
            "state": "claimed",
            "assignee": f"keycloak~{holder}",
            "replica_of": "g1",
            "source": {"kind": "chunks", "keys": [UNIT], "where": DATASET},
            "media": {"kind": "image"},
        }
        on.seed(Task.model_validate(document))
        assert told.next() == "change:items"
    told.leave()
    return project


def _saves(on: Replica, person: str, project: str, task: str, *, base: int = 0, shape: str = "box") -> None:
    """``person`` saves one more shape into their replica through the canvas's save door."""
    answer = on.as_(person).post(
        f"/annotations/{UNIT}",
        params={"project": project, "task": task, "dataset": DATASET},
        json={"base_version": base, "inserts": [{"id": f"{person}-{shape}", "shape_type": "bbox", "label": "a"}]},
    )
    assert answer.status_code == 200, answer.text


def _listening_sessions(database: StateDatabase, *, end: bool = False) -> set[int]:
    """The backends listening for the annotator's replicas on the test's database; with ``end``, each is terminated, as
    a server that dropped the session would."""
    with psycopg.connect(host=database.host, port=database.port, user=database.user, dbname=database.database, autocommit=True) as conn:
        pids = {row[0] for row in conn.execute("SELECT pid FROM pg_stat_activity WHERE application_name = 'annotator-live' AND datname = current_database()")}
        if end:
            for pid in pids:
                conn.execute("SELECT pg_terminate_backend(%s)", (pid,))
    return pids


def test_what_a_replica_reads_for_every_stream_of_a_project_is_no_part_of_the_request_that_opened_the_first(
    replica: Callable[..., Replica], openfga_store: OpenFgaStore
) -> None:
    """rex opens the project's first stream and fay saves: the replica reads her task once, for whoever listens. rex's
    request is a trace of his own reads, the judging of what he is told among them, and holds none of that one."""
    sinks = MemorySinks()
    annotator = replica(telemetry=sinks.sinks)
    project = _project(annotator, openfga_store)
    sinks.spans.clear()
    rexs = annotator.opens("rex", project)
    assert rexs.next() == "ready"
    _saves(annotator, "fay", project, "g1-r1")
    assert rexs.until("change:task:g1-r1") == ["change:draft:g1-r1:1", "change:task:g1-r1"]
    rexs.leave()

    [stream] = [span for span in sinks.finished_spans() if span.name == "GET /projects/{project_id}/live"]
    his = [span.name for span in sinks.finished_spans() if span.context.trace_id == stream.context.trace_id]
    assert "SELECT projects" in his and "SELECT tasks" not in his, his


def test_a_change_is_told_only_to_those_the_doors_would_let_read_it(replica: Callable[..., Replica], openfga_store: OpenFgaStore) -> None:
    """fay saves into her replica, then rita into hers. rex, who may review both, is told of each draft and each task.
    rita is told that fay's task changed, as its listing would show her, and never that fay's work did: the work's
    doors refuse her that replica. mallory, who may not view the project, opens no stream.

    fay then submits, and rex edits her work in review: the task's record is as it was, so rita is told nothing of
    that edit, neither as a draft nor as a task. Once rita's role is revoked, the next change ends her stream."""
    annotator = replica()
    project = _project(annotator, openfga_store)
    ritas, rexs, mallorys = annotator.opens("rita", project), annotator.opens("rex", project), annotator.opens("mallory", project)
    assert (ritas.next(), rexs.next()) == ("ready", "ready")

    _saves(annotator, "fay", project, "g1-r1")
    _saves(annotator, "rita", project, "g1-r2")

    assert rexs.until("change:task:g1-r2") == ["change:draft:g1-r1:1", "change:task:g1-r1", "change:draft:g1-r2:1", "change:task:g1-r2"]
    assert ritas.until("change:task:g1-r2") == ["change:task:g1-r1", "change:draft:g1-r2:1", "change:task:g1-r2"]
    assert mallorys.status == 404

    submitted = annotator.as_("fay").post("/tasks/g1-r1/events", json={"event": "submit"})
    assert submitted.status_code == 200, submitted.text
    _saves(annotator, "rex", project, "g1-r1", base=1, shape="seal")
    _saves(annotator, "rita", project, "g1-r2", base=1, shape="seal")

    assert ritas.until("change:task:g1-r2") == ["change:task:g1-r1", "change:draft:g1-r2:2", "change:task:g1-r2"]
    assert rexs.until("change:task:g1-r2") == ["change:task:g1-r1", "change:draft:g1-r1:2", "change:draft:g1-r2:2", "change:task:g1-r2"]

    openfga_store.delete(("user:keycloak~rita", "annotator", f"project:{project}"))
    _saves(annotator, "rex", project, "g1-r1", base=2, shape="stamp")

    assert ritas.next() == "end:forbidden"
    assert ritas.ended()


def test_an_export_is_told_as_it_starts_ends_and_is_resumed_and_not_for_each_of_its_batches(
    replica: Callable[..., Replica], openfga_store: OpenFgaStore, state_database: StateDatabase
) -> None:
    """rex has the project open while alice exports it: he is told when there is something new to read, and a batch
    written in between is not such a thing, since every change is asked of everyone who has the project open."""
    annotator = replica()
    created = annotator.as_("alice").post("/projects", json={"tenant": "acme", "slug": "letters"})
    project = created.json()["project_id"]
    store, portal = annotator.client.app.state.store, annotator.client.portal
    assert portal is not None
    openfga_store.write(("user:keycloak~rex", "reviewer", f"project:{project}"))
    source = {"kind": "chunks", "keys": [UNIT], "where": DATASET}
    annotator.seed(Task.model_validate({"task_id": "t1", "project_id": project, "state": "skipped", "source": source, "media": {"kind": "image"}}))
    portal.call(store.add_export_target, project, ExportTarget(target_id="t", kind=ExportKind.LANCE, location="s3://exports"))
    annotator.fires(project, "open")
    annotator.fires(project, "freeze")
    annotator.hears()
    rexs = annotator.opens("rex", project)
    assert rexs.next() == "ready"

    def changed(change: Callable[[ProjectExport, datetime], None]) -> None:
        portal.call(store.claim_exports, "run", 300)
        portal.call(store.change_export, "e1", "run", change)

    portal.call(partial(store.begin_export, project, target_id="t", export_id="e1", uri="s3://exports/e1.lance", started_by="alice"))
    assert rexs.next() == "change:items"
    changed(lambda export, _now: setattr(export, "items_read", 1))
    _announced(state_database, project, ["t1"])
    assert rexs.next() == "change:task:t1", "a step of the export was told"
    changed(lambda export, _now: setattr(export, "state", ExportState.FAILED))
    assert rexs.next() == "change:items"
    portal.call(store.resume_export, project, "e1", "alice")
    assert rexs.next() == "change:items"


def test_a_change_made_through_one_replica_reaches_a_stream_another_replica_holds(
    replica: Callable[..., Replica], openfga_store: OpenFgaStore, state_database: StateDatabase, lakehouse: str
) -> None:
    """fay saves through a replica in a process of its own, so only the database can carry her change to rex's stream on
    the replica in the suite's process. That replica's listening session lasts a fifth of a second: once its first has
    been replaced, the save still reaches rex, and nothing told him to read everything again, since the next session
    listens before the one it replaces closes. (A change committed during a handover may be told twice.)"""
    store = Store(url=openfga_store.url, store_id=openfga_store.store_id, model_id=openfga_store.model_id)
    with served_replica(state_database.env(), lakehouse, store) as elsewhere:
        theirs = _listening_sessions(state_database)
        here = replica(listen_seconds=0.2)
        project = _project(here, openfga_store)
        rexs = here.opens("rex", project)
        assert rexs.next() == "ready"
        began = _listening_sessions(state_database) - theirs
        replaced = time.monotonic() + ARRIVES_WITHIN
        while began & _listening_sessions(state_database):
            assert time.monotonic() < replaced, "the listening session of the replica in the suite's process was never replaced"

        saved = elsewhere.post(
            f"/annotations/{UNIT}",
            params={"project": project, "task": "g1-r1", "dataset": DATASET},
            json={"base_version": 0, "inserts": [{"id": "fay-box", "shape_type": "bbox", "label": "a"}]},
            headers={PERSON_HEADER: "fay"},
        )
        assert saved.status_code == 200, saved.text

        told = rexs.until("change:task:g1-r1")
    assert set(told) == {"change:draft:g1-r1:1", "change:task:g1-r1"}, told


def test_a_replica_that_lost_its_listening_session_ends_its_streams_and_opens_none_until_it_hears_again(
    replica: Callable[..., Replica], openfga_store: OpenFgaStore, state_database: StateDatabase
) -> None:
    """The database drops the replica's listening session. rex's open stream is ended as unavailable, and a new one is
    refused, for as long as the replica hears nothing. Once it listens again a stream opens, and is told of a change."""
    again = threading.Event()

    async def until_told(_seconds: float) -> None:
        await asyncio.to_thread(again.wait, ARRIVES_WITHIN)

    annotator = replica(wait=until_told)
    try:
        project = _project(annotator, openfga_store)
        rexs = annotator.opens("rex", project)
        assert rexs.next() == "ready"

        assert len(_listening_sessions(state_database, end=True)) == 1

        assert rexs.next() == "end:unavailable"
        assert annotator.opens("rex", project).status == 503
    finally:
        again.set()
    annotator.hears()
    rexs = annotator.opens("rex", project)
    assert (rexs.status, rexs.next()) == (200, "ready")
    _saves(annotator, "fay", project, "g1-r1")
    assert rexs.until("change:task:g1-r1") == ["change:draft:g1-r1:1", "change:task:g1-r1"]


def test_a_browser_that_stops_reading_is_dropped_once_its_backlog_is_full(replica: Callable[..., Replica], openfga_store: OpenFgaStore) -> None:
    """A stream may have three changes waiting. rex's browser takes the answer's head and nothing after it; two saves are
    four changes, and the stream is ended rather than kept growing."""
    annotator = replica(backlog=3)
    project = _project(annotator, openfga_store)
    stalled = annotator.opens("rex", project, stalled=True)
    assert (stalled.status, annotator.streams(project)) == (200, 1)

    _saves(annotator, "fay", project, "g1-r1")
    _saves(annotator, "fay", project, "g1-r1", base=1, shape="seal")

    assert stalled.ended(), "the stream of a browser that reads nothing was kept"
    assert annotator.streams(project) == 0


def test_a_stream_ends_when_the_token_it_was_opened_with_does_and_one_that_ends_for_its_age_says_so_first(
    replica: Callable[..., Replica], openfga_store: OpenFgaStore
) -> None:
    """A stream may grow two seconds old. rex's, on a token good for long, is told to open the next before it ends, so
    his app misses nothing between the two; fay's token ends first, and her stream with it."""
    annotator = replica(stream_seconds=2.0)
    project = _project(annotator, openfga_store)

    rexs = annotator.opens("rex", project)
    fays = annotator.opens("fay", project, expires=int(time.time()) + 1)

    assert [fays.next(), fays.next()] == ["ready", "end:token-expired"]
    assert [rexs.next(), rexs.next(), rexs.next()] == ["ready", "renew", "end:renew"]
    assert rexs.ended()


def _asks(sinks: MemorySinks) -> int:
    """How many times this replica asked the authorization store anything."""
    return sum(times for labels, times in sinks.points("workbench.polls") if labels["poll"] == "authorization_store")


def _announced(database: StateDatabase, project: str, tasks: list[str]) -> None:
    """One transaction that changed each of ``tasks``, as the listening sessions hear it: all at once, at its commit."""
    with psycopg.connect(host=database.host, port=database.port, user=database.user, dbname=database.database) as conn:
        for task in tasks:
            conn.execute("SELECT pg_notify('annotator_live', %s)", (json.dumps({"k": "task", "p": project, "t": task}),))


def _items(on: Replica, project: str, tasks: list[str]) -> None:
    for task in tasks:
        on.seed(
            Task.model_validate(
                {"task_id": task, "project_id": project, "source": {"kind": "chunks", "keys": [task], "where": DATASET}, "media": {"kind": "image"}}
            )
        )


def test_a_change_told_to_many_people_is_asked_of_the_store_once(replica: Callable[..., Replica], openfga_store: OpenFgaStore) -> None:
    """Five people have the project open when fay saves. Each is judged for what they are told, and the replica asks the
    store about all of them in no more requests than it asked about one."""
    sinks = MemorySinks()
    annotator = replica(telemetry=sinks.sinks)
    project = _project(annotator, openfga_store)
    alone = annotator.opens("rex", project)
    assert alone.next() == "ready"
    before = _asks(sinks)
    _saves(annotator, "fay", project, "g1-r1")
    alone.until("change:task:g1-r1")
    for_one = _asks(sinks) - before

    others = [annotator.opens(person, project) for person in ("alice", "fay", "rita", "olga")]
    assert [stream.next() for stream in others] == ["ready"] * 4
    before = _asks(sinks)
    _saves(annotator, "fay", project, "g1-r1", base=1, shape="seal")
    told = [stream.until("change:task:g1-r1") for stream in (alone, *others)]

    assert told == [["change:draft:g1-r1:2", "change:task:g1-r1"]] * 3 + [["change:task:g1-r1"], ["change:draft:g1-r1:2", "change:task:g1-r1"]]
    assert _asks(sinks) - before == for_one


def test_a_burst_larger_than_a_streams_backlog_is_one_resync_for_a_browser_that_is_reading(
    replica: Callable[..., Replica], openfga_store: OpenFgaStore, state_database: StateDatabase
) -> None:
    """A stream may have three changes waiting, and one commit changes five items. rex's browser took everything it was
    sent, so it is told to read again and stays open; only a browser that takes nothing is dropped."""
    annotator = replica(backlog=3)
    project = _project(annotator, openfga_store)
    _items(annotator, project, [f"i{n}" for n in range(5)])
    rexs = annotator.opens("rex", project)
    assert rexs.next() == "ready"

    _announced(state_database, project, [f"i{n}" for n in range(5)])

    assert rexs.next() == "resync"
    _saves(annotator, "fay", project, "g1-r1")
    assert rexs.until("change:task:g1-r1")[0] != "end:slow"
    assert annotator.streams(project) == 1


def test_a_change_says_what_a_list_of_the_items_shows_of_it_and_a_renewed_lease_says_it_is_no_more(
    replica: Callable[..., Replica], openfga_store: OpenFgaStore
) -> None:
    """rita has the project open. fay's save renews her lease and nothing else of her item: rita is told until when, as
    the item's listing would show her, and that it is no other change, so her page reads nothing. fay's submit says the
    state her item is in now and that nobody holds another: what rita's page decides by whether it concerns what it
    shows. Neither says anything of fay's work."""
    annotator = replica()
    project = _project(annotator, openfga_store)
    ritas = annotator.opens("rita", project)
    assert ritas.next() == "ready"

    _saves(annotator, "fay", project, "g1-r1")
    ritas.until("change:task:g1-r1")
    lease = annotator.as_("rita").get("/tasks/g1-r1").json()["lease_expires_at"]
    assert lease is not None
    assert ritas.carried[-1] == {"kind": "task", "task": "g1-r1", "state": "claimed", "assignee": "keycloak~fay", "lease_expires_at": lease, "renewed": True}

    assert annotator.as_("fay").post("/tasks/g1-r1/events", json={"event": "submit"}).status_code == 200
    ritas.until("change:task:g1-r1")
    shown = annotator.as_("rita").get("/tasks/g1-r1").json()
    assert ritas.carried[-1] == {"kind": "task", "task": "g1-r1", "state": "in_review"} | ({"assignee": shown["assignee"]} if shown["assignee"] else {})


def test_a_project_someone_closes_is_told_to_everyone_who_has_it_open(replica: Callable[..., Replica], openfga_store: OpenFgaStore) -> None:
    """What may be done with each item changes with the project's state, so rita's page reads the project and its items."""
    annotator = replica()
    project = _project(annotator, openfga_store)
    annotator.fires(project, "open")
    ritas = annotator.opens("rita", project)
    assert ritas.next() == "ready"

    annotator.fires(project, "freeze")

    assert ritas.next() == "change:items"
