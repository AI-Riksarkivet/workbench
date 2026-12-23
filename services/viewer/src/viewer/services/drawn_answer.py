"""What an answer in Cypher draws (`viewer.services.queries`): the nodes its rows name, in the order they name them, and the
relationships between them.

They are found again, by their keys, in the graph the pod keeps (`viewer.services.dataset_graph`), which holds what a drawing
needs and an answer need not say: a node's name and its type. Where the answer names relationships between drawn nodes, by a
variable or along a path, those alone are drawn, each the way the row has it; where it names none, every relationship among
its nodes is, and the drawing says so. The passages it names are drawn by no graph; they are what its rows are listed by
(`viewer.services.graph_rows`).

WHAT A ROW DOES NOT SAY. A relationship of a type the statement gives is answered by its two nodes' keys alone. So one walked
either way, `-[r:KNOWS]-`, is found whichever way it goes; and where the statement leaves several types possible, or several
pairs of node types of one, whose tables name their keys alike, each that joins the row's two nodes is drawn.
"""

from __future__ import annotations

from collections.abc import Sequence
from typing import Final

import numpy as np
import pyarrow as pa
from pydantic import BaseModel, ConfigDict

from viewer.services.dataset_graph import GraphStructure
from viewer.services.query_process import GraphColumn
from workbench.arrow_answers import compute
from workbench.lancekit.descriptor import GraphBinding, GraphRelationships


#: The most nodes one answer draws, those its first rows name.
MOST_DRAWN: Final = 500


class DrawnAnswer(BaseModel):
    """What an answer draws and lists, by the numbers the graph gives them."""

    model_config = ConfigDict(arbitrary_types_allowed=True)

    #: The nodes drawn, at most :data:`MOST_DRAWN` of those named, and the relationships drawn between them.
    nodes: np.ndarray
    relationships: np.ndarray
    passages: np.ndarray
    #: How many nodes are named, and how many of them the graph as it was read does not hold.
    named: int
    missing: int
    #: Whether every relationship among the nodes drawn is, since the answer names none between nodes that are drawn.
    every: bool


def _flat(values: pa.ChunkedArray) -> tuple[np.ndarray, pa.Array]:
    """The row of each value of a column that is one, or of each in its lists, and those values."""
    held = values.combine_chunks()
    rows = np.arange(len(held))
    if pa.types.is_list(held.type):
        rows, held = compute("list_parent_indices", held).to_numpy(), compute("list_flatten", held)
    there = held.is_valid()
    return rows[there.to_numpy(zero_copy_only=False)], held.filter(there)


