"""A person's read-only SQL over a dataset's tables, run as them and within bounds (`docs/design/data-path.md` §11, ADR 0049).

WHAT IT MAY READ. The dataset's own tables, each through the caller's own open of it, at the versions the page reads: the
statement's process (`viewer.services.sql_process`) is handed those of them it names and nothing else, so a table the
caller may not read, one of another dataset, a path, a URL and the engine's own catalog are all names the engine does not
find, in the same words. The process holds the storage credentials those opens were vended, no other, and none of the
service's own identity: a table on an object store that vended none, which the service would read as itself, is refused.
A column that holds media is answered by no statement: its cell names where the media lies.

WHAT IT MAY COST. One derived build slot (`viewer.core.config.DERIVED_BUILD_BYTES`), which the process and its answer
here divide: it is killed at :data:`PROCESS_BYTES` resident, at :data:`QUERY_SECONDS` and :data:`KILL_GRACE_SECONDS`
more, and when its caller leaves, which is how a query is cancelled. Its answer is at most :data:`MAX_ROWS` rows and
:data:`MAX_BYTES`, cut there and said so.

HOW IT IS PAGED. The whole answer is one kept answer of the pod's (`workbench.lancekit.answers`), under the statement and
the versions it read, and a page is a slice of it. A replica that holds none runs the statement again, whose rows and
order the process makes the same where it can. Every page names the answer it is of by a digest of its rows, a later
page's request carries it, and rows that are not the same ones are refused (409): a page never quietly continues
another answer.
"""

from __future__ import annotations

import hashlib
import json
import logging
import re
import subprocess
import threading
import time
from collections.abc import Mapping
from pathlib import Path
from typing import Final
from uuid import uuid4

import lance
import pyarrow as pa
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from viewer.core.config import DERIVED_BUILD_BYTES
from viewer.services.plain_rows import ColumnKind, column_kind
from viewer.services.sql_process import SqlJob, SqlOutcome, SqlTable
from viewer.services.sql_text import MAX_SQL_CHARS, QueryRefused, find_name, named_tables, place, refuse_other_statements, states_an_order
from workbench.arrow_answers import with_metadata
from workbench.arrow_ipc import ArrowBodyError, decode_arrow_body
from workbench.child_process import ended, read_bounded, read_tail, spawn
from workbench.exceptions import ConflictError, ServiceUnavailableError
from workbench.lancekit.answers import AnswerKey, TableRead, dataset_of, depends_on_the_moment, request_digest
from workbench.lancekit.introspect import TableAt
from workbench.lancekit.read_at import MADE_AGAIN, VersionGoneError
from workbench.lancekit.read_summary import cut, unmeasured
from workbench.lancekit.registry import DatasetHandle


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
#: The most characters of the engine's own words an answer repeats.
_WORDS: Final = 600


class Cancelled(Exception):
    """Every caller of the statement left, and its process was killed."""


class AnswerChanged(ConflictError):
    """The statement answered other rows this time than the ones the page asked for is a page of."""

    problem_type = "about:blank#query-answer-changed"


class QueryRequest(BaseModel):
    """What a person asks: a statement, and which page of its answer."""

    model_config = ConfigDict(extra="forbid")

    sql: str = Field(min_length=1, max_length=MAX_SQL_CHARS)
    offset: int = Field(default=0, ge=0, le=MAX_ROWS)
    limit: int = Field(default=100, ge=1, le=MAX_PAGE)
    #: The answer an earlier page was of, as that page named it; none runs the statement, or answers what is kept of it.
    answer: str | None = Field(default=None, pattern=r"^[0-9a-f]{32}(\.[0-9a-f]{32})?$")


class ResultColumn(BaseModel):
    """One column of an answer as the plain table shows one (`viewer.services.plain_rows.ColumnView`), found by its place:
    two may share a name."""

    name: str
    arrow_type: str
    kind: ColumnKind
    dim: int | None = None


class QueryCut(BaseModel):
    """The bound that left rows out of the answer, and its value in words."""

    bound: str
    value: str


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
    #: Columns a ``*`` named that hold media, and are left out.
    left_out: list[str] = Field(default_factory=list)


class Query(BaseModel):
    """A statement about to run: its tables opened as its caller, and the key its answer is kept under."""

    model_config = ConfigDict(arbitrary_types_allowed=True)

    sql: str
    tables: dict[str, lance.LanceDataset]
    key: AnswerKey
    #: What tells this run of a statement whose answer depends on the moment (``now()``, ``random()``) from the next.
    run: str | None = None


def _refuse_ambient_credentials(name: str, ds: lance.LanceDataset, options: Mapping[str, str]) -> None:
    scheme, _, rest = ds.uri.partition("://")
    if rest and scheme != "file" and not any(_CREDENTIAL.search(key) for key in options):
        raise QueryRefused(
            "source", f"{name} is read on the workbench's own identity at its store, which no query is given: this source's tables are not open to SQL."
        )


