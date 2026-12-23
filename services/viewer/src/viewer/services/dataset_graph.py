"""A dataset's graph as its description declares it (`workbench.lancekit.descriptor.GraphBinding`), read once and kept.

Each table the binding names is read as every derived read is (`viewer.services.derived_views.read_spread`: at most
``STRUCTURE_ROWS`` rows of each, evenly spaced past it, all of them within one deadline and one byte bound together,
:func:`read_bound`), and two things are made over the tables as read: a :class:`lance_csr.CypherEngine`, which answers the
console, and the graph's structure, which answers every other door. The structure is numbers: the drawn nodes are numbered
from 0, type after type in the order declared, the passages (the nodes a description says are parts of documents, which
locate the others and are not drawn) likewise, and a relationship is the two numbers it joins. So nodes of two types with
the same key are two nodes, whatever their keys are; a door reads its answer by those numbers in Arrow, and no name of a
table, a column or a type, and nothing a person sent, is ever written into a query. The console's is the one query there is,
and it is the person's own.

A node's id outside the pod is ``<label>:<key>`` (:meth:`GraphStructure.numbers`), its key as text.

The engine is handed Arrow tables, never a URI or storage options: the tables are the caller's own opens, and an engine that
opened them itself would read as the pod, outside the caller's read (lance-csr refuses a dataset opened through a namespace
client for the same reason, `docs/lance.md` § Not supported). It builds no CSR and never writes one beside a source.
"""

from __future__ import annotations

import re
from collections.abc import Callable, Iterable, Sequence
from typing import TYPE_CHECKING, Final

import numpy as np
import pyarrow as pa
import pyarrow.compute as pc
from lance_csr import CypherEngine, GraphConfig
from pydantic import BaseModel, ConfigDict

from viewer.services.derived_views import STRUCTURE_ROWS, Budget, ReadExtent, read_spread
from viewer.services.plain_rows import ROW_ID, quote_column
from workbench.arrow_answers import CLOSED_TEXT, compute
from workbench.lancekit.answers import Answers, held_bytes
from workbench.lancekit.blobs import is_blob_field
from workbench.lancekit.capability_tables import require_columns
from workbench.lancekit.descriptor import GraphBinding, GraphNodes, GraphRelationships


if TYPE_CHECKING:
    import lance


#: What a kept graph, its engine and its structure, holds resident for each byte of the buffers they reference
#: (:func:`resident_bytes`), as a fraction. Measured 2026-12-22 on pylance 15.0.0, pyarrow 25.0.0 and lance-csr 0.20.0
#: (aarch64, the media image's allocator settings), the process's resident memory with the graph kept less with it dropped:
#: 1.11 to 1.20 on a graph of text keys and on one of integers alone, read to 72 and to 96 MiB (`docs/design/data-path.md` §6).
RESIDENT_PER_HELD: Final = (5, 4)
#: The part of the most one kept answer may take (`workbench.lancekit.answers.Answers.most_kept`) the tables' read may
#: hold, as a fraction. A read holds its bound and counts each row's id, 8 bytes, which is dropped once it is read; what the
#: structure adds to the read is at most those 8 bytes a row: a relationship's two numbers, or a node's two counts.
READ_OF_KEPT: Final = (3, 4)

#: The type of a node whose row names none.
UNTYPED: Final = "OTHER"
#: The node types an overview starts from last: generic abstractions, which an extraction relates to nearly everything (the
#: LightRAG extraction's type labels, not schema names). Between nodes linked alike, the named ones come first.
_GENERIC_TYPES: Final = ("CONCEPT", UNTYPED)
#: The fewest nodes one round of an overview's growth adds (:meth:`GraphStructure.overview`): the first around its start.
_OVERVIEW_ROUND: Final = 8
#: The most lines an edge tells of its relationships, and a neighbour in a node's detail: one more than the app shows of
#: each, by which it says there are more. Measured 2026-12-23, the overview of 120 nodes that 300,000 relationships join,
#: each with a sentence of its own: 18 MB with every one of them.
_EDGE_LINES: Final = 4
_NEIGHBOUR_LINES: Final = 11

