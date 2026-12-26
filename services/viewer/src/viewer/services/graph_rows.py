"""The dataset's own rows a selection of a graph's nodes and passages is found in, for the panels to list, light and send.

A node's rows are the items themselves where its type is read from the items' table, and otherwise the items its passages
are. A passage read from the items' table is the row its key names. One read from a table of its own names its document and
holds its words, and no key of the row it was made from, so it is the row of its document that says the same
(:class:`_Said`).
"""

from __future__ import annotations

from collections.abc import Callable, Iterable
from typing import TYPE_CHECKING, Any, Final

import numpy as np
import pyarrow as pa
from pydantic import BaseModel, Field

from viewer.services.dataset_graph import GraphStructure, NodeTable, as_keys
from viewer.services.plain_rows import SCAN_OPTIONS
from workbench.lancekit.cells import GROUP_ROWS, ROW_ID, as_it_is, read_rows
from workbench.lancekit.introspect import is_text_type
from workbench.lancekit.predicate import eq, or_
from workbench.lancekit.read_summary import cut, scan, scan_batches


if TYPE_CHECKING:
    import lance

    from workbench.lancekit.descriptor import Declared


#: The most items and passages a selection's rows are looked for by: as many rows as the atlas's door answers of one selection.
MOST_LOOKED_FOR: Final = 1_000
#: How far apart, in seconds, a passage's start and a row's may lie and be one moment: what a float32 column rounds.
_SAME_MOMENT: Final = 0.01


class FoundRows(BaseModel):
    """The rows found, in the order the passages run, how many passages there are, and why not all were."""

    rowids: list[int] = Field(default_factory=list)
    passages: int = 0
    left_out: str | None = None


class _Said:
    """The passages a selection is looked for by, by their words, and which of them a row of the dataset is.

    A passage is the row of its document whose words it holds, whole or as the start of them: a graph's writer may keep
    only the first few hundred characters. In a timed dataset it is the one that also starts when the passage does, so two
    rows that say the same are told apart; elsewhere a passage shorter than :data:`CUT_CHARS` is no cut one, and must say
    it all.
    """

    #: The shortest text taken for the start of a longer one where no time tells which.
    CUT_CHARS: Final = 100

    def __init__(self, passages: Iterable[tuple[int, dict[str, Any]]], *, timed: bool) -> None:
        self._timed = timed
        self._of: dict[str, list[tuple[int, str, float]]] = {}
        for place, passage in passages:
            if passage["doc_id"] is not None:
                self._of.setdefault(str(passage["doc_id"]), []).append((place, passage["text"], passage["start"] or 0.0))

    def documents(self, kind: pa.DataType) -> list[object]:
        """The documents the passages are of, as a column of ``kind`` holds them: none for one it could not hold."""
        return as_keys(list(self._of), kind).drop_null().to_pylist()

    def said_by(self, doc: object, text: str, start: float | None) -> list[int]:
        """The places of the passages the row of ``doc`` saying ``text`` (at ``start``) is."""
        return [
            place
            for place, words, at in self._of.get(str(doc), ())
            if (self._timed and start is not None and abs(at - start) < _SAME_MOMENT and text.startswith(words))
            or (not self._timed and (words == text or (len(words) >= self.CUT_CHARS and text.startswith(words))))
        ]


def _keyed(tables: Iterable[NodeTable], numbers: np.ndarray) -> list[tuple[str, int, object]]:
    """Each of ``numbers`` that one of ``tables`` holds: its key column, its number and its key."""
    found: list[tuple[str, int, object]] = []
    for table in tables:
        here = numbers[(numbers >= table.first) & (numbers < table.first + table.rows.num_rows)]
        keys = table.rows.column(table.of.key).take(pa.array(here - table.first, pa.int64())).to_pylist()
        found += [(table.of.key, int(number), key) for number, key in zip(here, keys, strict=True)]
    return found


