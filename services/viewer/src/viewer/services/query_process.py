"""One statement, in a process of its own: ``python -m viewer.services.query_process`` (ADR 0049 and 0050).

`viewer.services.queries` starts one of these per statement, hands it a :class:`QueryJob` on stdin and kills it past its
memory, its time or its caller's patience. What it is given is what it can reach: the statement and its values, and for
each of the dataset's tables the statement may read, its location, the version to read and the credentials the caller's own
open of that table was vended. It has none of the service's environment, no login and no other table's credentials.

The engine is lance-csr's, its ``SqlEngine`` over the tables a statement of SQL names, or its ``CypherEngine`` over the
graph the dataset's description declares. Either is given tables opened by their locations, so each scan reads the columns
and rows the statement needs (measured, `docs/PERFORMANCE.md` § Read-only SQL over a dataset's tables and § A graph asked in
Cypher), on a disk and on an object store. One kind is read here first, whole, and held in memory: a relationship's whose type
joins several pairs of node types and whose tables differ (:func:`_shared_columns`), where the statement walks that pair. It
answers one line of JSON (:class:`QueryOutcome`) and, where rows were read, an Arrow IPC stream of them, at most the job's
rows and bytes.

THE SAME STATEMENT AT THE SAME VERSIONS ANSWERS THE SAME ROWS IN THE SAME ORDER, as far as this process can make it so,
since a later page of an answer may be read by running the statement again on another replica. A statement without an ORDER
BY has no order, and on every core of a host the engine hands a grouping, a join or a union over in another order each time.
On one core it hands them over the same way (measured on lance-csr 0.20.0, four processes each or more: of SQL over 500
fragments a scan, a filter, a grouping, a join, a DISTINCT and an ORDER BY with ties; of Cypher over 1,000,000 nodes and
5,000,000 relationships the same and a path of one to two steps), but not the parts of a ``UNION ALL``, which a relationship
of Cypher's is too where it is walked either way or may be of several types. So the process runs on one core, and rows no
ORDER BY ordered are ordered by their columns, left to right. What neither holds (which rows of such parts a LIMIT or a bound
lets through, and where they stand in a list or tied in an order) the caller tells by the answer's digest and refuses
(`viewer.services.queries`).
"""

from __future__ import annotations

import hashlib
import re
import sys
import time
from collections.abc import Mapping
from typing import TYPE_CHECKING, Annotated, Final, Literal

import pyarrow as pa
import pyarrow.compute as pc
from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, StrictBool, StrictFloat, StrictStr

from viewer.services.query_text import Language, at_most, columns_of
from workbench.child_process import confine
from workbench.lancekit.blobs import holds_blob
from workbench.lancekit.descriptor import GraphBinding, GraphRelationships
from workbench.lancekit.introspect import committed_at


if TYPE_CHECKING:
    import lance
    from lance_csr import CypherEngine, SqlEngine


#: The names a blob column's descriptor is answered under, whose location a reader is never told
#: (`viewer.services.plain_rows`).
_BLOB_LOCATION: Final = "blob_uri"

#: The column the engine's planner found in no table (lance-csr 0.20.0: ``No field named chunks.image.``, and in Cypher
#: ``a__image``), a name of several words in quotes.
_MISSING: Final = re.compile(r"""No field named ((?:"[^"]*"|[^\s"])+?)\.?(?:\s|$)""")

_TIMED_OUT: Final = "Query timeout exceeded"
#: What the engine says of a media column it counts or puts in a list, which it plans as one type and reads as another.
_NOT_AS_PLANNED: Final = re.compile("column types must match schema types|Physical input schema should be the same|Incorrect datatype for StructArray")

#: A text in the engine's plan (:func:`_flat`), as Rust prints one.
_TEXT: Final = r'"((?:[^"\\]|\\.)*)"'
#: What the plan says of the relationships a statement walks (:func:`_walked`): a step, by its type, its way and its name; that a
#: WITH or a RETURN names what it keeps, and each name it gives; the brackets these stand in, and any other text, whose own
#: brackets are not the plan's.
_PLAN: Final = re.compile(
    rf"relationship_types: \[ {_TEXT}, \], direction: (\w+), relationship_variable: some\( {_TEXT}, \)"
    rf"|(projections): \["
    rf"|expression: variable\( {_TEXT}, \), alias: (?:some\( {_TEXT}, \)|none)"
    rf"|([\[({{])|([\])}}])|{_TEXT}"
)

