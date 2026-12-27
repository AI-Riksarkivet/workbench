"""A person's read-only query of a dataset, run as them and within bounds: SQL over its tables, or Cypher over the graph its
description declares (`docs/design/data-path.md` §11, ADR 0049 and 0050).

WHAT IT MAY READ. The dataset's own tables, each through the caller's own open of it, at the versions the page reads: the
statement's process (`viewer.services.query_process`) is handed those it may read (the ones a statement of SQL names, the
ones the graph is made of) and nothing else, so a table the caller may not read, one of another dataset, a path, a URL and
the engine's own catalog are all names the engine does not find, in the same words. The process holds the storage
credentials those opens were vended, no other, and none of the service's own identity: a table on an object store that
vended none, which the service would read as itself, is refused. A column that holds media is answered by no statement: its
cell names where the media lies.

WHAT IT MAY COST. One derived build slot (`viewer.core.config.DERIVED_BUILD_BYTES`), which the process and its answer
here divide: it is killed at :data:`PROCESS_BYTES` resident, at :data:`QUERY_SECONDS` and :data:`KILL_GRACE_SECONDS`
more, and when its caller leaves, which is how a query is cancelled. Its answer is at most :data:`MAX_ROWS` rows and
:data:`MAX_BYTES`, cut there and said so.

HOW IT IS PAGED. The whole answer is one kept answer of the pod's (`workbench.lancekit.answers`), under the statement, its
values and the versions it read, and a page is a slice of it. A replica that holds none runs the statement again, whose
rows and order the process makes the same where it can. Every page names the answer it is of by a digest of its rows, a
later page's request carries it, and rows that are not the same ones are refused (409): a page never quietly continues
another answer.
"""

from __future__ import annotations

import hashlib
import json
import logging
import math
import re
import subprocess
import threading
import time
from collections import Counter
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Annotated, Final, Literal
from uuid import uuid4

import lance
import pyarrow as pa
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from viewer.core.config import DERIVED_BUILD_BYTES
from viewer.services.query_process import GraphColumn, QueryJob, QueryOutcome, SourceTable, Value
from viewer.services.query_refusals import at_a_cell, engines_words, plan_refusal, said_plainly
from viewer.services.query_text import (
    MAX_QUERY_CHARS,
    NAMING,
    Language,
    Place,
    QueryRefused,
    find_name,
    named_tables,
    parameters,
    refuse_other_statements,
    states_an_order,
    without_comments,
)
from workbench.arrow_answers import with_metadata
from workbench.arrow_ipc import ArrowBodyError, decode_arrow_body
from workbench.child_process import ended, read_bounded, read_tail, spawn
from workbench.exceptions import ConflictError, ServiceUnavailableError, UnprocessableError
from workbench.lancekit.answers import AnswerKey, depends_on_the_moment, keyed_reads
from workbench.lancekit.cell_kinds import ColumnKind, column_kind, vector_dim
from workbench.lancekit.descriptor import GraphBinding
from workbench.lancekit.introspect import TableAt
from workbench.lancekit.read_at import MADE_AGAIN, VersionGoneError
from workbench.lancekit.read_summary import cut, read_apart
from workbench.lancekit.registry import LISTED_NOT_YOURS, DatasetHandle


log = logging.getLogger(__name__)

