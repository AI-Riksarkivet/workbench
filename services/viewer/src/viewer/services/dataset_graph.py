"""A dataset's graph as its description declares it (`workbench.lancekit.descriptor.GraphBinding`), read once and kept.

Each table the binding names is read as every derived read is (`viewer.services.derived_views.read_spread`: at most
``STRUCTURE_ROWS`` rows of each, evenly spaced past it, all of them within one deadline and one byte bound together,
the most one kept answer may take), its columns the binding names alone, and the graph's structure is made of the tables as
read, which the graph's doors and the drawing of a person's own query (`viewer.services.drawn_answer`) answer from. The structure is
numbers: the drawn nodes are numbered from 0, type after type in the order declared, the passages (the nodes a description
says are parts of documents, which locate the others and are not drawn) after them, and a relationship is the two numbers it
joins. So nodes of two types with the same key are two nodes, whatever their keys are; a door reads its answer by those
numbers in Arrow, and no name of a table, a column or a type, and nothing a person sent, is ever written into a query.

A node's id outside the pod is ``<label>:<key>`` (:meth:`GraphStructure.numbers`), its key as text.

It is kept in the pod's answers (:func:`kept_graph`) by the versions of the tables it was read from and what the
description declares: a table written since, or a graph described anew, is picked up at the next read, while repeat requests
reuse it and a cold build for one dataset never blocks a read of another. It holds no more than was read, so a graph read
at its bound is kept (:func:`kept_bytes`), and a viewer that keeps no answers refuses the graph rather than building it for
every door.
"""

from __future__ import annotations

import logging
import re
from collections import Counter
from collections.abc import Callable, Iterable, Sequence
from itertools import chain
from typing import TYPE_CHECKING, Final

import numpy as np
import pyarrow as pa
import pyarrow.compute as pc
from pydantic import BaseModel, ConfigDict

from viewer.services.derived_views import STRUCTURE_ROWS, Budget, ReadExtent, budget, read_spread
from viewer.services.plain_rows import ROW_ID, quote_column
from workbench.arrow_answers import CLOSED_TEXT, compute
from workbench.exceptions import ServiceUnavailableError
from workbench.lancekit.answers import AnswerKey, Answers, compacted, held_bytes, keyed_reads, request_digest
from workbench.lancekit.capability_tables import require_columns
from workbench.lancekit.descriptor import GraphBinding, GraphNodes, GraphRelationships


if TYPE_CHECKING:
    import lance

    from workbench.build_slots import BuildSlots
    from workbench.lancekit.registry import DatasetHandle


logger = logging.getLogger(__name__)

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
    """The relationships of one type between two node types: the ``count`` of them whose ends are kept from ``first`` on, and
    what each says of itself (the columns the binding names, its kind and its description), in that order."""

    model_config = ConfigDict(arbitrary_types_allowed=True)

    of: GraphRelationships
    first: int
    count: int
    says: dict[str, pa.ChunkedArray]

    @property
    def rows(self) -> slice:
        return slice(self.first, self.first + self.count)


