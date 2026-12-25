"""What each data answer of the viewer and search says it read: the ``X-Read-Summary`` response header
(`docs/design/data-path.md` §10).

One small JSON object (:class:`ReadSummary`, at most :data:`MAX_HEADER_BYTES`) on every answer of a request that opened
a table: the door, each table and the version read, what was asked and which columns in words, the rows answered, the
bytes read from the store, the time, whether the answer came from the pod's kept answers and what reading it had cost,
and each bound that cut it. A header, because every answer has headers, whatever its body is (Arrow, JSON), and a kept
body stays the same bytes for every caller while what it cost this one does not.

Built here and nowhere else. :class:`ReadSummaryMiddleware` starts a :class:`_Record` for the request and writes it on
the answer; what is done on the way tells the record what it knows through this module's functions, each of which does
nothing where no record is kept (the annotator, a script): the registry each table it opens (:func:`opened`), the one
helper every scan goes through its columns and bytes (:func:`scan`), the answer store what a build learned and what it
kept beside its answer (:func:`building`, :func:`reused`), the Arrow encoder the rows (:func:`answered`), and a door
what it alone knows: what was asked in words (:func:`asked`) and the bound that stopped its read (:func:`cut`).

WHAT THE BYTES MEAN. The sum of what the request's scans asked the store for, each as Lance counts it for that one scan
(``scan_stats_callback``, pylance 15.0.0's docstring at ``LanceDataset.scanner``), so two requests on one session never
count each other's reads, as the session's own counter (``io_stats_incremental``) would. Measured 2026-12-22 on pylance
15.0.0: equal to the store's own count for every scan that loaded no index (a page, an offset, a filter, a sort, a row
id), under eight concurrent readers too, at 0.04 to 0.06 ms a scan; the one difference is a data file smaller than one
block (4 KiB on a disk, 64 KiB on an S3 store), which Lance reads whole whatever part of it was asked. It is not the
store's count for a scan that loads an index (a full-text search read 1,767,205 bytes and reported 9,500), nor is
anything reported by a random read (``take``), a scan stopped before its end or a blob's reads. Any of
those makes the whole answer's bytes UNKNOWN (:func:`unmeasured`): the summary leaves them out, never a part of them. A
manifest read by an open is not a scan's and is in no count.

WHAT IT NAMES. Only the caller's own read: tables this request opened as them, the columns and words of what they asked.
A kept answer says what reading it cost, never who it was read for. No location, no credential, no other dataset. A
refused or failed request carries none: its problem says why. It is written on the answer, and neither logged nor kept.
Where the request is traced, each read is a span too, which holds the table, its version, the rows, the bytes and never
what was asked or which columns; the request's own span names the bounds met.
"""

from __future__ import annotations

import json
import re
import threading
import time
from collections.abc import Callable, Generator, Iterable, Iterator, Mapping
from contextlib import contextmanager
from contextvars import ContextVar
from typing import Any, Final, Literal

import lance
import pyarrow as pa
from opentelemetry import trace
from opentelemetry.trace import Span
from pydantic import BaseModel, ConfigDict, Field
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from workbench import signals
from workbench.exceptions import scope_route_template
from workbench.lancekit.blobs import blobs_sized


#: The header every data answer says what it read in.
READ_SUMMARY_HEADER: Final = "X-Read-Summary"
#: The header a ``304`` says, in milliseconds, how long proving the browser's copy current took. A 304 carries no summary: a
#: browser puts a 304's headers over its stored answer's (RFC 9111 § 3.2), so the summary of the read that made the copy
#: stands, whose tables and versions the tag proved unchanged, and this one says that the copy was used.
READ_UNCHANGED_HEADER: Final = "X-Read-Unchanged"
#: What a script on a named origin may read of an answer.
READ_EXPOSE_HEADERS: Final = (READ_SUMMARY_HEADER, READ_UNCHANGED_HEADER)

#: The most bytes one summary takes on the wire; one longer gives up columns, then tables, then words, and says so.
MAX_HEADER_BYTES: Final = 2048
#: The most of each a summary names, and the longest name or phrase; what is past them is counted (``more``).
MAX_TABLES: Final = 8
MAX_COLUMNS: Final = 16
MAX_NAME_CHARS: Final = 160
MAX_ASKED_CHARS: Final = 240