#: What the engine is given where the statement names no table of the dataset: it refuses to start with none.
_NO_TABLES: Final = {"no_table": pa.table({"nothing": pa.array([], pa.int8())})}

Failure = Literal["plan", "lacking", "twice", "media", "deadline", "row", "run", "gone"]


#: A value of a statement's ``$name``: text, a whole number of 64 bits, a decimal number, or true or false.
type Value = StrictStr | StrictBool | Annotated[int, Field(strict=True, ge=-(2**63), lt=2**63)] | Annotated[StrictFloat, Field(allow_inf_nan=False)]


class SourceTable(BaseModel):
    """One table the statement may read: its name in the dataset, where it lies, the version, and the storage options the
    caller's open of it holds."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    name: str
    uri: str
    version: int
    committed_at: AwareDatetime
    storage_options: dict[str, str] = Field(default_factory=dict, repr=False)


class QueryJob(BaseModel):
    """What one process runs, and its bounds."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    language: Language
    text: str
    #: The value of each ``$name`` the statement holds, which the engine reads as a value and never as text of the statement.
    values: dict[str, Value]
    tables: list[SourceTable]
    #: What a statement of Cypher asks: the node types and relationships over :attr:`tables`.
    graph: GraphBinding | None = None
    #: The columns of a statement of SQL's that are read and answered, by their names; all of them where none is named.
    only: list[str] = Field(default_factory=list)
    #: The statement orders its rows itself.
    ordered: bool
    max_rows: int
    max_bytes: int
    seconds: float


class GraphColumn(BaseModel):
    """What a column of a Cypher answer names of its graph, as the engine's own field metadata says it (lance-csr's
    `docs/cypher.md` § Returned nodes and relationships)."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    #: Nodes, by their keys where :attr:`type` is one node type's, else by their ids; one end of a relationship, by a key;
    #: or whole relationships and paths, by their nodes' ids. A column of ids may hold lists of them.
    of: Literal["nodes", "source", "target", "relationships", "paths"]
    #: What the statement calls it: a relationship's two ends are of one.
    variable: str
    #: The node type of nodes answered by their keys.
    type: str | None = None
    #: The column of the relationship's table an end is read from.
    key: str | None = None
    #: The relationships an end may be of, by their places among the graph's, and whether the statement walks each either way.
    walked: dict[int, bool] = Field(default_factory=dict)


class QueryOutcome(BaseModel):
    """How it ended: rows (their stream follows), or why there are none."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    failed: Failure | None = None
    #: The engine's own words of a failure, or the table that is gone.
    detail: str = ""
    #: More rows than :attr:`QueryJob.max_rows`, or more bytes than :attr:`QueryJob.max_bytes`, followed the ones answered.
    cut: Literal["rows", "bytes"] | None = None
    #: The columns that hold media, which a ``*`` named and the answer leaves out.
    left_out: list[str] = Field(default_factory=list)
    #: What each column answered names of the graph, by its place.
    graph: dict[int, GraphColumn] = Field(default_factory=dict)


class _Failed(Exception):
    def __init__(self, failed: Failure, detail: str = "") -> None:
        super().__init__(detail)
        self.outcome = QueryOutcome(failed=failed, detail=detail)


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


#: How lance-csr 0.20.0 answers a whole node, relationship and path where a pattern leaves several types possible (its keys
#: whole numbers; it refuses text ones): a struct of every column of every type, beside which type it is of and its key.
_IDENTITY: Final = "__lance_csr_identity"
_START: Final = "__lance_csr_start"
_END: Final = "__lance_csr_end"


def _whole(t: pa.DataType) -> Literal["nodes", "relationships", "paths"] | None:
    """What a value of ``t`` is of the graph, where the engine answers it whole."""
    held = {field.name for field in t} if pa.types.is_struct(t) else set()
    if {"node_records", "relationships"} <= held:
        return "paths"
    if _IDENTITY not in held:
        return None
    return "relationships" if _START in held else "nodes"


def _held(whole: pa.Array, *path: str) -> pa.Array:
    """The values ``path`` leads to in each struct of ``whole``: null where the struct is."""
    return pc.call_function("struct_field", [whole], pc.StructFieldOptions(list(path)))