class GraphStructure(BaseModel):
    """The graph by its nodes' numbers, made once from the tables as read, and what every door answers from."""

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
        """How many nodes are drawn: the first number past theirs."""
        return sum(table.rows.num_rows for table in self.drawn)

    def _ends(self, name: str) -> np.ndarray:
        return self.ends.column(name).to_numpy()

    def pairs(self, one: np.ndarray, other: np.ndarray) -> np.ndarray:
        """A number for the two nodes ``one[i]`` and ``other[i]``, in that order; -1 where either is no node."""
        many = self.size + sum(table.rows.num_rows for table in self.passages)
        return np.where((one < 0) | (other < 0), -1, one.astype(np.int64) * many + other)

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
        labels = {table.of.label for table in (*self.drawn, *self.passages)}
        return _numbers(self.drawn, [(label, key) if colon and label in labels else (None, whole) for whole, label, colon, key in _parted(ids)])

    def passage_numbers(self, ids: Sequence[str]) -> np.ndarray:
        """The number of the passage each of ``ids`` names by its label and its key, -1 for one that names none."""
        return _numbers(self.passages, [(label, key) for _, label, _, key in _parted(ids)])

    def keyed(self, label: str, keys: pa.ChunkedArray | pa.Array) -> np.ndarray:
        """The number of the node of type ``label``, drawn or a passage, each of ``keys`` is the key of, -1 where it is of none."""
        table = next(table for table in (*self.drawn, *self.passages) if table.of.label == label)
        places = _places(keys, table.rows.column(table.of.key))
        return np.where(places >= 0, places + table.first, -1)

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

    def among(self, kept: np.ndarray, *, touching: np.ndarray | None = None) -> np.ndarray:
        """The relationships between the drawn nodes ``kept`` (with an end in ``touching``, where given), by where they are
        kept."""
        source, target = self._ends("source"), self._ends("target")
        chosen = np.zeros(self.size + 1, dtype=bool)
        chosen[kept] = True
        # A missing end, -1, reads the one place past every node, which nothing chooses.
        among = chosen[source] & chosen[target]
        if touching is not None:
            touched = np.zeros(self.size + 1, dtype=bool)
            touched[touching] = True
            among &= touched[source] | touched[target]
        return np.flatnonzero(among)

    def joined_by(self, relationship: GraphRelationships) -> np.ndarray:
        """The two nodes (:meth:`pairs`) of each of ``relationship``'s, from its source to its target, in the order they are
        kept; of one a passage is an end of, those of every such one."""
        told = next((table for table in self.told if table.of == relationship), None)
        if told is not None:
            return self.pairs(self._ends("source")[told.rows], self._ends("target")[told.rows])
        node, passage = (self.located.column(name).to_numpy() for name in ("node", "passage"))
        from_passage = any(table.of.label == relationship.source for table in self.passages)
        return self.pairs(passage, node) if from_passage else self.pairs(node, passage)

    def edges(self, rows: np.ndarray) -> pa.Table:
        """The edges the relationships ``rows`` (:meth:`among`) are drawn as, as every graph answer has them: ``source``,
        ``target``, ``description``, ``type`` and ``weight``. An edge is every one of them from one node to another, and
        those that run back are another edge: the first of what they say and of their kinds, and how many they are, in the
        order the first of each edge is declared and written."""
        source, target = self._ends("source"), self._ends("target")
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
            here = np.flatnonzero((rows >= table.first) & (rows < table.first + table.count))
            for into, name, otherwise in ((kinds, table.of.kind, table.of.type), (said, table.of.description, "")):
                if name is None:
                    into[here] = otherwise
                else:
                    own = table.says[name].take(pa.array(rows[here] - table.first, pa.int64()))
                    into[here] = pc.fill_null(own.cast(pa.string()), "").to_pylist()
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

    def passage_ids(self, numbers: np.ndarray) -> pa.Table:
        """The passages ``numbers`` name, in that order: ``id``."""
        if not self.passages:
            return pa.table({"id": pa.array([], pa.string())})
        return _described(self.passages, numbers, lambda table, places: pa.table({"id": _ids(table.picked(places))}))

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


def _parted(ids: Sequence[str]) -> list[tuple[str, str, str, str]]:
    """Each id whole, and as its label, its colon and its key."""
    return [(whole, *whole.partition(":")) for whole in ids]


def _numbers(tables: Sequence[NodeTable], named: Sequence[tuple[str | None, str]]) -> np.ndarray:
    """The number of the node of ``tables`` each label and key names; a key without a label names the one node that holds it."""
    found, holders = np.full(len(named), -1, dtype=np.int64), np.zeros(len(named), dtype=np.int64)
    for table in tables:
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


def _read_order(graph: GraphBinding) -> list[str]:
    """The graph's tables in the order they are read and so spend the one byte budget: what is drawn (the drawn nodes, then
    the relationships between them) before what a node's panel lists (its relationships to passages, then the passages, whose
    text is most of the bytes)."""
    drawn = {node.label for node in graph.nodes if node.passage is None}
    nodes = sorted(graph.nodes, key=lambda n: n.label not in drawn)
    between = sorted(graph.relationships, key=lambda r: not {r.source, r.target} <= drawn)
    split = len(drawn)
    return list(dict.fromkeys([*(n.table for n in nodes[:split]), *(r.table for r in between), *(n.table for n in nodes[split:])]))


