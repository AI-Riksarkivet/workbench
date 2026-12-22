"""One SQL statement, in a process of its own: ``python -m viewer.services.sql_process`` (ADR 0049).

`viewer.services.sql_query` starts one of these per statement, hands it a :class:`SqlJob` on stdin and kills it past its
memory, its time or its caller's patience. What it is given is what it can reach: the statement, and for each of the
dataset's tables the statement names, its location, the version to read and the credentials the caller's own open of that
table was vended. It has none of the service's environment, no login and no other table's credentials.

The engine is lance-csr's ``SqlEngine`` over tables opened by their locations, so each scan reads the columns and rows
the statement needs (measured, `docs/PERFORMANCE.md` § Read-only SQL over a dataset's tables), on a disk and on an object
store. It answers one line of JSON (:class:`SqlOutcome`) and, where rows were read, an Arrow IPC stream of them, at most
the job's rows and bytes.

THE SAME STATEMENT AT THE SAME VERSIONS ANSWERS THE SAME ROWS IN THE SAME ORDER, as far as this process can make it so,
since a later page of an answer may be read by running the statement again on another replica. SQL without an ORDER BY
has no order, and on every core of a host the engine hands a grouping, a join or a union over in another order each time.
On one core it hands them over the same way (measured 2026-12-22 on lance-csr 0.20.0 over 500 fragments, three processes
each: a scan, a filter, a grouping, a join, a DISTINCT and an ORDER BY with ties), but not a ``UNION ALL``. So the process
runs on one core, and rows no ORDER BY ordered are ordered by their columns, left to right. What neither holds (which rows
of a union are within a cut) the caller tells by the answer's digest and refuses (`viewer.services.sql_query`).
"""

from __future__ import annotations

import hashlib
import os
import random
import re
import resource
import sys
import time
from typing import Final, Literal

import pyarrow as pa
import pyarrow.compute as pc
from pydantic import AwareDatetime, BaseModel, ConfigDict, Field

from viewer.services.sql_text import at_most


#: The names a blob column's descriptor is answered under, whose location a reader is never told
#: (`viewer.services.plain_rows`).
_BLOB_LOCATION: Final = "blob_uri"

#: The column the engine's planner found in no table (lance-csr 0.20.0: ``No field named chunks.image.``).
_MISSING: Final = re.compile(r"No field named (\S+?)\.?(?:\s|$)")

_TIMED_OUT: Final = "Query timeout exceeded"

#: What the engine is given where the statement names no table of the dataset: it refuses to start with none.
_NO_TABLES: Final = {"no_table": pa.table({"nothing": pa.array([], pa.int8())})}

Failure = Literal["plan", "media", "deadline", "row", "run", "gone"]


class SqlTable(BaseModel):
    """One table the statement may read: its name in the dataset, where it lies, the version, and the storage options the
    caller's open of it holds."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    name: str
    uri: str
    version: int
    committed_at: AwareDatetime
    storage_options: dict[str, str] = Field(default_factory=dict, repr=False)


class SqlJob(BaseModel):
    """What one process runs, and its bounds."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    sql: str
    tables: list[SqlTable]
    #: The statement orders its rows itself.
    ordered: bool
    max_rows: int
    max_bytes: int
    seconds: float