def _ids(whole: pa.Array) -> pa.Array:
    key = _held(whole, _IDENTITY, "id").cast(pa.string())
    return pc.call_function("binary_join_element_wise", [_held(whole, _IDENTITY, "label"), key, ":"])


def _named(values: pa.Array) -> pa.Array:
    """``values`` with each whole node as its id, ``<type>:<key>``, each whole relationship as its type and its two nodes'
    ids, the way the graph holds it, and each path as its nodes and its relationships: what a person reads of them, in a
    list or a map as on their own."""
    if pa.types.is_list(values.type):
        lists = pa.concat_arrays([values])
        return pa.ListArray.from_arrays(lists.offsets, _named(lists.values), mask=lists.is_null())
    match _whole(values.type):
        case "nodes":
            return _ids(values)
        case "relationships":
            parts = [_held(values, _IDENTITY, "label"), *(_ids(_held(values, end)) for end in (_START, _END))]
            return pa.StructArray.from_arrays(parts, names=["type", "source", "target"], mask=values.is_null())
        case "paths":
            parts = [_named(_held(values, "node_records")), _named(_held(values, "relationships"))]
            return pa.StructArray.from_arrays(parts, names=["nodes", "relationships"], mask=values.is_null())
    if pa.types.is_struct(values.type):
        parts = [_named(part) for part in values.flatten()]
        if [part.type for part in parts] != [field.type for field in values.type]:
            return pa.StructArray.from_arrays(parts, names=[field.name for field in values.type], mask=values.is_null())
    return values


#: The relationships a name may be, by what the engine's plan calls each, and whether the statement walks it either way.
type _Steps = set[tuple[str, bool]]


def _walked(plan: str) -> dict[str, _Steps]:
    """The relationships each name a statement's RETURN gives may be. ``plan`` holds the statement inside out, every part in the
    brackets of the one after it, so a name is read where it stands: a WITH keeps what it names, all of it at once, and
    leaves the other names to be used again."""
    held: list[dict[str, _Steps]] = []
    before: dict[str, _Steps] = {}
    for found in _PLAN.finditer(plan):
        kind, way, walked, projections, name, alias, opened, closed, _ = found.groups()
        if walked:
            # One walked again is the relationship it was, and its row has the ends of its first walk.
            held[-1].setdefault(_name(walked), {(_name(kind), way == "undirected")})
        elif projections:
            before, held[-1:] = held[-1], [{}, {}]
        elif name:
            held[-1][_name(alias or name)] = before.get(_name(name), set())
        elif opened:
            held.append({})
        elif closed:
            part = held.pop()
            if not held:
                return part
            for one, steps in part.items():
                held[-1][one] = held[-1].get(one, set()) | steps
    return {}


def _among(graph: GraphBinding, kind: str, steps: _Steps) -> dict[int, bool]:
    """The relationships of ``graph`` an end may be of, by their places, and whether the statement walks each either way: the
    one of type ``kind``, which the engine says of the column where one alone is possible, else those of ``steps``, which name
    each pair of node types of a type that joins several."""
    kinds = [r.type.casefold() for r in graph.relationships]
    if kind:
        return {kinds.index(kind): any(either for _, either in steps)}
    named = [f"{one}_pair{kinds[: at + 1].count(one)}" if kinds.count(one) > 1 else one for at, one in enumerate(kinds)]
    return {at: (one, True) in steps for at, one in enumerate(named) if {(one, True), (one, False)} & steps}


def _of_the_graph(field: pa.Field, graph: GraphBinding, walked: Mapping[str, _Steps]) -> GraphColumn | None:
    """What the column names of ``graph``, its type as the graph's description writes it: the engine answers it as the
    statement does, in whatever case."""
    if (whole := _whole(field.type.value_type if pa.types.is_list(field.type) else field.type)) is not None:
        return GraphColumn(of=whole, variable=field.name)
    told = _told(field)
    said = told.get("label", "").casefold()
    if told.get("key") == "true" and said:
        return GraphColumn(of="nodes", variable=told["variable"], type=next(node.label for node in graph.nodes if node.label.casefold() == said))
    for end in ("source", "target"):
        if told.get(end) == "true":
            steps = walked.get(_flat(told["variable"]), set())
            return GraphColumn(of=end, variable=told["variable"], key=told["property"], walked=_among(graph, said, steps))
    return None