def read_tables(graph: GraphBinding, opened: dict[str, lance.LanceDataset], within: Budget, limit: int) -> tuple[dict[str, pa.Table], str | None]:
    """The graph's tables, each read once whatever it is in the graph, whole or as an even sample of at most
    :data:`STRUCTURE_ROWS` rows, the columns of each the graph is drawn from, all within ``within`` and ``limit`` bytes of
    values together; and what the reads left out, or ``None``. Every column is in buffers of its own, so one the structure
    does not keep is freed with the read.

    Raises:
        ServiceUnavailableError: The deadline passed before a single row of any table was read.
        ValidationError: A table, at the version read, lacks a column the graph is drawn from.
    """
    tables: dict[str, pa.Table] = {}
    extents: dict[str, ReadExtent] = {}
    needs = graph.columns()
    # What a column of text holds past its rows, one offset, which the structure's has though nothing of its table was read.
    held = 8 * sum(map(len, needs.values()))
    for name in _read_order(graph):
        ds = opened[name]
        require_columns(name, int(ds.version), ds.schema.names, needs[name])
        columns = {column: quote_column(column) for column in needs[name]}
        # What the structure holds for each role of a table (:func:`kept_bytes`) is counted for each, and dropped with the row
        # id: its 8 bytes a row, as the id once more; a column a node type keeps that another role keeps too; and of each
        # column a bit a row, which it holds for every row read once one of them is null.
        nodes = [node.columns() for node in graph.nodes if node.table == name]
        told = [relationship for relationship in graph.relationships if relationship.table == name]
        says = {column for r in told for column in (r.kind, r.description) if column is not None}
        kept = Counter(chain(says, *nodes))
        again = [ROW_ID] * (len(nodes) + len(told) - 1) + [columns[column] for column, roles in kept.items() for _ in range(roles - 1)]
        nulls = [f"{columns[column]} IS NULL" for column in kept.elements()]
        counted = {f"{ROW_ID}{i}": column for i, column in enumerate([*again, *nulls])}
        columns |= counted
        begun = any(extent.read for extent in extents.values())
        read, extents[name] = read_spread(ds, columns, STRUCTURE_ROWS, within=within, held=held, limit=limit, begun=begun)
        held += read.nbytes
        tables[name] = compacted(read.drop_columns([ROW_ID, *counted]))
    return tables, _left_out(extents)


def _left_out(extents: dict[str, ReadExtent]) -> str | None:
    """What the reads in ``extents`` left out, as a person reads it: each table read in part, then why."""
    short = {name: extent for name, extent in extents.items() if extent.sampled}
    if not short:
        return None
    tables = ", ".join(f"{name} {extent.read:,} of {extent.total:,} rows" for name, extent in short.items())
    why = dict.fromkeys(extent.cut or f"a table is read as an even sample of at most {STRUCTURE_ROWS:,} rows" for extent in short.values())
    return f"{tables} read; {'; '.join(why)}"


def _node_tables(nodes: Iterable[GraphNodes], tables: dict[str, pa.Table], first: int = 0) -> list[NodeTable]:
    """``nodes``' rows, numbered one type after the other from ``first``; a row whose key is null, or held by an earlier row,
    is no node."""
    found: list[NodeTable] = []
    for node in nodes:
        rows = tables[node.table].select(node.columns())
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
    size = sum(t.rows.num_rows for t in drawn)
    passages = _node_tables((n for n in graph.nodes if n.passage is not None), tables, size)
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
            continue  # Two passages: neither is drawn, so nothing here is about either.
        source, target = numbered(r, r.source, r.source_key), numbered(r, r.target, r.target_key)
        if from_passage or to_passage:
            node, passage = (target, source) if from_passage else (source, target)
            both = (node >= 0) & (passage >= 0)
            located.append((node[both], passage[both]))
            continue
        says = {name: tables[r.table].column(name) for name in (r.kind, r.description) if name is not None}
        told.append(RelationshipTable(of=r, first=first, count=len(source), says=says))
        ends.append((source, target))
        first += len(source)

    def joined(pairs: list[tuple[np.ndarray, np.ndarray]], one: str, other: str) -> pa.Table:
        columns = [np.concatenate([np.zeros(0, np.int32), *(pair[i] for pair in pairs)]) for i in (0, 1)]
        return pa.table({one: pa.array(columns[0], _INT32), other: pa.array(columns[1], _INT32)})

    where = joined(located, "node", "passage")
    documents = pa.chunked_array(
        [chunk for t in passages if t.of.passage for chunk in t.rows.column(t.of.passage.document).cast(pa.string()).chunks], pa.string()
    ).combine_chunks()
    codes = documents.dictionary_encode()
    nodes, of = where.column("node").to_numpy(), pc.fill_null(codes.indices, -1).to_numpy(zero_copy_only=False)[where.column("passage").to_numpy() - size]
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


