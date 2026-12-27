"""Every data answer the viewer and search give, keyed by the versions of the tables it was read from (`docs/design/data-path.md` §6).

An answer is a pure function of what it read and what was asked: the tables at their versions, the request, and the code
that encodes it. So it is kept under exactly that (:class:`AnswerKey`): each table it read (:class:`TableRead`: its
qualified name, its location and the version read with that version's commit time, which a table dropped and made
again under the same name and location does not share), a digest of the request, and :func:`revision`, a digest of that
code. A commit to any table read moves its version and a release that changes the code moves the revision, so the key
changes and the old answer is never reached again: nothing is invalidated by hand.

The key is also the answer's ``ETag``: a browser keeps the answer (``Cache-Control: private, no-cache``) and sends the
tag back, and the same request after no commit is answered ``304`` with no body (:func:`not_modified`).

AUTHORIZATION COMES FIRST, ON EVERY REQUEST, 304 INCLUDED. A key is made only from tables the request itself opened as
its caller (`workbench.lancekit.registry.DatasetHandle.dataset`), so the key never stands in for a check. What that open
proves is the registry's bound, not more: a source the workbench decides is asked its gate on each request; a
lakehouse's read decision is the catalog's at the vend, and an open is reused (per caller) until 60 s before that vend
expires, with only a DescribeTable without a vend, and under managed versioning a ListTableVersions, asked on each
reuse, which prove the caller may still see the table, not that they may still read it. So a reader whose read grant is
revoked is served, from their own open and from what is kept, until their vend's renewal point (at most the vend's life
less 60 s), and refused at the next vend (`docs/design/data-path.md` §6). Nothing in an answer depends on who asks
beyond whether they may read it: a table is read whole or refused (a lakehouse vends a credential per table), every key
names its dataset (:attr:`AnswerKey.dataset`: the source, its namespace and the dataset's id), and what a dataset's
descriptor declares, and every word it says to this caller of what it lacks, both of which can differ per caller, are
part of the request digest (:func:`declared_digest`): an answer, or a refusal, made of them is never another caller's.

A filter whose value depends on the moment it runs (``now()``, ``current_date``, ``random()``) answers differently at the
same versions, so such a request is never kept and never tagged (:func:`depends_on_the_moment`, :data:`UNKEPT`).

The answers are kept per pod, in one memory budget (:class:`Answers`, ``WORKBENCH_ANSWER_BYTES``): the least recently
used dropped first, one answer kept in at most :data:`KEPT_SHARE` of it (one larger is served and never kept, and drops
nothing), and a cold answer built once however many ask for it at the same time.
"""

from __future__ import annotations

import asyncio
import functools
import hashlib
import importlib.metadata
import importlib.util
import json
import re
import threading
from collections import OrderedDict
from collections.abc import Awaitable, Callable, Iterable, Iterator, Mapping
from concurrent.futures import Future
from pathlib import Path
from typing import TYPE_CHECKING, Annotated, Any, Final, cast

import lance
import pyarrow as pa
from fastapi import Header, Response
from pydantic import BaseModel, ConfigDict, Field

from workbench.arrow_ipc import ARROW_STREAM_MEDIA_TYPE
from workbench.exceptions import ServiceUnavailableError
from workbench.lancekit.introspect import committed_at
from workbench.lancekit.read_summary import Facts, answered, building, built, reused


if TYPE_CHECKING:
    from workbench.lancekit.registry import DatasetHandle

#: The packages that make an answer. What `derive` decodes is another image's: only the shape it answers in
#: (`workbench.derived_media`) is among these.
_MAKERS: Final = ("workbench", "lance_atlas", "viewer", "search")
#: The most answers one pod keeps, whatever their size: the lookup bound beside the memory bound.
MAX_ENTRIES: Final = 4096
#: The most of the budget one kept answer takes, as a fraction: half, so keeping any one answer leaves room for the
#: answers asked before it, and a door whose answer would pass it bounds its read by it (the knowledge graph,
#: `viewer.services.dataset_graph.kept_graph`) or is served unkept.
KEPT_SHARE: Final = (1, 2)
#: How often a caller waiting on an answer built for it asks whether its client is still there, in seconds.
POLL_SECONDS: Final = 0.5

#: What an answer that is never kept carries: no tag, and nothing stored anywhere.
UNKEPT: Final = {"Cache-Control": "no-store"}