def _told(field: pa.Field) -> dict[str, str]:
    """What the engine says of a column in its field's metadata, by its own names less their prefix."""
    return {key.decode().removeprefix("lance_csr."): value.decode() for key, value in (field.metadata or {}).items()}


def _called(field: pa.Field) -> str:
    """The column's name: a whole relationship's come as ``r__kind``, and are asked for as ``r.kind``."""
    told = _told(field)
    return f"{told['variable']}.{told['property']}" if {"entity", "variable", "property"} <= told.keys() else field.name


def _names_a_location(t: pa.DataType) -> bool:
    if pa.types.is_struct(t):
        return any(field.name == _BLOB_LOCATION or _names_a_location(field.type) for field in t)
    if pa.types.is_map(t):
        return _names_a_location(t.key_type) or _names_a_location(t.item_type)
    return _names_a_location(t.value_type) if pa.types.is_nested(t) and hasattr(t, "value_type") else False


def _shown(schema: pa.Schema, media: dict[str, list[str]], planned: pa.Schema) -> tuple[list[int], list[str]]:
    """Which of the columns SQL answers are shown, and the names of those left out because they hold media.

    ``planned`` is the answer's schema with the media columns taken out of the tables: what is in it named none of them, so
    a column beyond it is one a ``*`` brought.
    """
    held = {name for names in media.values() for name in names}
    shown = [i for i, field in enumerate(schema) if not (field.name in held and _names_a_location(field.type))]
    if len(shown) != len(planned) or any(_names_a_location(schema.field(i).type) for i in shown):
        raise _Failed("media")
    return shown, sorted({field.name for i, field in enumerate(schema) if i not in shown})


def _width(t: pa.DataType) -> int:
    """The bytes a value of ``t`` takes whatever it is: all of a number's or a vector's, none of a text's."""
    if pa.types.is_fixed_size_list(t):
        return t.list_size * _width(t.value_type)
    if pa.types.is_struct(t):
        return sum(_width(field.type) for field in t)
    return t.bit_width // 8 if pa.types.is_primitive(t) or pa.types.is_decimal(t) else 0


def _of_those_named(job: QueryJob, planned: pa.Schema) -> str:
    """The statement that answers :attr:`QueryJob.only` of what the job's answers, whose columns ``planned`` are.

    Raises:
        _Failed: The answer lacks one of them, or holds one twice.
    """
    if lacking := [name for name in job.only if name not in planned.names]:
        raise _Failed("lacking", " and no ".join(lacking))
    if twice := [name for name in job.only if planned.names.count(name) > 1]:
        raise _Failed("twice", " and ".join(twice))
    return columns_of(job.text, job.only, job.max_rows + 1, job.values)