MiB: Final = 1024 * 1024
#: The most rows and bytes of Arrow one statement answers.
MAX_ROWS: Final = 10_000
MAX_BYTES: Final = 16 * MiB
#: The most rows one page of an answer holds.
MAX_PAGE: Final = 200
#: How long a statement may run, its tables' opens included; its process is killed this much later where the engine did not
#: stop it (a stop is taken between batches).
QUERY_SECONDS: Final = 15.0
KILL_GRACE_SECONDS: Final = 2.0
#: What the process may hold resident: the build slot's reserve less the answer, which this process holds beside it until
#: it is kept. Measured (`docs/PERFORMANCE.md` § Read-only SQL): a count, a filter, a grouping and a join of the
#: 10,000,000-row table took 192 to 290 MB, a grouping of every row 1.9 GB.
PROCESS_BYTES: Final = DERIVED_BUILD_BYTES - MAX_BYTES
#: How often the process's memory is read, seconds: a query grew by at most about 1 GB a second (#151), so it is stopped
#: within about 10 MB of its bound.
WATCH_SECONDS: Final = 0.01
_PAGE_SIZE: Final = 4096
#: The whole of the process's environment: what keeps its allocators small (`.docker/media.dockerfile`), and nothing of the
#: service's own.
PROCESS_ENVIRONMENT: Final = {
    "LANG": "C.UTF-8",
    "OPENBLAS_NUM_THREADS": "1",
    "MALLOC_ARENA_MAX": "2",
    "MALLOC_TRIM_THRESHOLD_": "131072",
    "MALLOC_MMAP_THRESHOLD_": "131072",
    "ARROW_DEFAULT_MEMORY_POOL": "system",
    "PYTHONDONTWRITEBYTECODE": "1",
}
#: What a storage option's name holds where it is a credential, or says the store is read with none.
_CREDENTIAL: Final = re.compile(r"access_key_id|skip_signature|token|service_account", re.IGNORECASE)
#: What a whole number and a decimal one are written as.
_WHOLE: Final = re.compile(r"[+-]?\d+")
_DECIMAL: Final = re.compile(r"[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?")


class Cancelled(Exception):
    """Every caller of the statement left, and its process was killed."""


class AnswerChanged(ConflictError):
    """The statement answered other rows this time than the ones the page asked for is a page of."""

    problem_type = "about:blank#query-answer-changed"


class Parameter(BaseModel):
    """A value for one of a statement's ``$names``: what a person typed, and what they say it is. It is read here alone, so a
    whole number too long for a browser's arrives as it was typed."""

    model_config = ConfigDict(extra="forbid")

    type: Literal["text", "integer", "number", "boolean"]
    value: str = Field(max_length=1000)


class AnswerRequest(BaseModel):
    """What a person asks: a statement, the values of its ``$names``, and which answer to it."""

    model_config = ConfigDict(extra="forbid")

    language: Language
    text: str = Field(min_length=1, max_length=MAX_QUERY_CHARS)
    parameters: dict[Annotated[str, Field(pattern=f"^{NAMING}{{1,64}}$")], Parameter] = Field(default_factory=dict, max_length=32)
    #: The answer an earlier page was of, as that page named it; none runs the statement, or answers what is kept of it.
    answer: str | None = Field(default=None, pattern=r"^[0-9a-f]{32}(\.[0-9a-f]{32})?$")


class QueryRequest(AnswerRequest):
    """One page of what a statement answers."""

    offset: int = Field(default=0, ge=0, le=MAX_ROWS)
    limit: int = Field(default=100, ge=1, le=MAX_PAGE)


class ResultColumn(BaseModel):
    """One column of an answer as the plain table shows one (`viewer.services.plain_rows.ColumnView`), found by its place:
    two may share a name."""

    name: str
    arrow_type: str
    kind: ColumnKind
    dim: int | None = None
    #: What it names of the graph a statement of Cypher asked.
    graph: GraphColumn | None = None


class QueryCut(BaseModel):
    """The bound that left rows out of the answer, and its value in words."""

    bound: str
    value: str


CUT_BY_ROWS: Final = QueryCut(bound="rows a query answers", value=f"{MAX_ROWS:,}")
CUT_BY_BYTES: Final = QueryCut(bound="size of a query's answer", value=f"{MAX_BYTES // MiB} MiB")


class QueryPage(BaseModel):
    """What a page of an answer is cut from, which its Arrow carries in its metadata's ``page``."""

    columns: list[ResultColumn]
    #: The rows the statement answered, at most :data:`MAX_ROWS`.
    total: int
    offset: int
    limit: int
    #: The answer, as a later page's request names it.
    answer: str
    #: The rows stand in the order the statement states, else in the order of their columns.
    ordered: bool
    cut: QueryCut | None = None
    #: Columns that hold media, which a ``*`` named, and are left out.
    left_out: list[str] = Field(default_factory=list)