#: The request header a browser sends a kept answer's tag back in.
IfNoneMatch = Annotated[str | None, Header()]


def code_digest(packages: Iterable[Path], libraries: Iterable[tuple[str, str]]) -> str:
    """A digest of every file of ``packages``, by its place in its package, and of the names and versions of ``libraries``."""
    digest = hashlib.sha256(json.dumps(sorted(libraries)).encode())
    for package in packages:
        for path in sorted(package.rglob("*")):
            if path.is_file() and path.suffix != ".pyc":
                digest.update(json.dumps([package.name, path.relative_to(package).as_posix(), hashlib.sha256(path.read_bytes()).hexdigest()]).encode())
    return digest.hexdigest()[:32]


@functools.cache
def revision() -> str:
    """The code this process answers with: the packages that make an answer and every library installed beside them. So the
    tag a browser kept from another release is not answered 304, whichever of them changed, and the replicas of one release
    share their tags."""
    makers = [spec for name in _MAKERS if (spec := importlib.util.find_spec(name)) is not None]
    places = [Path(place) for spec in makers for place in spec.submodule_search_locations or ()]
    return code_digest(places, ((one.name, one.version) for one in importlib.metadata.distributions()))


class TableRead(BaseModel):
    """One table as an answer read it: its qualified name, where it lies, and the version read with that version's commit
    time, which a table dropped and made again at the same place under the same name does not share (measured on
    pylance 15.0.0: the two version-1 manifests differ only in it)."""

    model_config = ConfigDict(frozen=True)

    table: str
    location: str
    version: int
    committed: str

    @classmethod
    def of(cls, qualified: str, ds: lance.LanceDataset) -> TableRead:
        """``ds`` as read: ``get_version`` reads the manifest already loaded, so this asks the store nothing."""
        return cls(table=qualified, location=ds.uri, version=int(ds.version), committed=committed_at(ds).isoformat())


class AnswerKey(BaseModel):
    """What an answer is a function of: the dataset it was asked of, the tables it read, the request, and the code's
    :func:`revision`. The dataset is named even where the tables are, so no key of one dataset is another's."""

    model_config = ConfigDict(frozen=True)

    dataset: str
    reads: tuple[TableRead, ...]
    request: str
    revision: str = Field(default_factory=revision)

    @property
    def etag(self) -> str:
        """The strong tag of the answer this key names: the same bytes for as long as every version read stands."""
        return '"' + hashlib.sha256(self.model_dump_json().encode()).hexdigest()[:32] + '"'

    @property
    def headers(self) -> dict[str, str]:
        """The tag, and kept by the person's browser alone and asked again on each use."""
        return {"ETag": self.etag, "Cache-Control": "private, no-cache"}


def request_digest(*parts: object) -> str:
    """A digest of every part of a request an answer depends on, each as its JSON."""
    return hashlib.sha256(json.dumps(parts, sort_keys=True, default=str, separators=(",", ":")).encode()).hexdigest()


def dataset_of(handle: DatasetHandle) -> str:
    """The dataset a handle reads, as a key names it: its source, its namespace and its id."""
    return json.dumps([handle.source.name, handle.namespace, handle.id], separators=(",", ":"))


def declared_digest(handle: DatasetHandle) -> str:
    """How the caller's dataset is described to them, which an answer laid out by its roles depends on: a person's descriptor
    applies to one caller and not another (`workbench.lancekit.registry.load_dataset_descriptor`), and why a role is left
    out may name a table that another caller of the same roles is not told of. So both are part of the request, here where
    every key takes them: a door that puts such a word in its answer, or refuses with one, has nothing to remember."""
    descriptor, declared = handle.descriptor, handle.descriptor.declared
    said = [descriptor.left_out, descriptor.problem, descriptor.person_problem, descriptor.unreadable]
    return request_digest(None if declared is None else declared.model_dump(mode="json"), said)


def keyed_reads(handle: DatasetHandle, tables: Iterable[str], *request: object) -> tuple[dict[str, lance.LanceDataset], AnswerKey]:
    """Each of ``tables`` opened as the caller at its latest version, and the key of an answer read from them for
    ``request``: the opens are the request's own authorization (a refusal propagates), made before any kept answer is
    reached."""
    opened = handle.datasets(tables)
    reads = tuple(TableRead.of(handle.qualified_table(name), ds) for name, ds in opened.items())
    return opened, AnswerKey(dataset=dataset_of(handle), reads=reads, request=request_digest(declared_digest(handle), *request))