def opened_query(handle: DatasetHandle, request: QueryRequest) -> Query:
    """``request``'s statement with the tables it names opened as ``handle``'s caller, at the versions the read is made at.

    Raises:
        QueryRefused: It is no read, or a table's storage gives a query no credential of its own.
    """
    refuse_other_statements(request.sql)
    names = named_tables(request.sql, handle.descriptor.tables)
    folded = [name.casefold() for name in names]
    if (twice := next((name for name in names if folded.count(name.casefold()) > 1), None)) is not None:
        raise QueryRefused("names", f"Two tables of this dataset are named {twice} but for their case, which SQL does not tell apart.")
    tables = {name: handle.dataset(name) for name in names}
    run = None
    if depends_on_the_moment(request.sql):
        run = request.answer.partition(".")[2] if request.answer else ""
        run = run or uuid4().hex
    reads = tuple(TableRead.of(handle.qualified_table(name), ds) for name, ds in tables.items())
    return Query(
        sql=request.sql, tables=tables, run=run, key=AnswerKey(dataset=dataset_of(handle), reads=reads, request=request_digest("query", request.sql, run))
    )


def _job(query: Query) -> SqlJob:
    tables = []
    for name, ds in query.tables.items():
        at = TableAt.of(ds)
        options = {key: str(value) for key, value in (ds.initial_storage_options or {}).items() if key != "expires_at_millis"}
        _refuse_ambient_credentials(name, ds, options)
        tables.append(SqlTable(name=name, uri=ds.uri, version=at.version, committed_at=at.committed_at, storage_options=options))
    return SqlJob(sql=query.sql, tables=tables, ordered=states_an_order(query.sql), max_rows=MAX_ROWS, max_bytes=MAX_BYTES, seconds=QUERY_SECONDS)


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