class Query(BaseModel):
    """A statement about to run: its tables opened as its caller, and the key its answer is kept under."""

    model_config = ConfigDict(arbitrary_types_allowed=True)

    language: Language
    #: The statement as the engine is given it: its comments blank, so every place in it is the place in what was written.
    text: str
    values: dict[str, Value]
    tables: dict[str, lance.LanceDataset]
    graph: GraphBinding | None = None
    #: The columns of its answer that are read; all of them where none is named.
    only: list[str] = Field(default_factory=list)
    key: AnswerKey
    #: What tells this run of a statement whose answer depends on the moment (``now()``, ``random()``) from the next.
    run: str | None = None
    #: The dataset's tables that cannot be read, each with why, which a statement naming one is told: but those its caller
    #: may not read, which to a query are not there.
    unreadable: dict[str, str] = Field(default_factory=dict)


def _refuse_ambient_credentials(name: str, ds: lance.LanceDataset, options: Mapping[str, str]) -> None:
    scheme, _, rest = ds.uri.partition("://")
    if rest and scheme != "file" and not any(_CREDENTIAL.search(key) for key in options):
        raise QueryRefused(
            "source", f"{name} is read on the workbench's own identity at its store, which no query is given: this source's tables are not open to queries."
        )


def _value(name: str, given: Parameter | None, at: Place) -> Value:
    """What ``$name`` stands for, as the type it is said to be."""
    if given is None:
        raise QueryRefused("parameter", f"${name} has no value.", at=at)
    said = given.value.strip()
    match given.type:
        case "text":
            return given.value
        case "integer" if _WHOLE.fullmatch(said) and -(2**63) <= int(said) < 2**63:
            return int(said)
        case "number" if _DECIMAL.fullmatch(said) and math.isfinite(float(said)):
            return float(said)
        case "boolean" if said.casefold() in ("true", "false"):
            return said.casefold() == "true"
    must = {"integer": "a whole number", "number": "a number, as 1.5", "boolean": "true or false"}[given.type]
    raise QueryRefused("parameter", f"${name} is to be {must}, and “{given.value[:40]}” is not.", at=at)


def _graph_of(handle: DatasetHandle) -> GraphBinding:
    """The graph a statement of Cypher asks, all of whose tables the dataset holds."""
    described = handle.described()
    declared = described.declared
    if declared is None or declared.graph is None:
        if (why := described.why_without("graph")) is not None:
            raise QueryRefused("graph", f"This dataset’s graph cannot be asked: {why}.")
        raise QueryRefused("graph", "This dataset’s description declares no graph, so there is nothing to ask in Cypher.")
    if absent := handle.missing(declared.graph.tables()):
        raise QueryRefused("graph", f"The graph is not there to ask: the dataset holds no table {' and no table '.join(absent)}.")
    return declared.graph


def _tables_named(handle: DatasetHandle, text: str) -> list[str]:
    """The dataset's tables a statement of SQL names."""
    names = named_tables(text, handle.descriptor.tables)
    folded = [name.casefold() for name in names]
    if (twice := next((name for name in names if folded.count(name.casefold()) > 1), None)) is not None:
        raise QueryRefused("names", f"Two tables of this dataset are named {twice} but for their case, which SQL does not tell apart.")
    return names


def opened_query(handle: DatasetHandle, request: AnswerRequest, only: Sequence[str] = ()) -> Query:
    """``request``'s statement with the tables it may read opened as ``handle``'s caller, at the versions the read is made at;
    of one of SQL ``only`` those columns of its answer are read, all of them where none is named.

    Raises:
        QueryRefused: It is no read, waits for a value it was not given, or asks a graph the dataset does not hold.
    """
    language = request.language
    refuse_other_statements(request.text, language)
    given = {name.casefold(): value for name, value in request.parameters.items()}
    values = {name: _value(name, given.get(name.casefold()), at) for name, at in parameters(request.text, language).items()}
    graph = _graph_of(handle) if language is Language.CYPHER else None
    run = None
    # Cypher's functions of the moment are none of the engine's (its `docs/cypher.md` § Functions).
    if graph is None and depends_on_the_moment(request.text):
        run = request.answer.partition(".")[2] if request.answer else ""
        run = run or uuid4().hex
    names = graph.tables() if graph is not None else _tables_named(handle, request.text)
    tables, key = keyed_reads(handle, names, "query", language, request.text, values, run, *only)
    return Query(
        language=language,
        text=without_comments(request.text, language),
        values=values,
        tables=tables,
        graph=graph,
        key=key,
        run=run,
        only=list(only) if language is Language.SQL else [],
        unreadable={name: why for name, why in handle.descriptor.unreadable.items() if why != LISTED_NOT_YOURS},
    )