#: SQL functions whose value is the moment they run, not the data. A Lance filter is SQL (`lance_docs/lance/guide/read_and_write.md`
#: § Filter push-down, which lists no such function); measured 2026-12-05 on pylance 15.0.0, a filter accepts ``now()``,
#: ``current_timestamp``, ``current_date``, ``today()``, ``random()`` and ``uuid()``.
_MOMENT: Final = re.compile(r"\b(now|current_date|current_time|current_timestamp|localtime|localtimestamp|today|random|uuid)\b", re.IGNORECASE)


def depends_on_the_moment(*filters: str | None) -> bool:
    """Whether any of ``filters`` names a function whose value is the moment it runs, anywhere in its text: quoted or not,
    since a filter's quoting is the engine's to read (an escaped quote can hide a call from a reader that strips quoted
    text) and a word in a value that only looks like one costs a kept answer, never a wrong one. Such a request answers differently
    at the same versions, so it is never kept and never tagged."""
    return any(f and _MOMENT.search(f) for f in filters)


def not_modified(key: AnswerKey | None, if_none_match: str | None) -> Response | None:
    """The ``304`` a request whose browser already holds ``key``'s answer is given, or ``None``. Called only once the
    request's own reads (the key's tables, opened as the caller) passed."""
    if key is None or if_none_match is None:
        return None
    tags = {tag.strip().removeprefix("W/") for tag in if_none_match.split(",")}
    return Response(status_code=304, headers=key.headers) if key.etag in tags or "*" in tags else None


def tagged(body: bytes, key: AnswerKey | None, *, media_type: str = ARROW_STREAM_MEDIA_TYPE) -> Response:
    """``body`` with ``key``'s tag, or as never kept where there is no key."""
    return Response(content=body, media_type=media_type, headers=key.headers if key is not None else dict(UNKEPT))


def table_bytes(table: pa.Table) -> int:
    """What a kept table holds: every byte of its buffers (``nbytes`` counts only the rows a slice shows, while the slice
    keeps its whole read's buffers alive)."""
    return table.get_total_buffer_size()


def _dictionaries(array: pa.Array) -> Iterator[pa.Array]:
    """The dictionaries ``array`` references at any depth, each with the dictionaries it references in turn:
    ``Array.buffers`` walks an array's children but not a dictionary's values (measured on pyarrow 25.0.0)."""
    kind = array.type
    if pa.types.is_dictionary(kind):
        dictionary = cast("pa.DictionaryArray", array).dictionary
        yield dictionary
        yield from _dictionaries(dictionary)
    elif pa.types.is_struct(kind):
        struct = cast("pa.StructArray", array)
        for i in range(kind.num_fields):
            yield from _dictionaries(struct.field(i))
    elif pa.types.is_list(kind) or pa.types.is_large_list(kind) or pa.types.is_fixed_size_list(kind) or pa.types.is_list_view(kind):
        yield from _dictionaries(cast("pa.ListArray", array).values)
    elif pa.types.is_map(kind):
        mapped = cast("pa.MapArray", array)
        yield from _dictionaries(mapped.keys)
        yield from _dictionaries(mapped.items)


def held_bytes(*tables: pa.Table) -> int:
    """What ``tables`` hold together: every buffer their columns reference, a dictionary's values included, each counted
    once however many of the tables share it (a table derived by selecting another's columns holds nothing of its own);
    for one table what Arrow counts (``get_total_buffer_size``)."""
    held: dict[int, int] = {}
    for table in tables:
        for column in table.columns:
            for chunk in column.chunks:
                for array in (chunk, *_dictionaries(chunk)):
                    held.update((buffer.address, buffer.size) for buffer in array.buffers() if buffer is not None)
    return sum(held.values())


def compacted(table: pa.Table) -> pa.Table:
    """``table`` in buffers of its own, one array a column, so a kept answer holds only what it answers: a slice holds the
    whole it is of, and a column of a Lance read the others read with it, which lie in one allocation a batch."""
    # Joined to an empty array, a column of no chunk is one too, and a dictionary all the chunks share is copied with them.
    return pa.table([pa.concat_arrays([pa.nulls(0, column.type), *column.chunks]) for column in table.columns], schema=table.schema)