class _Named:
    """The nodes and relationships an answer's columns name, gathered a column at a time."""

    def __init__(self, graph: GraphStructure, declared: GraphBinding) -> None:
        self._graph, self._declared, self._size = graph, declared, graph.size
        self._drawn_types = {node.label for node in declared.nodes if node.passage is None}
        self._between = {r.type for r in declared.relationships if {r.source, r.target} <= self._drawn_types}
        #: Each node named: its row, its column and its number, a stretch of them at a time.
        self._nodes: list[tuple[np.ndarray, np.ndarray]] = [(np.zeros((2, 0), np.int64), np.zeros(0, np.int64))]
        #: The two nodes (:meth:`GraphStructure.pairs`) of each relationship named, by its type: every type between drawn
        #: nodes that a column may name one of, though no row does.
        self._pairs: dict[str, list[np.ndarray]] = {}
        self._missing: set[str] = set()

    def _add(self, place: int, rows: np.ndarray, numbers: np.ndarray) -> None:
        self._nodes.append((np.stack([rows, np.full(len(rows), place)]), numbers))

    def _by_key(self, label: str, keys: pa.Array) -> np.ndarray:
        numbers = self._graph.keyed(label, keys)
        if label in self._drawn_types:
            self._miss(label, keys, numbers < 0)
        return numbers

    def _miss(self, label: str, keys: pa.Array, where: np.ndarray) -> None:
        self._missing.update(f"{label}:{key}" for key in keys.filter(pa.array(where)).unique().to_pylist())

    def _by_id(self, ids: pa.Array) -> np.ndarray:
        codes = ids.dictionary_encode()
        named = codes.dictionary.to_pylist()
        numbers = np.maximum(self._graph.numbers(named), self._graph.passage_numbers(named))
        self._missing.update(one for one, number in zip(named, numbers, strict=True) if number < 0 and one.partition(":")[0] in self._drawn_types)
        return numbers[codes.indices.to_numpy()]

    def _join(self, held: pa.Array) -> tuple[np.ndarray, np.ndarray]:
        """The two nodes of each relationship of ``held``, which is its type and its nodes' ids."""
        source, target = (self._by_id(held.field(end)) for end in ("source", "target"))
        kinds, pairs = held.field("type").to_numpy(zero_copy_only=False), self._graph.pairs(source, target)
        for kind in self._between:
            self._pairs.setdefault(kind, []).append(pairs[kinds == kind])
        return source, target

    def nodes(self, place: int, label: str | None, values: pa.ChunkedArray) -> None:
        rows, held = _flat(values)
        self._add(place, rows, self._by_id(held) if label is None else self._by_key(label, held))

    def relationships(self, place: int, values: pa.ChunkedArray) -> None:
        rows, held = _flat(values)
        self._add(place, np.repeat(rows, 2), np.stack(self._join(held), axis=1).ravel())

    def paths(self, place: int, values: pa.ChunkedArray) -> None:
        rows, held = _flat(values)
        nodes = held.field("nodes")
        self._add(place, rows[compute("list_parent_indices", nodes).to_numpy()], self._by_id(compute("list_flatten", nodes)))
        self._join(compute("list_flatten", held.field("relationships")))

    def ends(self, columns: Sequence[GraphColumn | None], variable: str, answer: pa.Table) -> None:
        """A relationship the answer names by its two ends' keys, in the columns its table names them by."""
        own = {(c.of, c.key): place for place, c in enumerate(columns) if c is not None and c.variable == variable}
        alike: dict[tuple[int, int], list[tuple[GraphRelationships, bool]]] = {}
        for at, either in next(c.walked for c in columns if c is not None and c.variable == variable).items():
            r = self._declared.relationships[at]
            if {("source", r.source_key), ("target", r.target_key)} <= own.keys():
                alike.setdefault((own["source", r.source_key], own["target", r.target_key]), []).append((r, either))
        for places, possible in alike.items():
            self._any_of(possible, places, answer)

    def _any_of(self, possible: list[tuple[GraphRelationships, bool]], places: tuple[int, int], answer: pa.Table) -> None:
        """The relationship whose two keys the columns at ``places`` hold, one of ``possible``, each walked either way or not:
        in each row each that joins its two nodes. An end of one possible node type names a node whatever joins it."""
        keys = [answer.column(place).combine_chunks() for place in places]
        there = compute("and", keys[0].is_valid(), keys[1].is_valid())
        rows, keys = np.flatnonzero(there.to_numpy(zero_copy_only=False)), [key.filter(there) for key in keys]
        types = [list(dict.fromkeys(of)) for of in zip(*((r.source, r.target) for r, _ in possible), strict=True)]
        joined = np.zeros(len(rows), dtype=bool)
        for r, either in possible:
            two = self._graph.keyed(r.source, keys[0]), self._graph.keyed(r.target, keys[1])
            pairs = [self._graph.pairs(*way) for way in ((two, two[::-1]) if either else (two,))]
            if {r.source, r.target} <= self._drawn_types:
                self._pairs.setdefault(r.type, []).extend(pairs)
            if len(types[0]) > 1 or len(types[1]) > 1:
                held = self._graph.joined_by(r)
                here = np.isin(pairs, held[held >= 0]).any(axis=0)
                joined |= here
                for place, numbers in zip(places, two, strict=True):
                    self._add(place, rows[here], numbers[here])
        for place, of, named in zip(places, types, keys, strict=True):
            if len(of) == 1:
                self._add(place, rows, self._by_key(of[0], named))
            elif self._drawn_types.intersection(of):
                self._miss("|".join(of), named, ~joined)

    def drawn(self) -> DrawnAnswer:
        """What was named, each node once, where the first row that names it does."""
        at = np.concatenate([where for where, _ in self._nodes], axis=1)
        numbers = np.concatenate([numbers for _, numbers in self._nodes])[np.lexsort((at[1], at[0]))]
        numbers = numbers[numbers >= 0]
        numbers = numbers[np.sort(np.unique(numbers, return_index=True)[1])]
        nodes = numbers[numbers < self._size]
        lines = self._graph.among(nodes[:MOST_DRAWN])
        if self._pairs:
            lines = lines[self._are_named(lines)]
        return DrawnAnswer(
            nodes=nodes[:MOST_DRAWN],
            relationships=lines,
            passages=numbers[numbers >= self._size],
            named=len(nodes) + len(self._missing),
            missing=len(self._missing),
            every=len(lines) > 0 and not self._pairs,
        )

    def _are_named(self, lines: np.ndarray) -> np.ndarray:
        """Whether each relationship of the graph's is one the answer names, by its type, its two nodes and which way it goes."""
        named = np.zeros(len(lines), dtype=bool)
        for table in self._graph.told:
            here = np.flatnonzero((lines >= table.first) & (lines < table.first + table.count))
            pairs = self._graph.joined_by(table.of)[lines[here] - table.first]
            named[here] = np.isin(pairs, np.concatenate([np.zeros(0, np.int64), *self._pairs.get(table.of.type, [])]))
        return named


def drawn_answer(answer: pa.Table, columns: Sequence[GraphColumn | None], graph: GraphStructure, declared: GraphBinding) -> DrawnAnswer:
    """What ``answer`` draws of ``graph``, the graph ``declared`` declares, where ``columns`` says what each of its columns
    names of it."""
    named = _Named(graph, declared)
    for place, column in enumerate(columns):
        if column is None:
            continue
        match column.of:
            case "nodes":
                named.nodes(place, column.type, answer.column(place))
            case "relationships":
                named.relationships(place, answer.column(place))
            case "paths":
                named.paths(place, answer.column(place))
    for variable in dict.fromkeys(column.variable for column in columns if column is not None and column.of in ("source", "target")):
        named.ends(columns, variable, answer)
    return named.drawn()


__all__ = ["DrawnAnswer", "drawn_answer"]