def _answered(job: SqlJob, stop: threading.Event) -> tuple[SqlOutcome, bytes]:
    """What ``job``'s process answered: how it ended, and its rows' Arrow stream."""
    child = spawn("viewer.services.sql_process", env=PROCESS_ENVIRONMENT)
    if child.stdin is None or child.stdout is None or child.stderr is None:
        raise TypeError("a query's process is started with its three pipes")
    heard: dict[str, bytes | None] = {}
    stdout, stderr = child.stdout, child.stderr
    # Its rows at their bound, their framing and the outcome's line; a wide answer's schema is counted by the last MiB.
    limit = MAX_BYTES + 2 * MiB
    readers = [
        threading.Thread(target=lambda: heard.update(answer=read_bounded(stdout, limit)), daemon=True),
        threading.Thread(target=lambda: heard.update(errors=read_tail(stderr)), daemon=True),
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
        return SqlOutcome.model_validate_json(line), body
    except ValidationError as exc:
        log.warning("query_failed", extra={"ended": ended(child.returncode), "stderr": (heard.get("errors") or b"").decode("utf-8", "replace")})
        raise QueryRefused("ended", f"The query’s process ended without an answer, {ended(child.returncode)}.") from exc


#: What the engine wraps its words in, the outermost first (lance-csr 0.20.0).
_WRAPPERS: Final = re.compile(
    r"^(?:Query (?:planning|execution) error: |Failed to (?:collect|plan)[^:]*: |SQL planning error: |SQL error: |Error during planning: |Execution error: |External error: |Schema error: |Arrow error: )+"
)
_PARSER_PLACE: Final = re.compile(r"\s*at Line: (\d+), Column: (\d+)")
_PARSER: Final = re.compile(r'^(?:ParserError|TokenizerError)\("(.*)"\)$', re.DOTALL)
#: What the engine's words hold where they are about a table's files and not the statement: a location, or a file of its.
_ABOUT_A_STORE: Final = re.compile(r"://|LanceError|\.lance\b|\.rs:\d")
#: The name the engine did not find, in each of its ways of saying so.
_UNKNOWN: Final = re.compile(r"(?:table '([^']+)' not found|No field named ([^\s]+?)\.?(?:\s|$)|Invalid function '([^']+)')")


def _said(words: str) -> str:
    """The engine's words as a sentence, at most :data:`_WORDS` characters."""
    line = " ".join(words.split())[:_WORDS]
    return f"{line[:1].upper()}{line[1:]}{'' if line.endswith(('.', '?', '…')) else '.'}"


def _plan_refusal(sql: str, message: str) -> QueryRefused:
    """The engine's refusal to plan ``sql``, in its own words less what it wraps them in, and the place in the text they are
    about: the parser's own, or where the name it did not find stands."""
    words = _WRAPPERS.sub("", message.strip()).replace("datafusion.public.", "").replace("datafusion.", "")
    if (parser := _PARSER.match(words)) is not None:
        words = parser[1].replace('\\"', '"')
    at = None
    if (found := _PARSER_PLACE.search(words)) is not None:
        line, column = int(found[1]), int(found[2])
        lines = sql.split("\n")
        if 1 <= line <= len(lines):
            start = sum(len(text) + 1 for text in lines[: line - 1]) + column - 1
            token = re.match(r"\w+|.", sql[start:], re.DOTALL)
            at = place(sql, start, len(token[0]) if token else 1)
        words = _PARSER_PLACE.sub("", words)
    elif (unknown := _UNKNOWN.search(words)) is not None:
        name = next(group for group in unknown.groups() if group).replace('"', "")
        at = find_name(sql, name.rsplit(".", 1)[-1])
    if words.startswith("RecursionLimitExceeded"):
        words = "The query is nested too deeply to be read"
    return QueryRefused("plan", _said(words), at=at)


def _run_refusal(query: Query, message: str) -> Exception:
    """A failure while the rows were read: the engine's words where they are about the statement (a division by zero), and
    none of them where they are about a store, whose words name locations."""
    words = _WRAPPERS.sub("", message.strip())
    if _ABOUT_A_STORE.search(words) or any(ds.uri.removeprefix("file://") in words for ds in query.tables.values()):
        log.warning("query_read_failed", extra={"tables": sorted(query.tables), "error": message[:_WORDS]})
        return ServiceUnavailableError("a table the query reads could not be read from its store", headers={"Retry-After": "5"})
    return QueryRefused("run", _said(words))


def run_query(query: Query, stop: threading.Event) -> pa.Table:
    """The whole answer of ``query``, its :class:`QueryPage` as its metadata (of all its rows).

    Raises:
        Cancelled: ``stop`` was set: nobody waits for it.
        QueryRefused: The engine could not plan or run it, or it passed a bound.
        VersionGoneError: A table was made again since the caller opened it.
        ServiceUnavailableError: A table could not be read from its store.
    """
    # What the process read is counted by nothing here.
    unmeasured()
    outcome, body = _answered(_job(query), stop)
    if outcome.failed == "gone":
        raise VersionGoneError(outcome.detail, int(query.tables[outcome.detail].version), MADE_AGAIN)
    if outcome.failed == "deadline":
        raise _deadline()
    if outcome.failed == "row":
        raise QueryRefused("bytes", f"One row of the answer holds more than the {MAX_BYTES // MiB} MiB an answer may. Ask for fewer columns.")
    if outcome.failed == "media":
        named = outcome.detail
        raise QueryRefused(
            "media",
            f"{named or 'A column this query answers'} holds media, which a query does not read. Its rows' other columns can be asked for.",
            at=find_name(query.sql, named) if named else None,
        )
    if outcome.failed == "plan":
        raise _plan_refusal(query.sql, outcome.detail)
    if outcome.failed == "run":
        raise _run_refusal(query, outcome.detail)
    try:
        table = decode_arrow_body(body, max_bytes=MAX_BYTES + 2 * MiB, framing="stream")
    except ArrowBodyError as exc:
        log.warning("query_answer_unreadable", extra={"error": str(exc)})
        raise QueryRefused("ended", "The query answered values the workbench cannot show. Cast them to text or to numbers.") from exc
    digest = hashlib.sha256(body).hexdigest()[:32]
    left_out_by = {"rows": QueryCut(bound="rows a query answers", value=f"{MAX_ROWS:,}"), "bytes": QueryCut(bound="size of a query's answer", value="16 MiB")}
    page = QueryPage(
        columns=[
            ResultColumn(name=field.name, arrow_type=str(field.type), kind=(kind := column_kind(field)), dim=_dim(kind, field.type)) for field in table.schema
        ],
        total=table.num_rows,
        offset=0,
        limit=table.num_rows,
        answer=digest if query.run is None else f"{digest}.{query.run}",
        ordered=states_an_order(query.sql),
        cut=left_out_by[outcome.cut] if outcome.cut else None,
        left_out=outcome.left_out,
    )
    if page.cut is not None:
        cut(page.cut.bound, page.cut.value)
    return with_metadata(table, page=page.model_dump(mode="json"))


def _dim(kind: ColumnKind, t: pa.DataType) -> int | None:
    return t.list_size if kind is ColumnKind.VECTOR and pa.types.is_fixed_size_list(t) else None


def page_of(answer: pa.Table, request: QueryRequest) -> pa.Table:
    """The page ``request`` asks for, of ``answer`` (:func:`run_query`).

    Raises:
        AnswerChanged: ``answer`` is not the one the request's earlier page was of.
    """
    page = QueryPage.model_validate(json.loads((answer.schema.metadata or {})[b"page"]))
    if request.answer is not None and request.answer != page.answer:
        raise AnswerChanged(
            "The query answered other rows this time than the page before. Run it again; with an ORDER BY that tells every row apart it answers the same ones."
        )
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
    "Cancelled",
    "Query",
    "QueryPage",
    "QueryRequest",
    "opened_query",
    "page_of",
    "run_query",
]