class CallerGone(ServiceUnavailableError):
    """The caller's client went away while it waited: nobody reads this answer."""


class _Flight(BaseModel):
    """One answer being built for callers waiting on the event loop, and the event that stops it once none is."""

    model_config = ConfigDict(arbitrary_types_allowed=True)

    task: asyncio.Task[Any]
    cancelled: threading.Event
    waiters: int = 0


def _learned[T](build: Callable[[], T]) -> tuple[T, Facts]:
    """``build``'s answer and what it learned, on a record of its own (`workbench.lancekit.read_summary.building`)."""
    with building() as record:
        value = build()
        if isinstance(value, pa.Table):
            answered(value.num_rows)
        return value, record.facts()


class Answers:
    """One pod's kept answers, within one memory budget, each built once however many ask for it cold.

    Entries are kept least recently used first out, within ``max_bytes`` (``0`` keeps nothing) and :data:`MAX_ENTRIES`,
    each in at most :attr:`most_kept`.
    A threadpool caller builds through :meth:`get_or_build` (one future per key, never waiting on another key's build); an
    event-loop caller through :meth:`get_or_build_async`, whose build runs in the threadpool, is stopped through its
    event once every caller waiting on it has left, and holds no thread while it waits.

    Beside each answer is kept what its build learned (`workbench.lancekit.read_summary.Facts`: its cost, its rows, the
    bound that cut it), counted in the budget with it, and every caller it answers has that told to their own request's
    record, as read where they waited for the build and as kept where it was there.
    """

    def __init__(self, max_bytes: int) -> None:
        self.max_bytes = max_bytes
        self._entries: OrderedDict[AnswerKey, tuple[object, int, Facts]] = OrderedDict()
        self._size = 0
        self._guard = threading.Lock()
        #: The answer each threadpool build will give, shared by every thread that asks while it runs.
        self._pending: dict[AnswerKey, Future[Any]] = {}
        #: Touched by the event loop alone.
        self._flights: dict[AnswerKey, _Flight] = {}

    @property
    def size(self) -> int:
        """The bytes kept now."""
        return self._size

    @property
    def most_kept(self) -> int:
        """The most bytes one kept answer may take: :data:`KEPT_SHARE` of the budget."""
        part, whole = KEPT_SHARE
        return self.max_bytes * part // whole

    def get(self, key: AnswerKey) -> object | None:
        """The answer kept under ``key``, made the most recently used, or ``None``."""
        with self._guard:
            entry = self._entries.get(key)
            if entry is None:
                return None
            self._entries.move_to_end(key)
        reused(entry[2])
        return entry[0]

    def keep(self, key: AnswerKey, value: object, size: int, facts: Facts) -> bool:
        """Keep ``value`` and what its build learned under ``key``, dropping the least recently used to make room; one larger than :attr:`most_kept`
        is not kept, and drops nothing. Returns whether it was kept."""
        if size > self.most_kept:
            return False
        size += facts.size
        with self._guard:
            old = self._entries.pop(key, None)
            if old is not None:
                self._size -= old[1]
            while self._entries and (self._size + size > self.max_bytes or len(self._entries) >= MAX_ENTRIES):
                _, (_, dropped, _) = self._entries.popitem(last=False)
                self._size -= dropped
            self._entries[key] = (value, size, facts)
            self._size += size
            return True

    def get_or_build[T](self, key: AnswerKey | None, build: Callable[[], T], size_of: Callable[[T], int]) -> T:
        """The answer under ``key``, built by ``build`` once however many threads ask for it while it is built, and kept
        where the budget takes it. The threads that asked while it was built share its one result, or its one failure,
        which is raised to each and kept nowhere: the next ask builds again. ``key`` ``None`` builds and keeps nothing."""
        if key is None:
            value, facts = _learned(build)
            built(facts)
            return value
        found = self.get(key)
        if found is not None:
            return cast("T", found)
        with self._guard:
            pending = self._pending.get(key)
            mine = pending is None
            if pending is None:
                pending = self._pending[key] = Future()
        if not mine:
            value, facts = cast("tuple[T, Facts]", pending.result())
            built(facts)
            return value
        try:
            value, facts = _learned(build)
            self.keep(key, value, size_of(value), facts)
            pending.set_result((value, facts))
        except BaseException as exc:
            pending.set_exception(exc)
            raise
        finally:
            with self._guard:
                self._pending.pop(key, None)
        built(facts)
        return value

    async def get_or_build_async[T](
        self,
        key: AnswerKey | None,
        build: Callable[[threading.Event], T],
        size_of: Callable[[T], int],
        *,
        gone: Callable[[], Awaitable[bool]] | None = None,
        start: Callable[[], Callable[[], None] | None] | None = None,
    ) -> T:
        """The answer under ``key``, built in the threadpool once however many callers ask for it cold, and kept.
        ``key`` ``None`` is an answer of this request alone, built and kept nowhere.

        ``start`` runs when a build starts (a build slot taken, `workbench.build_slots`), and what it returns when
        the build ends. A build is handed an event set once every caller waiting on it has left (``gone``, asked every
        :data:`POLL_SECONDS`), at which it may stop; a caller arriving after that starts a build of its own.

        Raises:
            CallerGone: This caller's client went away while it waited.
        """
        found = None if key is None else self.get(key)
        if found is not None:
            return cast("T", found)
        flight = None if key is None else self._flights.get(key)
        if flight is None or flight.cancelled.is_set():
            release = start() if start is not None else None
            cancelled = threading.Event()
            task = asyncio.ensure_future(self._build(key, build, size_of, cancelled, release))
            # A build every caller abandoned still ends, and its failure is read here rather than reported as never retrieved.
            task.add_done_callback(lambda done: None if done.cancelled() else done.exception())
            flight = _Flight(task=task, cancelled=cancelled)
            if key is not None:
                self._flights[key] = flight
        flight.waiters += 1
        try:
            while True:
                done, _ = await asyncio.wait({flight.task}, timeout=POLL_SECONDS if gone is not None else None)
                if done:
                    value, facts = flight.task.result()
                    built(facts)
                    return value
                if gone is not None and await gone():
                    raise CallerGone("the caller went away")
        finally:
            flight.waiters -= 1
            if flight.waiters == 0 and not flight.task.done():
                flight.cancelled.set()

    async def _build[T](
        self,
        key: AnswerKey | None,
        build: Callable[[threading.Event], T],
        size_of: Callable[[T], int],
        cancelled: threading.Event,
        release: Callable[[], None] | None,
    ) -> tuple[T, Facts]:
        from starlette.concurrency import run_in_threadpool

        try:
            value, facts = await run_in_threadpool(lambda: _learned(lambda: build(cancelled)))
            if key is not None:
                self.keep(key, value, size_of(value), facts)
            return value, facts
        finally:
            if release is not None:
                release()
            current = None if key is None else self._flights.get(key)
            if key is not None and current is not None and current.task is asyncio.current_task():
                self._flights.pop(key, None)