#: What the span of a read says (`workbench.signals`): the summary's facts alone, never what was asked.
TABLE: Final = "workbench.table"
VERSION: Final = "workbench.table.version"
_ROWS: Final = "workbench.read.rows"
_BYTES: Final = "workbench.read.bytes"
_CUT: Final = "workbench.read.cut"
_KEPT: Final = "workbench.read.kept"
#: The attribute of an open that holds what its table is called (:func:`called`).
_CALLED: Final = "_workbench_table"

#: The reads Lance counts no bytes for (:func:`read_apart`).
type Read = Literal["take", "blob", "search", "query", "zones", "versions"]

#: A column as pylance's SQL names it, in backticks.
_QUOTED: Final = re.compile(r"`([^`]+)`")
#: Lance's own columns, which a read takes for itself and nobody asked for.
_LANCE_COLUMNS: Final = frozenset({"_rowid", "_rowaddr", "_score", "_distance", "_relevance_score"})


class TableVersion(BaseModel):
    """A table by its qualified name, and the version read."""

    model_config = ConfigDict(frozen=True)

    table: str
    version: int


class Cut(BaseModel):
    """A bound that stopped a read or left rows out, by its name, and its value as a person reads it."""

    model_config = ConfigDict(frozen=True)

    bound: str
    value: str


class Cost(BaseModel):
    """What reading a kept answer cost when it was read: its time, and its bytes where they are known."""

    model_config = ConfigDict(frozen=True)

    ms: float
    bytes: int | None = None


class Facts(BaseModel):
    """What a build learned, kept beside the answer it built (`workbench.lancekit.answers.Answers`)."""

    model_config = ConfigDict(frozen=True)

    cost: Cost
    rows: int | None = None
    columns: tuple[str, ...] = ()
    #: How many more columns were read than :attr:`columns` names.
    more_columns: int = 0
    cut: tuple[Cut, ...] = ()

    @property
    def size(self) -> int:
        """The bytes of text it holds, which the pod's answer budget counts with the answer."""
        return sum(len(name) for name in self.columns) + sum(len(cut.bound) + len(cut.value) for cut in self.cut)


class ReadSummary(BaseModel):
    """The summary as the header carries it, each member left out where there is nothing to say."""

    #: The door, as its route's template: what was asked for by path is never in it.
    door: str | None = None
    tables: list[TableVersion] = Field(default_factory=list)
    #: What was asked of them, in words: the filter, the order, the search, the page.
    asked: str | None = None
    columns: list[str] = Field(default_factory=list)
    rows: int | None = None
    #: The bytes this request read from the store, left out where they are not known (the module's note).
    bytes: int | None = None
    #: From the request's arrival at the app to its answer, in milliseconds.
    ms: float = 0
    #: The answer, or everything it was made from, came from the pod's kept answers: what reading that had cost.
    kept: Cost | None = None
    cut: list[Cut] = Field(default_factory=list)
    #: How many more tables and columns there are than are named.
    more_tables: int = 0
    more_columns: int = 0