_INT32: Final = pa.int32()
#: The passages of a graph that has none (:meth:`GraphStructure.passages_as_said`).
_PASSAGES_AS_SAID: Final = pa.schema(
    [
        ("number", pa.int64()),
        ("id", pa.string()),
        ("doc_id", pa.string()),
        ("title", pa.string()),
        ("start", pa.float64()),
        ("end", pa.float64()),
        ("text", pa.string()),
    ]
)

#: A whole number as a key column's value is written. Twenty digits hold any 64-bit integer, so a longer run of them is no
#: key, and is never converted.
_WHOLE: Final = re.compile(r"0|-?[1-9][0-9]{0,19}")


class NodeTable(BaseModel):
    """One node type's rows as read, numbered from ``first``: its key, and the columns the binding names, never copied."""

    model_config = ConfigDict(arbitrary_types_allowed=True)

    of: GraphNodes
    first: int
    rows: pa.Table

    def column(self, name: str | None) -> pa.ChunkedArray | None:
        return None if name is None else self.rows.column(name)

    def words(self, name: str | None, otherwise: str | None = None) -> pa.ChunkedArray:
        """The column's values as text; ``otherwise``, else the row's key, where a row holds none or the binding names none."""
        fallback = self.rows.column(self.of.key).cast(pa.string()) if otherwise is None else otherwise
        held = self.column(name)
        if held is not None:
            return compute("coalesce", held.cast(pa.string()), fallback) if held.null_count else held.cast(pa.string())
        return pa.chunked_array([pa.array([fallback] * self.rows.num_rows, pa.string())]) if isinstance(fallback, str) else fallback

    def picked(self, places: np.ndarray) -> NodeTable:
        return self.model_copy(update={"rows": self.rows.take(pa.array(places, pa.int64()))})


class RelationshipTable(BaseModel):
    """One relationship type's rows that say something (its kind, its description), in the order its ends are kept from
    ``first`` on."""

    model_config = ConfigDict(arbitrary_types_allowed=True)

    of: GraphRelationships
    first: int
    rows: pa.Table