def _job(query: Query) -> QueryJob:
    tables = []
    for name, ds in query.tables.items():
        at = TableAt.of(ds)
        options = {key: str(value) for key, value in (ds.initial_storage_options or {}).items() if key != "expires_at_millis"}
        _refuse_ambient_credentials(name, ds, options)
        tables.append(SourceTable(name=name, uri=ds.uri, version=at.version, committed_at=at.committed_at, storage_options=options))
    return QueryJob(
        language=query.language,
        text=query.text,
        values=query.values,
        tables=tables,
        graph=query.graph,
        only=query.only,
        ordered=states_an_order(query.text, query.language),
        max_rows=MAX_ROWS,
        max_bytes=MAX_BYTES,
        seconds=QUERY_SECONDS,
    )


def _resident(pid: int) -> int:
    """What process ``pid`` holds resident; 0 once it has ended."""
    try:
        return int(Path(f"/proc/{pid}/statm").read_text(encoding="ascii").split()[1]) * _PAGE_SIZE
    except (OSError, IndexError):
        return 0


def _watch(child: subprocess.Popen[bytes], stop: threading.Event) -> None:
    """Wait for ``child`` to end, or raise at the first bound it passes."""
    deadline = time.monotonic() + QUERY_SECONDS + KILL_GRACE_SECONDS
    while child.poll() is None:
        if stop.wait(WATCH_SECONDS):
            raise Cancelled
        if time.monotonic() > deadline:
            raise _deadline()
        if _resident(child.pid) > PROCESS_BYTES:
            raise QueryRefused(
                "memory",
                f"The query needed more than the {PROCESS_BYTES // MiB} MiB of memory one may hold, and was stopped. Ask for fewer columns or rows, or group by a column with fewer values.",
            )


def _deadline() -> QueryRefused:
    return QueryRefused(
        "deadline", f"The query did not end within {QUERY_SECONDS:g} s, the longest one may run, and was stopped. Narrow what it reads with a WHERE."
    )


def _answered(job: QueryJob, stop: threading.Event) -> tuple[QueryOutcome, bytes]:
    """What ``job``'s process answered: how it ended, and its rows' Arrow stream."""
    child = spawn("viewer.services.query_process", env=PROCESS_ENVIRONMENT)
    if child.stdin is None or child.stdout is None or child.stderr is None:
        raise TypeError("a query's process is started with its three pipes")
    heard: dict[str, bytes | None] = {}
    stdout, stderr = child.stdout, child.stderr
    # Its rows at their bound, their framing and the outcome's line; a wide answer's schema is counted by the last MiB.
    limit = MAX_BYTES + 2 * MiB
    readers = [
        threading.Thread(target=lambda: heard.update(answer=read_bounded(stdout, limit)), daemon=True),
        threading.Thread(target=read_tail, args=(stderr,), daemon=True),
    ]
    try:
        for reader in readers:
            reader.start()
        try:
            with child.stdin as stdin:
                stdin.write(job.model_dump_json().encode())
        except BrokenPipeError:
            pass  # It ended before it read its job; how is read below.
        _watch(child, stop)
    finally:
        child.kill()
        child.wait()
        for reader in readers:
            reader.join()
        stdout.close()
        stderr.close()
    line, _, body = (heard.get("answer") or b"").partition(b"\n")
    try:
        return QueryOutcome.model_validate_json(line), body
    except ValidationError as exc:
        # Its last words are not logged: a crash repeats what it was given and read, a person's statement and the cells.
        log.warning("query_failed", extra={"ended": ended(child.returncode)})
        raise QueryRefused("ended", f"The query’s process ended without an answer, {ended(child.returncode)}.") from exc