def _asked_for_no_more(job: QueryJob, planned: pa.Schema) -> tuple[str, int]:
    """The job's statement asking the engine for one row past what its bounds let through, so the cut is still seen; and
    how many rows that is to be cut at.

    The engine reads ahead of what is taken from it: ten rows of a table with three 2,048-number vectors cost what its first
    85,000 do, 2 GB (measured 2026-12-22 on lance-csr 0.20.0), while a statement that ends sooner reads less (318 MB for 690
    rows, near what 16 MiB holds of them). So a row counts as the engine makes it, a whole relationship with every column of
    both its nodes, though their ids alone are answered."""
    width = sum(_width(field.type) for field in planned)
    most = max(1, min(job.max_rows, job.max_bytes // max(1, width)))
    asked = at_most(job.text, job.language, most + 1, job.values)
    return (job.text, job.max_rows) if asked is None else (asked, most)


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


def _read(reader: pa.RecordBatchReader, shown: list[int], job: QueryJob, most: int) -> tuple[pa.Table, Literal["rows", "bytes"] | None]:
    """The answer up to the job's bounds, which let ``most`` rows through at the most, and which of them cut it."""
    schema = pa.schema([pa.field(str(at), _plain(_named(pa.nulls(0, reader.schema.field(i).type)).type)) for at, i in enumerate(shown)])
    held: list[pa.RecordBatch] = []
    rows = size = 0
    cut: Literal["rows", "bytes"] | None = None
    for batch in reader:
        columns = [_named(batch.column(i)).cast(field.type) for i, field in zip(shown, schema, strict=True)]
        taken = pa.RecordBatch.from_arrays(columns, schema=schema)
        if rows + taken.num_rows > most:
            taken, cut = taken.slice(0, most - rows), "rows" if most == job.max_rows else "bytes"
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
    """``table``'s rows ordered by its columns, left to right, nulls last; a column Arrow does not order (a list, a struct, a
    half-float) by a digest of its values. Rows alike in every column are the same row."""
    keys = {}
    for at, column in enumerate(table.columns):
        t = column.type
        text = pa.types.is_string(t) or pa.types.is_large_string(t) or pa.types.is_binary(t)
        number = pa.types.is_primitive(t) or pa.types.is_decimal128(t) or pa.types.is_decimal256(t)
        keys[str(at)] = column if (text or number) and not (pa.types.is_interval(t) or pa.types.is_float16(t)) else _digests(column)
    if not keys or table.num_rows < 2:
        return table
    return table.take(pc.call_function("sort_indices", [pa.table(keys)], pc.SortOptions([(name, "ascending") for name in keys])))


def _shared_columns(graph: GraphBinding, relationship: GraphRelationships, schemas: Mapping[str, pa.Schema]) -> list[str] | None:
    """The columns of its table a relationship is given to the engine with: ``None`` for the table as it is. The engine takes
    one type between several pairs of node types only where their tables hold the same columns beside their keys, so such a
    one is given its two keys and those columns, none of media, that all of them hold alike."""
    alike = [r for r in graph.relationships if r.type.casefold() == relationship.type.casefold()]
    held = [[field for field in schemas[r.table] if field.name not in (r.source_key, r.target_key)] for r in alike]
    shared = [field for field in held[0] if all(any((field.name, field.type) == (one.name, one.type) for one in own) for own in held[1:])]
    if all(len(own) == len(shared) for own in held):
        return None
    # Lance reads no column whose name holds a backtick (pylance 15.0.0).
    read = [field.name for field in shared if not holds_blob(field) and "`" not in field.name]
    return [relationship.source_key, relationship.target_key, *read]


def _engine(
    job: QueryJob, tables: Mapping[str, lance.LanceDataset] | Mapping[str, pa.Table], schemas: Mapping[str, pa.Schema], plan: str = ""
) -> SqlEngine | CypherEngine:
    """The engine the job's statement is asked of, over ``tables``: each a name of SQL, or as the job's graph declares them.
    One that is read here, whole (:func:`_shared_columns`, by the dataset's own ``schemas``), is read only where ``plan``
    names it."""
    from lance_csr import CypherEngine, GraphConfig, SqlEngine

    if job.graph is None:
        return SqlEngine(dict(tables) or _NO_TABLES)
    config = GraphConfig.builder()
    held: dict[str, lance.LanceDataset | pa.Table] = {}
    for node in job.graph.nodes:
        config = config.node_table(node.label, node.key)
        held[node.label] = tables[node.table]
    for r in job.graph.relationships:
        # Registered as what it joins, which no node type is called (a label holds no space), so a table that is both a node
        # type's and a relationship's is each.
        name, table, columns = f"{r.type} from {r.source} to {r.target}", tables[r.table], _shared_columns(job.graph, r, schemas)
        config = config.rel_table(r.type, r.source, r.target, r.source_key, r.target_key, table=name)
        if columns is not None:
            table = table.select(columns) if isinstance(table, pa.Table) else table.to_table(columns=columns, limit=None if _flat(name) in plan else 0)
        held[name] = table
    return CypherEngine(config.build(), held)


def _flat(said: str) -> str:
    """``said`` in one line and one case, as what an engine's plan names is looked for in it: ``explain`` sets the plan in a
    table, and writes some names as the statement does."""
    return re.sub(r"[\s|]+", " ", said).casefold()


def _name(text: str) -> str:
    """The name a text of the plan (:data:`_TEXT`) prints: a combining mark is written there by its number, and a quote or a
    backslash after a backslash."""
    return _flat(re.sub(r"\\u\{(\w+)\}|\\(.)", lambda at: chr(int(at[1], 16)) if at[1] else at[2], text))


def _refused(exc: Exception, media: Mapping[str, list[str]]) -> _Failed:
    """The engine's refusal to plan the statement: over the tables without their media, what names a media column is one."""
    named = _MISSING.search(str(exc))
    missing = named[1].replace('"', "") if named else ""
    of_media = next((name for names in media.values() for name in names if missing == name or missing.endswith((f".{name}", f"__{name}"))), None)
    return _Failed("plan", str(exc)) if of_media is None else _Failed("media", of_media)


def _unread(exc: Exception, brought: bool) -> _Failed:
    """Why the rows were not read, where media may have been ``brought`` with them (:data:`_NOT_AS_PLANNED`)."""
    if brought and _NOT_AS_PLANNED.search(str(exc)):
        return _Failed("media")
    # The engine's own stop at its deadline comes through the reader as an Arrow error (lance-csr 0.20.0).
    return _Failed("deadline" if _TIMED_OUT in str(exc) else "run", str(exc))


def run(job: QueryJob) -> tuple[QueryOutcome, pa.Table | None]:
    """The job's rows, or why there are none."""
    started = time.monotonic()
    import lance

    opened: dict[str, lance.LanceDataset] = {}
    for table in job.tables:
        try:
            ds = lance.dataset(table.uri, version=table.version, storage_options=table.storage_options or None)
        except (OSError, ValueError) as exc:
            raise _Failed("run", str(exc)) from exc
        if committed_at(ds) != table.committed_at:
            raise _Failed("gone", table.name)
        opened[table.name] = ds
    schemas = {name: ds.schema for name, ds in opened.items()}
    media = {name: held for name, schema in schemas.items() if (held := [field.name for field in schema if holds_blob(field)])}
    # Planned first on tables that hold no media and no rows, so a statement that names a media column is refused at its
    # planning, what a * or a whole relationship brings is told apart from what was asked for, and how wide a row is and
    # which tables it walks are known before a row is read.
    bare = _engine(
        job, {name: pa.Table.from_batches([], pa.schema([field for field in schema if not holds_blob(field)])) for name, schema in schemas.items()}, schemas
    )
    try:
        planned = bare.execute_batches(job.text, job.values, timeout=job.seconds).schema
        if job.only:
            job = job.model_copy(update={"text": _of_those_named(job, planned)})
            planned = bare.execute_batches(job.text, job.values, timeout=job.seconds).schema
        # The engine prints the statement before its plan.
        plan = "" if job.graph is None else _flat(bare.explain(job.text, job.values).removeprefix(f"Cypher Query:\n  {job.text}"))
    except TimeoutError as exc:
        raise _Failed("deadline") from exc
    except (ValueError, RuntimeError) as exc:
        raise _refused(exc, media) from exc
    try:
        engine = _engine(job, opened, schemas, plan)
    except (ValueError, RuntimeError, OSError) as exc:
        raise _Failed("run", str(exc)) from exc
    # The media columns of a graph's tables come with a whole relationship, a path and a node of any type.
    brought = job.graph is not None and bool(media)
    text, most = _asked_for_no_more(job, planned)
    try:
        reader = engine.execute_batches(text, job.values, timeout=max(0.1, job.seconds - (time.monotonic() - started)))
    except TimeoutError as exc:
        raise _Failed("deadline") from exc
    except (TypeError, ValueError, NotImplementedError) as exc:
        raise _Failed("media") if brought else _refused(exc, media) from exc
    except (RuntimeError, OSError) as exc:
        raise _unread(exc, brought) from exc
    schema = reader.schema
    if brought and schema != planned:
        # Refused before a row is read: the engine ends the process at a list or a map of them.
        raise _Failed("media")
    shown, left_out = _shown(schema, {} if brought else media, planned)
    if not shown:
        raise _Failed("media", ", ".join(left_out)) if left_out else _Failed("plan", "The query answers no column: say what to show")
    try:
        table, cut = _read(reader, shown, job, most)
    except (RuntimeError, OSError, pa.ArrowException) as exc:
        raise _unread(exc, brought) from exc
    if not job.ordered:
        table = _by_its_columns(table)
    walked = _walked(plan)
    of_graph = [] if job.graph is None else [_of_the_graph(schema.field(i), job.graph, walked) for i in shown]
    names = {at: named for at, named in enumerate(of_graph) if named is not None}
    return QueryOutcome(cut=cut, left_out=left_out, graph=names), table.rename_columns([_called(schema.field(i)) for i in shown])


def main() -> None:
    job = QueryJob.model_validate_json(sys.stdin.buffer.read())
    confine(job.seconds)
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