class GraphStructure(BaseModel):
    """The graph by its nodes' numbers, made once from the tables as read, and what every door but the console answers from."""

    model_config = ConfigDict(arbitrary_types_allowed=True)

    drawn: list[NodeTable]
    passages: list[NodeTable]
    #: The relationships between drawn nodes: ``source`` and ``target``, their numbers, -1 for an end naming no node.
    ends: pa.Table
    told: list[RelationshipTable]
    #: Which drawn ``node`` is related to which ``passage``, every end naming one.
    located: pa.Table
    #: Each drawn node's count of relationships to a passage, and of distinct documents those are of.
    counts: pa.Table
    n_located: int
    n_documents: int

    @property
    def size(self) -> int:
        """How many nodes are drawn."""
        return sum(table.rows.num_rows for table in self.drawn)

    def _ends(self, name: str) -> np.ndarray:
        return self.ends.column(name).to_numpy()

    def ranks(self) -> np.ndarray:
        """How much each drawn node is mentioned: what its rank column says, else its count of passages."""
        counted = self.counts.column("mentions").to_numpy()
        return np.concatenate(
            [
                counted[t.first : t.first + t.rows.num_rows] if (held := t.column(t.of.rank)) is None else pc.fill_null(held.cast(pa.int64()), 0).to_numpy()
                for t in self.drawn
            ]
            or [counted]
        ).astype(np.int64)

    def why_unnamed(self, name: str) -> str:
        """Why ``name`` names no one node, as a person who followed a link reads it."""
        holders = [t.of.label for t in self.drawn if self.numbers([f"{t.of.label}:{name}"])[0] >= 0]
        if len(holders) > 1:
            *first, last = [f"{label}:{name}" for label in holders]
            return f"“{name}” is the key of more than one node, {', '.join(first)} and {last}, and does not say which"
        return f"the graph holds no node “{name}”"

    def numbers(self, ids: Sequence[str]) -> np.ndarray:
        """The number of the drawn node each of ``ids`` names, -1 for one that names none.

        An id is a node type's label and a key of it, ``<label>:<key>``. A key alone names a node too, where one node type
        alone holds it: what a link written before a graph had node types carries, and what a person types."""
        found = np.full(len(ids), -1, dtype=np.int64)
        labels = {table.of.label for table in self.drawn}
        named = [(label, key) if colon and label in labels else (None, whole) for whole in ids for label, colon, key in [whole.partition(":")]]
        holders = np.zeros(len(ids), dtype=np.int64)
        for table in self.drawn:
            asked = [i for i, (label, _) in enumerate(named) if label in (table.of.label, None)]
            if not asked:
                continue
            keys = table.rows.column(table.of.key)
            places = _places(as_keys([named[i][1] for i in asked], keys.type), keys)
            for i, place in zip(asked, places, strict=True):
                if place >= 0:
                    found[i] = table.first + place
                    holders[i] += 1
        found[holders > 1] = -1
        return found

    def nodes(self, numbers: np.ndarray) -> pa.Table:
        """The drawn nodes ``numbers`` name, in that order: ``id``, ``name``, ``type``, ``mentions``, ``documents``."""

        def described(table: NodeTable, places: np.ndarray) -> pa.Table:
            picked = table.picked(places)
            counts = self.counts.take(pa.array(places + table.first, pa.int64()))
            held = picked.column(table.of.rank)
            mentions = counts.column("mentions") if held is None else pc.fill_null(held.cast(pa.int64()), 0)
            return pa.table(
                {
                    "id": _ids(picked),
                    "name": picked.words(table.of.name),
                    "type": picked.words(table.of.type, UNTYPED if table.of.type else table.of.label),
                    "mentions": mentions.cast(pa.int64()),
                    "documents": counts.column("documents").cast(pa.int64()),
                }
            )

        return _described(self.drawn, numbers, described)

    def named_like(self, needle: str, most: int) -> pa.Table:
        """The ``most`` most mentioned nodes whose name holds ``needle``, whatever the case."""
        like = pc.MatchSubstringOptions(needle)
        hits = [
            np.flatnonzero(pc.fill_null(compute("match_substring", compute("utf8_lower", t.words(t.of.name)), options=like), False).to_numpy()) + t.first
            for t in self.drawn
        ]
        found = np.concatenate(hits or [np.zeros(0, np.int64)])
        return self.nodes(found[np.argsort(-self.ranks()[found], kind="stable")][:most])

    def overview(self, limit: int) -> np.ndarray:
        """The ``limit`` nodes an overview draws, those that relate to each other: grown from the node with the most
        relationships, each round (which at most doubles what is chosen) taking the nodes with the most relationships to
        those chosen so far, then the most in all, then the most mentioned, so every one added is joined to one before it.
        Where nothing left relates to what is chosen, the growth starts again from the best related of the rest; the nodes
        that relate to nothing fill only what the bound then leaves, the most mentioned first."""
        total, mentions = self.size, self.ranks()
        source, target = self._ends("source"), self._ends("target")
        joins = (source >= 0) & (target >= 0) & (source != target)
        source, target = source[joins], target[joins]
        degree = np.bincount(source, minlength=total) + np.bincount(target, minlength=total)
        names = pa.array(_GENERIC_TYPES, pa.string())
        kinds = [t.words(t.of.type, UNTYPED if t.of.type else t.of.label) for t in self.drawn]
        generic = np.concatenate([compute("is_in", k, options=pc.SetLookupOptions(value_set=names)).to_numpy() for k in kinds])

        taken = np.zeros(total, dtype=bool)
        order: list[np.ndarray] = []
        room = min(limit, total)
        while room > 0:
            links = np.bincount(target[taken[source]], minlength=total) + np.bincount(source[taken[target]], minlength=total)
            links[taken] = 0
            if links.any():
                open_to, size = np.flatnonzero(links), max(_OVERVIEW_ROUND, int(taken.sum()))
            else:
                open_to = np.flatnonzero(~taken & (degree > 0))
                # Nothing is chosen yet, or what is chosen relates to nothing left: a quarter of the room starts afresh, the
                # rest is theirs to fill.
                size = max(1, room // 4) if taken.any() else 1
            if open_to.size == 0:
                open_to, size = np.flatnonzero(~taken), room
            ranked = open_to[np.lexsort((-mentions[open_to], -degree[open_to], generic[open_to], -links[open_to]))][: min(size, room)]
            taken[ranked] = True
            order.append(ranked)
            room -= ranked.size
        return np.concatenate(order) if order else np.zeros(0, dtype=np.int64)

    def around(self, node: int, limit: int) -> np.ndarray:
        """``node`` and the nodes it relates to, the most mentioned first, at most ``limit`` in all."""
        near = np.setdiff1d(self._beside(node), [node])
        return np.concatenate([[node], near[np.argsort(-self.ranks()[near], kind="stable")]])[:limit]

    def _beside(self, node: int) -> np.ndarray:
        """The other end of each relationship of ``node``'s, once a relationship."""
        source, target = self._ends("source"), self._ends("target")
        found = np.concatenate([target[source == node], source[target == node]])
        return found[found >= 0]

    def beside(self, node: int, held: np.ndarray) -> np.ndarray:
        """The nodes ``node`` relates to that are not among ``held``, those with the most relationships to it first, then the
        most mentioned, then by id."""
        near, links = np.unique(self._beside(node), return_counts=True)
        fresh = ~np.isin(near, held) & (near != node)
        near, links = near[fresh], links[fresh]
        ids = np.array(self.nodes(near).column("id").to_pylist(), dtype=object)
        return near[np.lexsort((np.argsort(np.argsort(ids)), -self.ranks()[near], -links))]

    def edges(self, kept: np.ndarray, *, touching: np.ndarray | None = None) -> pa.Table:
        """The edges between the nodes ``kept`` (with an end in ``touching``, where given), as every graph answer has them:
        ``source``, ``target``, ``description``, ``type`` and ``weight``. An edge is every relationship from one node to
        another, and those that run back are another edge: the first of what they say and of their kinds, and how many they
        are, in the order the first of each edge is declared and written."""
        source, target = self._ends("source"), self._ends("target")
        chosen = np.zeros(self.size + 1, dtype=bool)
        chosen[kept] = True
        # A missing end, -1, reads the one place past every node, which nothing chooses.
        among = chosen[source] & chosen[target]
        if touching is not None:
            touched = np.zeros(self.size + 1, dtype=bool)
            touched[touching] = True
            among &= touched[source] | touched[target]
        rows = np.flatnonzero(among)
        ends = source[rows].astype(np.int64) * self.size + target[rows]
        _, first, at, weight = np.unique(ends, return_index=True, return_inverse=True, return_counts=True)
        order = np.argsort(first)
        picked = rows[first[order]]
        kinds, said = self.told_by(rows, at, order, _EDGE_LINES)
        return pa.table(
            {
                "source": self.nodes(source[picked]).column("id"),
                "target": self.nodes(target[picked]).column("id"),
                "description": said,
                "type": kinds,
                "weight": pa.array(weight[order], pa.float64()),
            }
        )

    def told_by(self, rows: np.ndarray, at: np.ndarray, order: np.ndarray, most: int) -> tuple[pa.Array, pa.Array]:
        """The kinds of the relationships ``rows`` name (what a row says, else its type) and what they say, told together at
        the place ``at`` gives each, for the places in ``order``: a line each, the same words once, the first ``most``."""
        kinds, said = np.full(len(rows), "", dtype=object), np.full(len(rows), "", dtype=object)
        for table in self.told:
            here = np.flatnonzero((rows >= table.first) & (rows < table.first + table.rows.num_rows))
            own = table.rows.take(pa.array(rows[here] - table.first, pa.int64()))
            for into, name, otherwise in ((kinds, table.of.kind, table.of.type), (said, table.of.description, "")):
                into[here] = pc.fill_null(own.column(name).cast(pa.string()), "").to_pylist() if name else otherwise
        kind_lines, said_lines = _lines(at, kinds, most), _lines(at, said, most)
        return pa.array([kind_lines[i] for i in order], pa.string()), pa.array([said_lines[i] for i in order], pa.string())

    def related(self, node: int, most: int) -> tuple[pa.Table, int]:
        """``node``'s neighbours, out and in, each once a ``direction`` however many relationships join the two that way, by
        name, at most ``most`` a direction: with the first kinds of those relationships (``relation``) and the first of what
        they say (``description``). And how many more neighbours there are."""
        source, target = self._ends("source"), self._ends("target")
        parts: list[pa.Table] = []
        more = 0
        for direction, own, other in (("out", source, target), ("in", target, source)):
            rows = np.flatnonzero((own == node) & (other >= 0) & (other != node))
            near, at = np.unique(other[rows], return_inverse=True)
            nodes = self.nodes(near)
            order = np.array(compute("sort_indices", nodes, options=pc.SortOptions([("name", "ascending"), ("id", "ascending")])))[:most]
            more += len(near) - len(order)
            answered = nodes.take(pa.array(order, pa.int64())).select(["id", "name", "type"])
            for name, words in zip(("relation", "description"), self.told_by(rows, at, order, _NEIGHBOUR_LINES), strict=True):
                answered = answered.append_column(name, words)
            parts.append(answered.append_column("direction", pa.array([direction] * len(order), pa.string()).cast(CLOSED_TEXT)))
        return pa.concat_tables(parts).combine_chunks().unify_dictionaries(), more

    def beside_in_passages(self, node: int, most: int) -> tuple[pa.Table, int]:
        """The nodes a passage of ``node``'s is also related to, with how many they share, the most first, at most ``most``:
        ``id``, ``name``, ``shared``. And how many more there are."""
        nodes, passages = self.located.column("node").to_numpy(), self.located.column("passage").to_numpy()
        shared = np.isin(passages, passages[nodes == node]) & (nodes != node)
        pairs = np.unique(np.stack([nodes[shared], passages[shared]]), axis=1)
        near, count = np.unique(pairs[0], return_counts=True)
        found = self.nodes(near).select(["id", "name"]).append_column("shared", pa.array(count, pa.int64()))
        return found.sort_by([("shared", "descending"), ("id", "ascending")]).slice(0, most), max(0, len(near) - most)

    def passages_of(self, nodes: np.ndarray) -> np.ndarray:
        """The passages any of ``nodes`` is related to, each once."""
        named = self.located.column("node").to_numpy()
        return np.unique(self.located.column("passage").to_numpy()[np.isin(named, nodes)])

    def passages_as_said(self, numbers: np.ndarray, most: int) -> pa.Table:
        """The passages ``numbers`` name, by document, start and id, at most ``most``: ``number``, ``id``, ``doc_id`` (a whole
        number where every passage's table holds one of one type, else text), ``title`` (its document's key where it has
        none), ``start``, ``end`` (null where its type has no time) and ``text``."""
        if not self.passages:
            return _PASSAGES_AS_SAID.empty_table()
        kinds = {_text(t.rows.schema.field(t.of.passage.document).type) for t in self.passages if t.of.passage is not None}
        document = kinds.pop() if len(kinds) == 1 else pa.string()

        def described(table: NodeTable, places: np.ndarray) -> pa.Table:
            picked, says = table.picked(places), table.of.passage
            assert says is not None, "a passage's node type says where it is"

            def moment(name: str | None) -> pa.ChunkedArray | pa.Array:
                held = picked.column(name)
                return pa.nulls(len(places), pa.float64()) if held is None else held.cast(pa.float64())

            return pa.table(
                {
                    "number": pa.array(places + table.first, pa.int64()),
                    "id": _ids(picked),
                    "doc_id": picked.rows.column(says.document).cast(document),
                    "title": compute("coalesce", picked.words(says.title or says.document, ""), picked.words(says.document, "")),
                    "start": moment(says.start),
                    "end": moment(says.end),
                    "text": picked.words(says.text, ""),
                }
            )

        found = _described(self.passages, numbers, described)
        return found.sort_by([("doc_id", "ascending"), ("start", "ascending"), ("id", "ascending")]).slice(0, most)


def _lines(at: np.ndarray, words: np.ndarray, most: int) -> list[str]:
    """The first ``most`` distinct ``words`` given to each place from 0 on, a line each and the empty ones left out; ``at``
    says where each word goes."""
    held: list[dict[str, None]] = [{} for _ in range(at.max(initial=-1) + 1)]
    for place, word in zip(at, words, strict=True):
        if word and len(held[place]) < most:
            held[place][word] = None
    return ["\n".join(place) for place in held]


def _described(tables: Sequence[NodeTable], numbers: np.ndarray, describe: Callable[[NodeTable, np.ndarray], pa.Table]) -> pa.Table:
    """The nodes ``numbers`` name, each described by its own table, in the order named."""
    parts: list[pa.Table] = []
    places: list[np.ndarray] = []
    for table in tables:
        here = np.flatnonzero((numbers >= table.first) & (numbers < table.first + table.rows.num_rows))
        if here.size or not parts:
            parts.append(describe(table, numbers[here] - table.first))
            places.append(here)
    if len(parts) == 1:
        return parts[0]
    return pa.concat_tables(parts).take(pa.array(np.argsort(np.concatenate(places)), pa.int64())).combine_chunks()


def _ids(table: NodeTable) -> pa.ChunkedArray:
    return compute("binary_join_element_wise", pa.scalar(table.of.label), table.words(table.of.key), ":")


def _text(kind: pa.DataType) -> pa.DataType:
    """A key column's type to be looked up by: text plain, whatever its layout; an integer as it is."""
    return kind if pa.types.is_integer(kind) else pa.string()


def as_keys(words: Sequence[str], kind: pa.DataType) -> pa.Array:
    """``words`` as keys of a column of ``kind``, null for one it could not hold."""
    if not pa.types.is_integer(kind):
        return pa.array(words, pa.string())
    low, high = (-(2 ** (kind.bit_width - 1)), 2 ** (kind.bit_width - 1) - 1) if pa.types.is_signed_integer(kind) else (0, 2**kind.bit_width - 1)
    numbers = [int(w) if _WHOLE.fullmatch(w) else None for w in words]
    return pa.array([n if n is not None and low <= n <= high else None for n in numbers], kind)


def _places(values: pa.ChunkedArray | pa.Array, keys: pa.ChunkedArray) -> np.ndarray:
    """Where each of ``values`` is first held among ``keys``, -1 where it is not (a null names nothing)."""
    kind = _text(keys.type)
    options = pc.SetLookupOptions(value_set=keys.cast(kind).combine_chunks(), skip_nulls=True)
    return pc.fill_null(compute("index_in", values.cast(kind), options=options), -1).to_numpy(zero_copy_only=False).astype(np.int32)


def read_bound(answers: Answers) -> int:
    """The most bytes of values the graph's tables' read holds together: :data:`READ_OF_KEPT` of the most one kept answer
    may take, so a graph read to it is kept (and never past the derived reads' own ``READ_BYTES``)."""
    part, whole = READ_OF_KEPT
    return answers.most_kept * part // whole


def _read_order(graph: GraphBinding) -> list[str]:
    """The graph's tables in the order they are read and so spend the one byte budget: what is drawn (the drawn nodes, then
    the relationships between them) before what a node's panel lists (its relationships to passages, then the passages, whose
    text is most of the bytes)."""
    drawn = {node.label for node in graph.nodes if node.passage is None}
    nodes = sorted(graph.nodes, key=lambda n: n.label not in drawn)
    between = sorted(graph.relationships, key=lambda r: not {r.source, r.target} <= drawn)
    split = len(drawn)
    return list(dict.fromkeys([*(n.table for n in nodes[:split]), *(r.table for r in between), *(n.table for n in nodes[split:])]))


def _readable(field: pa.Field) -> bool:
    """Whether the console could read a value of the column: media, bytes and vectors are no property of a node, and the
    widest of a table that is also a dataset's items; and a name Lance's SQL cannot write (`plain_rows.quote_column`) is
    left out, where one the graph is drawn from is refused by it."""
    t = field.type
    if "`" in field.name or "." in field.name:
        return False
    held = pa.types.is_binary(t) or pa.types.is_large_binary(t) or pa.types.is_binary_view(t) or pa.types.is_fixed_size_binary(t)
    return not (is_blob_field(field) or held or pa.types.is_fixed_size_list(t))


def read_tables(graph: GraphBinding, opened: dict[str, lance.LanceDataset], within: Budget, limit: int) -> tuple[dict[str, pa.Table], str | None]:
    """The graph's tables, each read once whatever it is in the graph, whole or as an even sample of at most
    :data:`STRUCTURE_ROWS` rows, every column of each a query could read (:func:`_readable`), all within ``within`` and
    ``limit`` bytes of values together; and what the reads left out, or ``None``.

    Raises:
        ServiceUnavailableError: The deadline passed before a single row of any table was read.
        ValidationError: A table, at the version read, lacks a column the graph is drawn from.
    """
    tables: dict[str, pa.Table] = {}
    extents: dict[str, ReadExtent] = {}
    needs = graph.columns()
    held = 0
    for name in _read_order(graph):
        ds = opened[name]
        require_columns(name, int(ds.version), ds.schema.names, needs[name])
        columns = {f.name: quote_column(f.name) for f in ds.schema if f.name in needs[name] or _readable(f)}
        # A table of several roles (its own relationships beside its nodes) is given the structure's 8 bytes a row for each
        # (:data:`READ_OF_KEPT`): its row id, counted once more for each role past the first, and dropped with it.
        counted = [f"{ROW_ID}{i}" for i in range(1, sum(t.table == name for t in (*graph.nodes, *graph.relationships)))]
        columns |= dict.fromkeys(counted, ROW_ID)
        read, extents[name] = read_spread(ds, columns, STRUCTURE_ROWS, within=within, held=held, limit=limit)
        held += read.nbytes
        tables[name] = read.drop_columns([ROW_ID, *counted])
    return tables, _left_out(extents)


def _left_out(extents: dict[str, ReadExtent]) -> str | None:
    """What the reads in ``extents`` left out, as a person reads it: each table read in part, then why."""
    short = {name: extent for name, extent in extents.items() if extent.sampled}
    if not short:
        return None
    tables = ", ".join(f"{name} {extent.read:,} of {extent.total:,} rows" for name, extent in short.items())
    why = dict.fromkeys(extent.cut or f"a table is read as an even sample of at most {STRUCTURE_ROWS:,} rows" for extent in short.values())
    return f"{tables} read; {'; '.join(why)}"


def _relating(graph: GraphBinding, relationship: GraphRelationships, tables: dict[str, pa.Table]) -> pa.Table:
    """The relationship's table as the engine takes it: whole, or, where its type joins several pairs of node types, its two
    keys and the columns that each of those pairs' tables holds alike. The engine refuses the graph otherwise ("must have the
    same property columns", lance-csr 0.20.0), and one type may be written in tables of other columns than each other's."""
    alike = [r for r in graph.relationships if r.type.casefold() == relationship.type.casefold()]
    if len(alike) == 1:
        return tables[relationship.table]
    says = [{(f.name, str(f.type)) for f in tables[r.table].schema if f.name not in (r.source_key, r.target_key)} for r in alike]
    shared = {name for name, _ in set.intersection(*says)}
    columns = [name for name in tables[relationship.table].schema.names if name in shared]
    return tables[relationship.table].select(list(dict.fromkeys([relationship.source_key, relationship.target_key, *columns])))


def engine_over(graph: GraphBinding, tables: dict[str, pa.Table]) -> CypherEngine:
    """The console's engine: each node type a label over its table, each relationship its type over its own
    (:func:`_relating`). A relationship's table is registered as what it joins, which no label could be (a label holds no
    space), so a table that is both a node type's and a relationship's is each."""
    config = GraphConfig.builder()
    held: dict[str, pa.Table] = {}
    for node in graph.nodes:
        config = config.node_table(node.label, node.key)
        held[node.label] = tables[node.table]
    for r in graph.relationships:
        name = f"{r.type} from {r.source} to {r.target}"
        config = config.rel_table(r.type, r.source, r.target, r.source_key, r.target_key, table=name)
        held[name] = _relating(graph, r, tables)
    return CypherEngine(config.build(), held)


def _node_tables(nodes: Iterable[GraphNodes], tables: dict[str, pa.Table]) -> list[NodeTable]:
    """``nodes``' rows, numbered one type after the other; a row whose key is null, or held by an earlier row, is no node."""
    found: list[NodeTable] = []
    first = 0
    for node in nodes:
        says = node.passage
        of_passage = (says.document, says.text, says.start, says.end, says.title) if says else ()
        columns = dict.fromkeys(c for c in (node.key, node.name, node.type, node.rank, *of_passage) if c is not None)
        rows = tables[node.table].select(list(columns))
        keys = rows.column(node.key)
        if keys.null_count or compute("count_distinct", keys.cast(_text(keys.type))).as_py() < rows.num_rows:
            own = _places(keys, keys) == np.arange(rows.num_rows)
            rows = rows.filter(pa.array(own & compute("is_valid", keys).to_numpy()))
        found.append(NodeTable(of=node, first=first, rows=rows))
        first += rows.num_rows
    return found


def structure_of(graph: GraphBinding, tables: dict[str, pa.Table]) -> GraphStructure:
    """The graph's structure over its tables as read."""
    drawn = _node_tables((n for n in graph.nodes if n.passage is None), tables)
    passages = _node_tables((n for n in graph.nodes if n.passage is not None), tables)
    by_label = {t.of.label: t for t in (*drawn, *passages)}

    def numbered(relationship: GraphRelationships, label: str, column: str) -> np.ndarray:
        table = by_label[label]
        places = _places(tables[relationship.table].column(column), table.rows.column(table.of.key))
        return np.where(places >= 0, places + table.first, -1).astype(np.int32)

    ends: list[tuple[np.ndarray, np.ndarray]] = []
    told: list[RelationshipTable] = []
    located: list[tuple[np.ndarray, np.ndarray]] = []
    first = 0
    for r in graph.relationships:
        from_passage, to_passage = (by_label[label].of.passage is not None for label in (r.source, r.target))
        if from_passage and to_passage:
            continue  # Two passages: neither is drawn, so nothing here is about either; the console reads it.
        source, target = numbered(r, r.source, r.source_key), numbered(r, r.target, r.target_key)
        if from_passage or to_passage:
            node, passage = (target, source) if from_passage else (source, target)
            both = (node >= 0) & (passage >= 0)
            located.append((node[both], passage[both]))
            continue
        rows = tables[r.table].select(list(dict.fromkeys(c for c in (r.source_key, r.kind, r.description) if c is not None)))
        told.append(RelationshipTable(of=r, first=first, rows=rows))
        ends.append((source, target))
        first += len(source)

    def joined(pairs: list[tuple[np.ndarray, np.ndarray]], one: str, other: str) -> pa.Table:
        columns = [np.concatenate([np.zeros(0, np.int32), *(pair[i] for pair in pairs)]) for i in (0, 1)]
        return pa.table({one: pa.array(columns[0], _INT32), other: pa.array(columns[1], _INT32)})

    where = joined(located, "node", "passage")
    size = sum(t.rows.num_rows for t in drawn)
    documents = pa.chunked_array(
        [chunk for t in passages if t.of.passage for chunk in t.rows.column(t.of.passage.document).cast(pa.string()).chunks], pa.string()
    ).combine_chunks()
    codes = documents.dictionary_encode()
    nodes, of = where.column("node").to_numpy(), pc.fill_null(codes.indices, -1).to_numpy(zero_copy_only=False)[where.column("passage").to_numpy()]
    n_documents = len(codes.dictionary)
    named = np.unique(nodes[of >= 0].astype(np.int64) * max(1, n_documents) + of[of >= 0])
    counts = {
        "mentions": np.bincount(nodes, minlength=size),
        "documents": np.bincount(named // max(1, n_documents), minlength=size),
    }
    return GraphStructure(
        drawn=drawn,
        passages=passages,
        ends=joined(ends, "source", "target"),
        told=told,
        located=where,
        counts=pa.table({name: pa.array(values.astype(np.int32), _INT32) for name, values in counts.items()}),
        n_located=sum(
            tables[r.table].num_rows for r in graph.relationships if (by_label[r.source].of.passage is None) != (by_label[r.target].of.passage is None)
        ),
        n_documents=n_documents,
    )


def resident_bytes(tables: dict[str, pa.Table], structure: GraphStructure) -> int:
    """What the engine and the structure hold, counted against the pod's one answer budget: every buffer the tables as read
    and the structure's reference, each once (the engine keeps the tables alive without copying them, and the structure's
    nodes and relationships share their columns), at :data:`RESIDENT_PER_HELD` (`docs/design/data-path.md` §6)."""
    resident, held = RESIDENT_PER_HELD
    own = [t.rows for t in (*structure.drawn, *structure.passages, *structure.told)]
    return held_bytes(*tables.values(), *own, structure.ends, structure.located, structure.counts) * resident // held


__all__ = ["GraphStructure", "as_keys", "engine_over", "read_bound", "read_tables", "resident_bytes", "structure_of"]