#: What the engine's words hold where they are about a table's files and not the statement: a location, or a file of its, or
#: the line of Lance's own source that every error of Lance's which names a path ends with (pylance 15.0.0).
_ABOUT_A_STORE: Final = re.compile(r"://|LanceError|\.lance\b|\.rs:\d")
#: Why a store was not read, as it is logged: those of these the engine says, and no other word of its, which may be a cell's
#: or what a person typed.
_WHY_UNREAD: Final = ("not found", "forbidden", "service unavailable", "internal server error", "error sending request", "timed out")


def _run_refusal(query: Query, message: str) -> Exception:
    """A failure while the rows were read: the engine's words where they are about the statement or a cell, and none of them
    where they are about a store, whose words name locations."""
    if (cell := at_a_cell(message)) is not None:
        return QueryRefused("run", cell)
    if (column := re.search(r'No field named "([^"]*`[^"]*)"', message)) is not None:
        where = find_name(query.text, query.language, column[1])
        return QueryRefused("run", f"The column {column[1]} is not read here: its name holds a backtick.", at=where)
    words = engines_words(message)
    if _ABOUT_A_STORE.search(words):
        why = [said for said in _WHY_UNREAD if said in message.casefold()]
        log.warning("query_read_failed", extra={"tables": {name: ds.uri for name, ds in query.tables.items()}, "why": why})
        return ServiceUnavailableError("a table the query reads could not be read from its store", headers={"Retry-After": "5"})
    return QueryRefused("run", said_plainly(message))


def run_query(query: Query, stop: threading.Event) -> pa.Table:
    """The whole answer of ``query``, its :class:`QueryPage` as its metadata (of all its rows).

    Raises:
        Cancelled: ``stop`` was set: nobody waits for it.
        QueryRefused: The engine could not plan or run it, or it passed a bound.
        VersionGoneError: A table was made again since the caller opened it.
        ServiceUnavailableError: A table could not be read from its store.
    """
    outcome, body = read_apart("query", None, lambda: _answered(_job(query), stop))
    if outcome.failed == "gone":
        raise VersionGoneError(outcome.detail, int(query.tables[outcome.detail].version), MADE_AGAIN)
    if outcome.failed == "deadline":
        raise _deadline()
    if outcome.failed == "row":
        raise QueryRefused("bytes", f"One row of the answer holds more than the {MAX_BYTES // MiB} MiB an answer may. Ask for fewer columns.")
    if outcome.failed == "media":
        named = outcome.detail
        if query.graph is not None and not named:
            raise QueryRefused(
                "media",
                "This would answer a whole node, relationship or path of a table that holds media, which a query does not read. Ask for properties, as in a.name.",
            )
        raise QueryRefused(
            "media",
            f"{named or 'A column this query answers'} holds media, which a query does not read. Its rows' other columns can be asked for.",
            at=find_name(query.text, query.language, named) if named else None,
        )
    if outcome.failed == "plan":
        raise plan_refusal(query.text, outcome.detail, query.graph, query.unreadable)
    if outcome.failed == "run":
        raise _run_refusal(query, outcome.detail)
    try:
        table = decode_arrow_body(body, max_bytes=MAX_BYTES + 2 * MiB, framing="stream")
    except ArrowBodyError as exc:
        log.warning("query_answer_unreadable", extra={"error_class": type(exc.__cause__ or exc).__name__})
        raise QueryRefused("ended", "The query answered values the workbench cannot show. Cast them to text or to numbers.") from exc
    digest = hashlib.sha256(body).hexdigest()[:32]
    page = QueryPage(
        columns=[
            ResultColumn(name=field.name, arrow_type=str(field.type), kind=column_kind(field), dim=vector_dim(field), graph=outcome.graph.get(i))
            for i, field in enumerate(table.schema)
        ],
        total=table.num_rows,
        offset=0,
        limit=table.num_rows,
        answer=digest if query.run is None else f"{digest}.{query.run}",
        ordered=states_an_order(query.text, query.language),
        cut={"rows": CUT_BY_ROWS, "bytes": CUT_BY_BYTES}[outcome.cut] if outcome.cut else None,
        left_out=outcome.left_out,
    )
    if page.cut is not None:
        cut(page.cut.bound, page.cut.value)
    return with_metadata(table, page=page.model_dump(mode="json"))