def kept_bytes(structure: GraphStructure) -> int:
    """What the structure holds, counted against the pod's one answer budget: every buffer its tables reference, each once,
    which is all it holds of its read (:func:`read_tables`, `docs/design/data-path.md` §6). It is no more than the read counted:
    that counts each row's id, 8 bytes, which is dropped once read, and what the structure adds is at most that a row, a
    relationship's two numbers or a node's two counts; and a column, with a bit a row that says which are null, once for each
    node type that keeps it, whose rows are its own (:func:`_node_tables`) where a key is null or held twice."""
    says = [pa.table(t.says) for t in structure.told]
    own = [t.rows for t in (*structure.drawn, *structure.passages)]
    return held_bytes(*own, *says, structure.ends, structure.located, structure.counts)


class _Kept(BaseModel):
    """A dataset's graph as the pod's answers keep it."""

    structure: GraphStructure
    #: What the bounded read left out of the tables, as a person reads it, or ``None`` when every row was read.
    cut: str | None
    #: What it holds, counted against the pod's one answer budget.
    size: int


class DatasetGraph(BaseModel):
    """A dataset's graph as a request is answered from it, and the key of the tables it was read from."""

    model_config = ConfigDict(arbitrary_types_allowed=True)

    structure: GraphStructure
    #: What the bounded read left out of the tables, as a person reads it, or ``None`` when every row was read.
    cut: str | None
    key: AnswerKey

    def answering(self, *request: object) -> AnswerKey:
        """The key of one door's answer from it. What the build's read left out is part of it: a deadline makes the same
        tables' build depend on how fast they were read, so an answer from a build that read more is never taken for one the
        browser holds."""
        return AnswerKey(dataset=self.key.dataset, reads=self.key.reads, request=request_digest(self.key.request, self.cut, *request))


def kept_graph(answers: Answers, handle: DatasetHandle, slots: BuildSlots) -> DatasetGraph | None:
    """The graph of the caller's dataset, or ``None`` where its description declares none or a table of it is absent, which
    the catalog is asked at each request: one written after the app started is served without a restart.

    Every table it is built from is opened AS THE CALLER before anything kept is served (a refusal propagates), and the
    versions of all of them key it (`workbench.lancekit.answers`), so a write to any one builds it again. Built once however
    many ask for it cold: a cold build takes one of the viewer's derived build slots for its read and its build, and the
    callers that ask while it is built wait for it and take none.

    Raises:
        BuildsBusy: The graph is cold and every derived build slot is taken (503 with Retry-After).
        ServiceUnavailableError: The pod keeps no answers, so it would build the graph for every door.
    """
    binding = handle.declared.graph
    if binding is None or not all(handle.has_table(name) for name in binding.tables()):
        return None
    if answers.max_bytes == 0:
        raise ServiceUnavailableError(
            "this viewer keeps no answers (WORKBENCH_ANSWER_BYTES is 0), and a dataset's graph is answered only from one it "
            "keeps: give the viewer an answer budget (the chart's media.viewer.answerBytes)"
        )
    limit = answers.most_kept
    opened, key = keyed_reads(handle, binding.tables(), "graph", limit)

    def build() -> _Kept:
        with slots.acquire():
            tables, left_out = read_tables(binding, opened, budget(), limit)
            structure = structure_of(binding, tables)
        built = _Kept(structure=structure, cut=left_out, size=kept_bytes(structure))
        if built.size > answers.most_kept:
            logger.warning(
                "the graph of %s is counted %d bytes, past the %d one kept answer may take, so it is served unkept and built again at its next door",
                handle.id,
                built.size,
                answers.most_kept,
            )
        return built

    kept = answers.get_or_build(key, build, lambda built: built.size)
    return DatasetGraph(structure=kept.structure, cut=kept.cut, key=key)


__all__ = ["DatasetGraph", "GraphStructure", "NodeTable", "as_keys", "kept_graph"]