def header_value(summary: ReadSummary) -> bytes:
    """``summary`` as the header's value: ASCII JSON of at most :data:`MAX_HEADER_BYTES`."""
    said = summary.model_copy(deep=True)
    while len(value := _json(said)) > MAX_HEADER_BYTES:
        if said.columns:
            keep = len(said.columns) // 2
            said.more_columns += len(said.columns) - keep
            said.columns = said.columns[:keep]
        elif len(said.tables) > 1:
            said.tables.pop()
            said.more_tables += 1
        elif said.asked is not None and len(said.asked) > 1:
            said.asked = _clip(said.asked, len(said.asked) // 2)
        else:
            said.tables, said.cut = [], []
    return value


def _json(summary: ReadSummary) -> bytes:
    left = summary.model_dump(mode="json", exclude_defaults=True)
    # ASCII, every other character escaped: a header's value is Latin-1 at most, and a table's names are not.
    return json.dumps({**left, "ms": summary.ms}, separators=(",", ":")).encode("ascii")


def _clip(text: str, chars: int) -> str:
    """``text`` on one line, cut to ``chars``."""
    line = " ".join(text.split())
    return line if len(line) <= chars else f"{line[: chars - 1]}…"


class _Record:
    """What one request, or one build within it, has read so far. A read may run on several threads at once."""

    def __init__(self) -> None:
        self._guard = threading.Lock()
        self.started = time.perf_counter()
        self.tables: dict[str, int] = {}
        self.asked: str | None = None
        self.columns: dict[str, None] = {}
        self.more_columns = 0
        self.rows: int | None = None
        self.bytes: int | None = 0
        self.kept: Cost | None = None
        #: Something was read or built for this request, so not all of it was kept.
        self.fresh = False
        self.cuts: dict[Cut, None] = {}

    def ms(self) -> float:
        return round((time.perf_counter() - self.started) * 1000, 2)

    def add_table(self, table: str, version: int) -> None:
        with self._guard:
            self.tables[table] = version

    def add_columns(self, names: Iterable[str]) -> None:
        with self._guard:
            self.columns |= dict.fromkeys(name for name in names if name not in _LANCE_COLUMNS)

    def add_cut(self, found: Cut) -> None:
        with self._guard:
            self.cuts[found] = None

    def add_bytes(self, read: int | None) -> None:
        with self._guard:
            self.fresh = True
            self.bytes = None if read is None or self.bytes is None else self.bytes + read

    def _add_facts(self, facts: Facts) -> None:
        self.rows = facts.rows
        self.columns |= dict.fromkeys(facts.columns)
        self.more_columns = max(self.more_columns, facts.more_columns)
        self.cuts |= dict.fromkeys(facts.cut)

    def add_built(self, facts: Facts) -> None:
        self.add_bytes(facts.cost.bytes)
        with self._guard:
            self._add_facts(facts)

    def add_kept(self, facts: Facts) -> None:
        with self._guard:
            self._add_facts(facts)
            costs = [facts.cost, *([self.kept] if self.kept is not None else [])]
            known = [cost.bytes for cost in costs if cost.bytes is not None]
            # The whole answer's parts together, their bytes only where every part's are known.
            self.kept = Cost(ms=round(sum(cost.ms for cost in costs), 2), bytes=sum(known) if len(known) == len(costs) else None)

    def facts(self) -> Facts:
        """What this build learned, its names and cuts bounded: it is kept as long as the answer is."""
        with self._guard:
            names = list(self.columns)
            return Facts(
                cost=Cost(ms=self.ms(), bytes=self.bytes),
                rows=self.rows,
                columns=tuple(_clip(name, MAX_NAME_CHARS) for name in names[:MAX_COLUMNS]),
                more_columns=self.more_columns + max(0, len(names) - MAX_COLUMNS),
                cut=tuple(self.cuts)[:MAX_TABLES],
            )

    def summary(self, door: str | None) -> ReadSummary | None:
        """What the request read, or ``None`` where it opened no table: there is no read to tell of."""
        with self._guard:
            if not self.tables:
                return None
            tables, names = list(self.tables.items()), list(self.columns)
            from_kept = self.kept is not None and not self.fresh
            return ReadSummary(
                door=door,
                tables=[TableVersion(table=_clip(name, MAX_NAME_CHARS), version=version) for name, version in tables[:MAX_TABLES]],
                asked=self.asked,
                columns=[_clip(name, MAX_NAME_CHARS) for name in names[:MAX_COLUMNS]],
                rows=self.rows,
                bytes=self.bytes,
                ms=self.ms(),
                kept=self.kept if from_kept else None,
                cut=list(self.cuts)[:MAX_TABLES],
                more_tables=max(0, len(tables) - MAX_TABLES),
                more_columns=self.more_columns + max(0, len(names) - MAX_COLUMNS),
            )


#: The record of the request, or of the build within it, that the running code reads for: carried into the threadpool
#: and a bounded call's thread with the caller's context.
_current: ContextVar[_Record | None] = ContextVar("read_record", default=None)


def called(held: object, table: str) -> None:
    """``held``, an open of a table is of ``table``, its qualified name: what the
    spans of its reads say, since an open knows its location alone and a location is said nowhere."""
    vars(held)[_CALLED] = table


def _said_of(source: object) -> dict[str, str | int]:
    """What a span says of the table ``source`` is an open of, or a fragment of one: its name and version. Nothing where
    they cannot be read (a fragment's dataset is an attribute pylance does not publish): the read is made all the same."""
    said: dict[str, str | int] = {}

    def say(_installed: signals.Installed) -> None:
        held = source._ds if isinstance(source, lance.LanceFragment) else source
        if isinstance(name := getattr(held, _CALLED, None), str):
            said[TABLE] = name
        if isinstance(held, lance.LanceDataset):
            said[VERSION] = int(held.version)

    if signals.traced():
        signals.record(say)
    return said


def _say_read(span: Span, rows: int, stats: list[lance.lance.ScanStatistics]) -> None:
    span.set_attribute(_ROWS, rows)
    if (read := _bytes_of(stats)) is not None:
        span.set_attribute(_BYTES, read)


@contextmanager
def opening(table: str) -> Generator[Callable[[lance.LanceDataset], lance.LanceDataset]]:
    """An open of ``table``, its qualified name, as a span; what is opened is told to the function it gives, which
    answers it."""
    with signals.step("lance.open", {TABLE: table}) as span:

        def got(ds: lance.LanceDataset) -> lance.LanceDataset:
            called(ds, table)
            if span.is_recording():
                span.set_attribute(VERSION, int(ds.version))
            return ds

        yield got


def opened(table: str, version: int) -> None:
    """The request opened ``table`` (its qualified name) as its caller, at ``version``; the last version opened stands."""
    if (record := _current.get()) is not None:
        record.add_table(table, version)


def asked(*phrases: str | None) -> None:
    """What the request asks, in words a person reads, each phrase that is not empty."""
    if (record := _current.get()) is not None:
        record.asked = _clip(", ".join(phrase for phrase in phrases if phrase), MAX_ASKED_CHARS) or None


def columns_read(columns: object) -> None:
    """The columns a read took that no :func:`scan` names: their names, or a projection (each answered column's
    expression)."""
    if (record := _current.get()) is not None:
        record.add_columns(_names(columns))


def answered(rows: int) -> None:
    """How many rows the answer holds."""
    if (record := _current.get()) is not None:
        record.rows = rows


def cut(bound: str, value: str) -> None:
    """The bound ``bound``, at ``value``, left something out of what was asked."""
    if (record := _current.get()) is not None:
        record.add_cut(Cut(bound=_clip(bound, MAX_NAME_CHARS), value=_clip(value, MAX_NAME_CHARS)))


def unmeasured() -> None:
    """Something was read whose bytes nothing tells (the module's note), so the whole answer's are not known."""
    if (record := _current.get()) is not None:
        record.add_bytes(None)


def _bytes_of(stats: list[lance.lance.ScanStatistics]) -> int | None:
    """What a scan read, ``None`` where it is not known: its statistics never came, or it loaded an index, whose own bytes
    they leave out."""
    if not stats or any(found.indices_loaded or found.parts_loaded or found.all_counts.get("index_cache_misses", 0) for found in stats):
        return None
    return sum(found.bytes_read for found in stats)


def _measured(record: _Record, stats: list[lance.lance.ScanStatistics]) -> None:
    record.add_bytes(_bytes_of(stats))


def _names(columns: object) -> list[str]:
    """The table's columns a projection reads: a list's own, or those an answered column's expression quotes
    (``left(`note`, 241)``), whatever that column is answered as."""
    if isinstance(columns, Mapping):
        return [name for answered_as, expression in columns.items() for name in (_QUOTED.findall(str(expression)) or [str(answered_as)])]
    return [str(name) for name in columns] if isinstance(columns, (list, tuple)) else []


def scan(source: lance.LanceDataset | lance.LanceFragment, **options: Any) -> pa.Table:
    """``source`` scanned to a table with ``options`` (pylance's ``scanner``), its columns and bytes told to the
    request's record, and each blob in its rows as its size alone (`workbench.lancekit.blobs`). The one way the viewer and
    search read rows of a table by a scan."""
    return blobs_sized(scan_as_held(source, **options))


def scan_as_held(source: lance.LanceDataset | lance.LanceFragment, **options: Any) -> pa.Table:
    """:func:`scan` with each blob as the table holds it, which says where its bytes are kept: for what opens them
    (`workbench.lancekit.blob_reads`), and never for an answer."""
    record = _current.get()
    if record is None and not signals.traced():
        return source.scanner(**options).to_table()
    stats: list[lance.lance.ScanStatistics] = []
    with signals.step("lance.scan", _said_of(source)) as span:
        table = source.scanner(scan_stats_callback=stats.append, **options).to_table()
        _say_read(span, table.num_rows, stats)
    if record is not None:
        _measured(record, stats)
        record.add_columns(_names(options.get("columns")) or (table.column_names if options.get("columns") is None else ()))
    return table


def _each_sized(batches: Iterable[pa.RecordBatch]) -> Iterator[pa.RecordBatch]:
    """Each of one scan's ``batches``, which share a schema, with its blobs as their sizes: whether there is any is asked of the
    first alone."""
    blobs = True
    for batch in batches:
        told = blobs_sized(batch) if blobs else batch
        blobs = told is not batch
        yield told


def scan_batches(source: lance.LanceDataset, **options: Any) -> Iterator[pa.RecordBatch]:
    """:func:`scan` a batch at a time, for a caller that may stop before the end: a scan stopped so reports nothing
    (measured on pylance 15.0.0), and what it read is not known. Its span lasts as long as its caller takes the
    batches."""
    record = _current.get()
    if record is None and not signals.traced():
        yield from _each_sized(source.scanner(**options).to_batches())
        return
    stats: list[lance.lance.ScanStatistics] = []
    rows = 0
    span = signals.open_step("lance.scan", _said_of(source))
    try:
        for batch in _each_sized(source.scanner(scan_stats_callback=stats.append, **options).to_batches()):
            rows += batch.num_rows
            yield batch
    except Exception as exc:
        signals.failed(span, exc)
        raise
    finally:
        _say_read(span, rows, stats)
        span.end()
        if record is not None:
            _measured(record, stats)
            record.add_columns(_names(options.get("columns")))


def read_apart[T](how: Read, source: object, read: Callable[[], T]) -> T:
    """What ``read`` answers, a read of ``source`` that Lance counts no bytes for."""
    unmeasured()
    with signals.step(f"lance.{how}", _said_of(source)) as span:
        found = read()
        if isinstance(found, pa.Table):
            span.set_attribute(_ROWS, found.num_rows)
        return found


@contextmanager
def building() -> Generator[_Record]:
    """A record of its own for one build of an answer, so what it learns is kept with the answer it builds."""
    record = _Record()
    token = _current.set(record)
    try:
        yield record
    finally:
        _current.reset(token)


def built(facts: Facts) -> None:
    """An answer the request waited for was built, by it or for another caller at the same time."""
    if (record := _current.get()) is not None:
        record.add_built(facts)


def reused(facts: Facts) -> None:
    """The request was answered from a kept answer, or part of its answer was."""
    if (record := _current.get()) is not None:
        record.add_kept(facts)


def _say_answered(summary: ReadSummary) -> None:
    """The request's own span says which bounds cut its reads, by name (a value can count what a person holds), and that
    it was answered from what the pod keeps, which is why no read is under it."""
    span = trace.get_current_span()
    if span.is_recording():
        if summary.cut:
            span.set_attribute(_CUT, [cut.bound for cut in summary.cut])
        if summary.kept is not None:
            span.set_attribute(_KEPT, True)


class ReadSummaryMiddleware:
    """Keeps a record of what each request read and writes it on its answer (the module's note). Pure ASGI: it touches
    the response's start message alone, so a streamed body streams on."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        record = _Record()

        async def _send(message: Message) -> None:
            if message["type"] == "http.response.start":
                status = int(message["status"])
                said: tuple[bytes, bytes] | None = None
                if status == 304:
                    said = (READ_UNCHANGED_HEADER.encode(), str(record.ms()).encode())
                elif 200 <= status < 300 and (summary := record.summary(scope_route_template(scope))) is not None:
                    said = (READ_SUMMARY_HEADER.encode(), header_value(summary))
                    _say_answered(summary)
                if said is not None:
                    message = {**message, "headers": [*(message.get("headers") or []), said]}
            await send(message)

        token = _current.set(record)
        try:
            await self.app(scope, receive, _send)
        finally:
            _current.reset(token)


__all__ = [
    "MAX_HEADER_BYTES",
    "READ_EXPOSE_HEADERS",
    "READ_SUMMARY_HEADER",
    "READ_UNCHANGED_HEADER",
    "Cost",
    "Cut",
    "Facts",
    "ReadSummary",
    "ReadSummaryMiddleware",
    "TableVersion",
    "answered",
    "asked",
    "building",
    "built",
    "called",
    "columns_read",
    "cut",
    "header_value",
    "opened",
    "opening",
    "read_apart",
    "reused",
    "scan",
    "scan_as_held",
    "scan_batches",
    "unmeasured",
]
