"""Find similar: the units of a dataset nearest one item's own, which a project's listing narrows to its items.

The query is the item's OWN stored vector, read from its row, so no query encoder is needed: a Lance nearest-neighbour
search with that vector (`workbench.lancekit.nearest.vector_search`, the one search's legs ask through). Which vectors:
the dataset's search binding, else its `sampling.embeddings` (`nearest.similarity_binding`), so the grid finds the
neighbours the viewer lists of the same item.

Bounded: at most `MAX_NEIGHBOURS` rows are asked of Lance, and those are all the listing narrows to the project's items,
so a project's item farther out than that is not found. Every function here is blocking (a dataset is resolved and its
tables read, as the caller), so an async door runs it in the threadpool.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Final

from pydantic import BaseModel

from annotator.annotations.unit import UnitKeyError, unit_of_row
from annotator.corpus import Corpus, resolve
from annotator.sampling_reads import cells_of, units_of
from workbench.governed.token_exchange import LakehouseCaller
from workbench.lancekit.nearest import NothingToCompare, compared_by, no_vectors, similarity_binding, vector_search
from workbench.lancekit.predicate import and_, eq, or_
from workbench.lancekit.read_summary import scan
from workbench.lancekit.registry import table_dataset
from workbench.media.read_route import once_more


if TYPE_CHECKING:
    from workbench.media.state import AppState


#: How many of the dataset's rows nearest an item are asked of Lance, and so the most units a listing narrows to the
#: project's items: a cap on what one keypress costs, past which a person narrows by other filters.
MAX_NEIGHBOURS: Final = 200


class Neighbours(BaseModel):
    """The units nearest one item, nearest first (the item's own left out), rows of the item's own table, and the vectors
    they were found in."""

    dataset: str
    #: The table the units are of, and the one an item that records none was read from, by their qualified names.
    table: str | None
    items_table: str | None
    units: list[str]
    #: `<table>.<column>`.
    vectors: str
    model: str | None


def _doc_keys(corpus: Corpus, fields: list[str], hits: list[dict[str, object]]) -> dict[tuple[object, ...], object]:
    """The doc key of each of ``hits``, by its ``fields``' values, read from a table that names it beside them (the
    item's own table first): for vectors held in a table that names its rows by the key fields alone.

    Raises:
        NothingToCompare: No table of the dataset names the doc key beside those fields.
    """
    doc_key = corpus.declared.identity.doc_key
    tables = corpus.handle.descriptor.tables
    search = corpus.declared.search
    names = [*([search.row_table] if search else []), *tables]
    table = next((n for n in names if (info := tables.get(n)) and all(info.column(f) is not None for f in [doc_key, *fields])), None)
    if table is None:
        raise NothingToCompare(f"{corpus.id}'s vectors name their rows without {doc_key}, and no table of it names {doc_key} beside them")
    if not hits:
        return {}
    where = or_(*(and_(*(eq(f, hit[f]) for f in fields)) for hit in hits))
    rows = scan(table_dataset(corpus.handle, table), columns=[doc_key, *fields], filter=where).to_pylist()
    return {tuple(row[f] for f in fields): row[doc_key] for row in rows}


@once_more
def neighbours(state: AppState, caller: LakehouseCaller, dataset: str | None, key: str, table: str | None) -> Neighbours:
    """The units of ``dataset`` nearest the unit ``key`` of ``table`` (`ItemSource.table`), read as ``caller``, each spelled as an item of it is sent
    (`unit_of_row`); a row no unit key can name is passed over.

    Raises:
        NothingToCompare: The dataset declares no vectors, or the unit holds none others can be compared with.
        UnitKeyError: A key the dataset's identity cannot name.
    """
    whole = resolve(state, dataset, caller)
    table = table or whole.items_table
    corpus = whole.of_items_from(table)
    if corpus is None:
        raise NothingToCompare(f"{whole.id} no longer lists its items by {table}, so no item read from it can be found like another")
    binding = similarity_binding(corpus.declared)
    if binding is None and corpus.items_from is not None:
        raise NothingToCompare(f"{corpus.id} declares no embeddings of {corpus.items_from}, so no item read from it can be found like another")
    if binding is None:
        raise NothingToCompare(no_vectors(corpus.handle.descriptor))
    (unit,) = units_of(corpus, [key])
    vectors = f"{binding.table}.{binding.column}"
    cells, _version = cells_of(corpus, binding.table, binding.column, [unit])
    seed = compared_by(cells.get(unit.key), f"item {unit.key} of {corpus.id}", vectors)
    declared, tables = corpus.declared, corpus.handle.descriptor.tables
    info = tables[binding.table]
    held = [f for f in declared.identity.item_fields if info.column(f) is not None]
    # One more than the cap: the item is its own nearest row, and is left out.
    hits = vector_search(table_dataset(corpus.handle, binding.table), seed, binding.column, payload_columns=held, n=MAX_NEIGHBOURS + 1, where=None).to_pylist()
    doc_key = declared.identity.doc_key
    if doc_key not in held:
        doc_of = _doc_keys(corpus, held, hits)
        hits = [hit | {doc_key: doc_of.get(tuple(hit[f] for f in held))} for hit in hits]
    found: dict[str, None] = {}
    for hit in hits:
        try:
            found[unit_of_row(declared, tables, hit).key] = None
        except UnitKeyError:
            continue
    found.pop(unit.key, None)
    return Neighbours(dataset=corpus.id, table=table, items_table=whole.items_table, units=list(found)[:MAX_NEIGHBOURS], vectors=vectors, model=binding.model)


__all__ = ["MAX_NEIGHBOURS", "Neighbours", "neighbours"]