def rows_of(
    graph: GraphStructure,
    nodes: np.ndarray,
    passages: np.ndarray,
    declared: Declared,
    items: lance.LanceDataset,
    *,
    passed: Callable[[], bool],
    seconds: float,
) -> FoundRows:
    """The rows of ``items``, the table ``declared``'s first search lists, the drawn ``nodes`` are found in and ``passages``
    are, at most :data:`MOST_LOOKED_FOR` of their own rows and passages looked for, their documents' rows read until
    ``passed`` says the ``seconds`` a door may take are over."""
    assert declared.search is not None, "a dataset with items has a search over them"
    table = declared.search.row_table
    own = _keyed((t for t in graph.drawn if t.of.table == table), nodes)[:MOST_LOOKED_FOR]
    named = np.union1d(graph.passages_of(nodes), passages)
    said = graph.passages_as_said(named, MOST_LOOKED_FOR - len(own))
    left_out: list[str] = []
    if len(named) > said.num_rows:
        left_out.append(f"the first {said.num_rows:,} of {len(named):,} passages are looked for")
        cut("passages a selection is looked for by", f"{said.num_rows:,} of {len(named):,}")
    #: Each row found, by where the first node or passage it is stands.
    found: dict[int, int] = {}
    place_of = {number: len(own) + i for i, number in enumerate(said.column("number").to_pylist())}
    direct = _keyed((t for t in graph.passages if t.of.table == table), said.column("number").to_numpy())
    by_key = [(column, place, key) for place, (column, _, key) in enumerate(own)] + [(column, place_of[number], key) for column, number, key in direct]
    for column in dict.fromkeys(column for column, _, _ in by_key):
        places: dict[object, int] = {}
        for named_by, place, key in by_key:
            if named_by == column:
                places.setdefault(key, place)
        for batch in scan_batches(items, columns=[column], filter=or_(*(eq(column, key) for key in places)), with_row_id=True, **SCAN_OPTIONS):
            for rowid, key in zip(batch.column("_rowid").to_pylist(), batch.column(column).to_pylist(), strict=True):
                found[rowid] = min(found.get(rowid, places[key]), places[key])

    keyed = {number for _, number, _ in direct}
    spoken = [(place_of[passage["number"]], passage) for passage in said.to_pylist() if passage["number"] not in keyed]
    words, key = declared.display.body, declared.identity.doc_key
    if spoken and (words is None or words not in items.schema.names or not is_text_type(items.schema.field(words).type)):
        left_out.append("the dataset names no text of its rows a passage could be found by")
    elif spoken and key not in items.schema.names:
        left_out.append("the dataset's rows name no document a passage could be looked for in")
    elif spoken and words is not None:
        spoken_in: str = words
        time_column = declared.time.start if declared.time is not None and declared.time.start in items.schema.names else None
        wanted = _Said(spoken, timed=time_column is not None)
        matched: set[int] = set()
        in_them = or_(*(eq(key, doc) for doc in wanted.documents(items.schema.field(key).type)))
        beside = [key, *([time_column] if time_column is not None else [])]
        rows = scan(items, columns=beside, filter=in_them, with_row_id=True) if in_them else pa.table({name: [] for name in (*beside, ROW_ID)})
        starts = rows.column(time_column).to_pylist() if time_column is not None else [None] * rows.num_rows
        of = dict(zip(rows.column(ROW_ID).to_pylist(), zip(rows.column(key).to_pylist(), starts, strict=True), strict=True))

        def heard(read: pa.Table) -> pa.Table:
            """The passages looked for in the words read, of which none are kept."""
            for rowid, text in zip(read.column(ROW_ID).to_pylist(), read.column(spoken_in).to_pylist(), strict=True):
                doc, start = of[rowid]
                if at := wanted.said_by(doc, text or "", start):
                    found[rowid] = min(found.get(rowid, at[0]), at[0])
                    matched.update(at)
            return read.set_column(read.schema.get_field_index(spoken_in), spoken_in, pa.nulls(read.num_rows, pa.string()))

        for first in range(0, rows.num_rows, GROUP_ROWS):
            read_rows(items, {spoken_in: as_it_is(spoken_in)}, heard, rows.column(ROW_ID).slice(first, GROUP_ROWS))
            if passed():
                left_out.append(f"the documents' rows were read until {seconds:g} s")
                cut("deadline of a graph query", f"{seconds:g} s")
                break
        else:
            if unsaid := len(spoken) - len(matched):
                left_out.append(f"no row of the dataset holds the words of {unsaid:,} of the {said.num_rows:,} passages")
    ordered: list[int] = sorted(found, key=lambda rowid: (found[rowid], rowid))
    return FoundRows(rowids=ordered, passages=len(named), left_out="; ".join(left_out) or None)


__all__ = ["MOST_LOOKED_FOR", "FoundRows", "rows_of"]