#: What a statement is written with so that every run of it answers the same rows (`docs/design/data-path.md` § 11).
_THE_SAME_EACH_TIME: Final = {
    Language.SQL: "an ORDER BY that tells every row apart, in array_agg too",
    Language.CYPHER: "an ORDER BY that tells every row apart, before a collect too, and a LIMIT in each part of a UNION ALL",
}


def told_of(answer: pa.Table, request: AnswerRequest) -> QueryPage:
    """What ``answer`` (:func:`run_query`) says of itself.

    Raises:
        AnswerChanged: It is not the one ``request`` names.
    """
    page = QueryPage.model_validate(json.loads((answer.schema.metadata or {})[b"page"]))
    if request.answer is not None and request.answer != page.answer:
        if "." in request.answer:
            raise AnswerChanged("What the query answers depends on the moment it runs, and its last answer is no longer kept. Run it again for a new one.")
        how = _THE_SAME_EACH_TIME[request.language]
        raise AnswerChanged(f"The query answered other rows this time than before. Run it again; with {how}, it answers the same ones.")
    return page


def item_keys(answer: pa.Table, keys: Sequence[str]) -> pa.Table:
    """The columns ``keys`` of ``answer``, which name an item.

    Raises:
        UnprocessableError: It lacks one of them, or holds one twice.
    """
    by = f"an answer names items by {' and '.join(keys)}, and this one has"
    held = answer.column_names
    if lacking := [name for name in keys if name not in held]:
        raise UnprocessableError(f"{by} no {' and no '.join(lacking)}")
    if twice := [name for name in keys if held.count(name) > 1]:
        raise UnprocessableError(f"{by} two columns named {' and '.join(twice)}: leave one out, or rename it with AS")
    return answer.select(keys)


def require_continued(again: pa.Table, held: pa.Table, page: QueryPage) -> None:
    """Hold ``again``, what a statement answered of some columns when it was run once more, to ``held``, those columns of the
    rows its answer (``page``) held before its bytes cut it: they are the first of ``again`` in the same order. Where the
    statement states no order an answer stands in its columns', which are fewer now, so each is among them.

    Raises:
        AnswerChanged: They are not.
    """
    now, before = ([tuple(row.values()) for row in table.to_pylist()] for table in (again, held))
    if now[: len(before)] != before if page.ordered else not Counter(before) <= Counter(now):
        raise AnswerChanged(
            "The query gives other rows each time it is run, so the items of its longer answer are not the ones listed. "
            f"With {_THE_SAME_EACH_TIME[Language.SQL]}, it gives the same ones."
        )


def page_of(answer: pa.Table, request: QueryRequest) -> pa.Table:
    """The page ``request`` asks for, of ``answer`` (:func:`run_query`).

    Raises:
        AnswerChanged: ``answer`` is not the one the request's earlier page was of.
    """
    page = told_of(answer, request)
    rows = answer.slice(request.offset, request.limit)
    return with_metadata(rows, page=page.model_copy(update={"offset": request.offset, "limit": request.limit}).model_dump(mode="json"))


__all__ = [
    "MAX_BYTES",
    "MAX_PAGE",
    "MAX_ROWS",
    "PROCESS_BYTES",
    "PROCESS_ENVIRONMENT",
    "QUERY_SECONDS",
    "AnswerChanged",
    "AnswerRequest",
    "Cancelled",
    "Query",
    "QueryPage",
    "QueryRequest",
    "item_keys",
    "opened_query",
    "page_of",
    "require_continued",
    "run_query",
    "told_of",
]