def answer_bytes(
    answers: Answers, key: AnswerKey | None, if_none_match: str | None, build: Callable[[], bytes], *, media_type: str = ARROW_STREAM_MEDIA_TYPE
) -> Response:
    """A door's answer through the kept answers: ``304`` where the browser holds it, else the kept or built bytes with the
    key's tag; with no key (a request that depends on the moment) built, untagged and kept nowhere."""
    if (unchanged := not_modified(key, if_none_match)) is not None:
        return unchanged
    return tagged(answers.get_or_build(key, build, len), key, media_type=media_type)


def merged(keys: Mapping[str, AnswerKey], *request: object) -> AnswerKey:
    """The key of an answer made from several kept ones (hits fused from several corpora): every table each read, and a
    digest of their requests and ``request``."""
    reads = tuple(dict.fromkeys(read for key in keys.values() for read in key.reads))
    return AnswerKey(
        dataset=json.dumps(sorted(key.dataset for key in keys.values())),
        reads=reads,
        request=request_digest(sorted((name, key.request) for name, key in keys.items()), *request),
    )


__all__ = [
    "KEPT_SHARE",
    "MAX_ENTRIES",
    "UNKEPT",
    "AnswerKey",
    "Answers",
    "CallerGone",
    "IfNoneMatch",
    "TableRead",
    "answer_bytes",
    "code_digest",
    "compacted",
    "dataset_of",
    "declared_digest",
    "depends_on_the_moment",
    "held_bytes",
    "keyed_reads",
    "merged",
    "not_modified",
    "request_digest",
    "table_bytes",
    "tagged",
]