class SqlOutcome(BaseModel):
    """How it ended: rows (their stream follows), or why there are none."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    failed: Failure | None = None
    #: The engine's own words of a failure, or the table that is gone.
    detail: str = ""
    #: More rows than :attr:`SqlJob.max_rows`, or more bytes than :attr:`SqlJob.max_bytes`, followed the ones answered.
    cut: Literal["rows", "bytes"] | None = None
    #: The columns that hold media, which a ``SELECT *`` leaves out.
    left_out: list[str] = Field(default_factory=list)


class _Failed(Exception):
    def __init__(self, failed: Failure, detail: str = "") -> None:
        super().__init__(detail)
        self.outcome = SqlOutcome(failed=failed, detail=detail)


def _plain(t: pa.DataType) -> pa.DataType:
    """``t`` as the wire answers it: the engine's string and binary views as strings and binary at any depth, and a column
    of nothing but nulls as text (the wire's reader takes no type that stores nothing a value)."""
    if pa.types.is_string_view(t) or pa.types.is_null(t):
        return pa.string()
    if pa.types.is_binary_view(t):
        return pa.binary()
    if pa.types.is_struct(t):
        return pa.struct([field.with_type(_plain(field.type)) for field in t])
    if pa.types.is_large_list(t):
        return pa.large_list(t.value_field.with_type(_plain(t.value_type)))
    if pa.types.is_fixed_size_list(t):
        return pa.list_(t.value_field.with_type(_plain(t.value_type)), t.list_size)
    if pa.types.is_list(t) or pa.types.is_list_view(t):
        return pa.list_(t.value_field.with_type(_plain(t.value_type)))
    return t


def _names_a_location(t: pa.DataType) -> bool:
    if pa.types.is_struct(t):
        return any(field.name == _BLOB_LOCATION or _names_a_location(field.type) for field in t)
    if pa.types.is_map(t):
        return _names_a_location(t.key_type) or _names_a_location(t.item_type)
    return _names_a_location(t.value_type) if pa.types.is_nested(t) and hasattr(t, "value_type") else False


def _shown(schema: pa.Schema, media: dict[str, list[str]], planned: pa.Schema) -> tuple[list[int], list[str]]:
    """Which of the answer's columns are shown, and the names of those left out because they hold media.

    ``planned`` is the answer's schema with the media columns taken out of the tables: what is in it named none of them, so
    a column beyond it is one a ``*`` brought.
    """
    held = {name for names in media.values() for name in names}
    shown = [i for i, field in enumerate(schema) if not (field.name in held and pa.types.is_struct(field.type))]
    if len(shown) != len(planned) or any(_names_a_location(schema.field(i).type) for i in shown):
        raise _Failed("media", "")
    return shown, sorted({field.name for i, field in enumerate(schema) if i not in shown})


def _width(t: pa.DataType) -> int:
    """The bytes a value of ``t`` takes whatever it is: all of a number's or a vector's, none of a text's."""
    if pa.types.is_fixed_size_list(t):
        return t.list_size * _width(t.value_type)
    if pa.types.is_struct(t):
        return sum(_width(field.type) for field in t)
    return t.bit_width // 8 if pa.types.is_primitive(t) or pa.types.is_decimal(t) else 0


def _asked_for_no_more(job: SqlJob, planned: pa.Schema) -> str:
    """The job's statement asking the engine for one row past what its bounds let through, so the cut is still seen.

    The engine reads ahead of what is taken from it: ten rows of a table with three 2,048-number vectors cost what its first
    85,000 do, 2 GB (measured 2026-12-22 on lance-csr 0.20.0), while a statement that ends sooner reads less (318 MB for 690
    rows, near what 16 MiB holds of them)."""
    width = sum(_width(field.type) for field in planned)
    return at_most(job.sql, min(job.max_rows, job.max_bytes // max(1, width)) + 1) or job.sql


def _fitting(batch: pa.RecordBatch, room: int) -> int:
    """How many of ``batch``'s first rows hold at most ``room`` bytes."""
    low, high = 0, batch.num_rows
    while low < high:
        middle = (low + high + 1) // 2
        if batch.slice(0, middle).nbytes <= room:
            low = middle
        else:
            high = middle - 1
    return low


def _read(reader: pa.RecordBatchReader, shown: list[int], job: SqlJob) -> tuple[pa.Table, Literal["rows", "bytes"] | None]:
    """The answer up to the job's bounds, and which of them cut it."""
    schema = pa.schema([pa.field(str(at), _plain(reader.schema.field(i).type)) for at, i in enumerate(shown)])
    held: list[pa.RecordBatch] = []
    rows = size = 0
    cut: Literal["rows", "bytes"] | None = None
    for batch in reader:
        columns = [batch.column(i).cast(field.type) for i, field in zip(shown, schema, strict=True)]
        taken = pa.RecordBatch.from_arrays(columns, schema=schema)
        if rows + taken.num_rows > job.max_rows:
            taken, cut = taken.slice(0, job.max_rows - rows), "rows"
        if size + taken.nbytes > job.max_bytes:
            taken, cut = taken.slice(0, _fitting(taken, job.max_bytes - size)), "bytes"
            if rows + taken.num_rows == 0:
                raise _Failed("row")
        held.append(taken)
        rows, size = rows + taken.num_rows, size + taken.nbytes
        if cut is not None:
            break
    return pa.Table.from_batches(held, schema=schema), cut


def _digests(column: pa.ChunkedArray) -> pa.Array:
    """A digest of each value of ``column``, none of a null: what tells its values apart in an order that is the same
    wherever it is made. Written as text, 1,024 vectors of 4,096 numbers took 260 MB."""
    made: list[bytes | None] = []
    for chunk in column.chunks:
        t = chunk.type
        numbers = chunk.values if pa.types.is_fixed_size_list(t) else None
        if numbers is not None and pa.types.is_primitive(numbers.type) and numbers.type.bit_width >= 8 and numbers.null_count == 0:
            width = t.list_size * numbers.type.bit_width // 8
            start = numbers.offset * numbers.type.bit_width // 8 + chunk.offset * width
            held = memoryview(numbers.buffers()[1])
            made += [hashlib.sha256(held[start + at * width : start + (at + 1) * width]).digest() if chunk[at].is_valid else None for at in range(len(chunk))]
        else:
            # As Arrow writes it: a time to the nanosecond is one Python holds none of.
            made += [hashlib.sha256(chunk.slice(at, 1).to_string(window=1 << 30).encode()).digest() if chunk[at].is_valid else None for at in range(len(chunk))]
    return pa.array(made, pa.binary())


def _by_its_columns(table: pa.Table) -> pa.Table:
    """``table``'s rows ordered by its columns, left to right, nulls last; a column Arrow does not order (a list, a struct)
    by a digest of its values. Rows alike in every column are the same row."""
    keys = {}
    for at, column in enumerate(table.columns):
        t = column.type
        orders = pa.types.is_primitive(t) or pa.types.is_string(t) or pa.types.is_large_string(t) or pa.types.is_binary(t) or pa.types.is_decimal(t)
        keys[str(at)] = column if orders and not pa.types.is_interval(t) else _digests(column)
    if not keys or table.num_rows < 2:
        return table
    return table.take(pc.call_function("sort_indices", [pa.table(keys)], pc.SortOptions([(name, "ascending") for name in keys])))


def run(job: SqlJob) -> tuple[SqlOutcome, pa.Table | None]:
    """The job's rows, or why there are none."""
    started = time.monotonic()
    import lance
    from lance_csr import SqlEngine

    from workbench.lancekit.blobs import is_blob_field
    from workbench.lancekit.introspect import committed_at

    opened: dict[str, lance.LanceDataset] = {}
    for table in job.tables:
        try:
            ds = lance.dataset(table.uri, version=table.version, storage_options=table.storage_options or None)
        except (OSError, ValueError) as exc:
            raise _Failed("run", str(exc)) from exc
        if committed_at(ds) != table.committed_at:
            raise _Failed("gone", table.name)
        opened[table.name] = ds
    media = {name: held for name, ds in opened.items() if (held := [field.name for field in ds.schema if is_blob_field(field)])}
    try:
        # Planned first on tables that hold no media and no rows, so a statement that names a media column is refused at its
        # planning, what a * brings is told apart from what was asked for, and how wide a row is is known before one is read.
        bare = {name: pa.schema([field for field in ds.schema if not is_blob_field(field)]).empty_table() for name, ds in opened.items()}
        planned = SqlEngine(bare or _NO_TABLES).execute_batches(job.sql, timeout=job.seconds).schema
        reader = SqlEngine(dict(opened) or _NO_TABLES).execute_batches(
            _asked_for_no_more(job, planned), timeout=max(0.1, job.seconds - (time.monotonic() - started))
        )
    except TimeoutError as exc:
        raise _Failed("deadline") from exc
    except ValueError as exc:
        named = _MISSING.search(str(exc))
        column = named[1].replace('"', "").rsplit(".", 1)[-1] if named else ""
        raise _Failed("media", column) if any(column in names for names in media.values()) else _Failed("plan", str(exc)) from exc
    except (RuntimeError, OSError) as exc:
        raise _Failed("run", str(exc)) from exc
    shown, left_out = _shown(reader.schema, media, planned)
    if not shown:
        raise _Failed("media", ", ".join(left_out))
    try:
        table, cut = _read(reader, shown, job)
    except (RuntimeError, OSError, pa.ArrowException) as exc:
        # The engine's own stop at its deadline comes through the reader as an Arrow error (lance-csr 0.20.0).
        raise _Failed("deadline" if _TIMED_OUT in str(exc) else "run", str(exc)) from exc
    if not job.ordered:
        table = _by_its_columns(table)
    names = [reader.schema.field(i).name for i in shown]
    return SqlOutcome(cut=cut, left_out=left_out), table.rename_columns(names)


def _hold_to_its_bounds(seconds: float) -> None:
    """One core (this module's note), no file written, no core dumped, and an end of its own should nobody end it."""
    os.sched_setaffinity(0, {random.choice(sorted(os.sched_getaffinity(0)))})  # noqa: S311 - which core, no secret
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    resource.setrlimit(resource.RLIMIT_FSIZE, (0, 0))
    cpu = int(seconds) + 5
    resource.setrlimit(resource.RLIMIT_CPU, (cpu, cpu))


def main() -> None:
    job = SqlJob.model_validate_json(sys.stdin.buffer.read())
    _hold_to_its_bounds(job.seconds)
    table: pa.Table | None = None
    try:
        outcome, table = run(job)
    except _Failed as exc:
        outcome = exc.outcome
    out = sys.stdout.buffer
    out.write(outcome.model_dump_json().encode() + b"\n")
    if table is not None:
        with pa.ipc.new_stream(out, table.schema) as writer:
            writer.write_table(table)
    out.flush()


if __name__ == "__main__":
    main()
