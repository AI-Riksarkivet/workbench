"""Find similar: the units of a dataset nearest one item's own, which a project's listing narrows to its items.

The query is the item's OWN stored vector, read from its row, so no query encoder is needed: a Lance nearest-neighbour
search with that vector (`workbench.lancekit.nearest.vector_search`, the one search's legs and its "more like this" ask
through). Which vectors: the dataset's search binding, else its `sampling.embeddings` (`nearest.similarity_binding`), so
the grid finds the neighbours the dataset's own similar search finds.

Bounded: at most `MAX_NEIGHBOURS` rows are asked of Lance, and those are all the listing narrows to the project's items,
so a project's item farther out than that is not found. Every function here is blocking (a dataset is resolved and its
tables read, as the caller), so an async door runs it in the threadpool.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Final

from pydantic import BaseModel

from annotator.annotations.unit import UnitKeyError, unit_fields, unit_of_row
from annotator.corpus import Corpus, resolve
from annotator.sampling_reads import embeddings, units_of
from workbench.governed.token_exchange import LakehouseCaller
from workbench.lancekit.nearest import no_vectors, similarity_binding, vector_search
from workbench.lancekit.predicate import and_, eq, or_
from workbench.lancekit.registry import table_dataset


if TYPE_CHECKING:
    from workbench.media.state import AppState


#: How many of the dataset's rows nearest an item are asked of Lance, and so the most units a listing narrows to the
#: project's items: a cap on what one keypress costs, past which a person narrows by other filters.
MAX_NEIGHBOURS: Final = 200


class NothingToCompare(Exception):
    """The dataset declares no vectors to compare its items in, or the item holds none: what a find-similar answers in its
    body, beside an empty page, since it is a state of the dataset, not a refused request."""


class Neighbours(BaseModel):
    """The units nearest one item, nearest first (the item's own left out), and the vectors they were found in."""

    dataset: str
    units: list[str]
    #: `<table>.<column>`.
    vectors: str
    model: str | None


def _doc_keys(corpus: Corpus, fields: list[str], hits: list[dict[str, object]]) -> dict[tuple[object, ...], object]:
    """The doc key of each of ``hits``, by its ``fields``' values, read from a table that names it beside them (the
    default search's row table first): for vectors held in a table that names its rows by the key fields alone.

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
    rows = table_dataset(corpus.handle, table).to_table(columns=[doc_key, *fields], filter=where).to_pylist()
    return {tuple(row[f] for f in fields): row[doc_key] for row in rows}


def neighbours(state: AppState, caller: LakehouseCaller, dataset: str | None, key: str) -> Neighbours:
    """The units of ``dataset`` nearest the unit ``key``, read as ``caller``, each spelled as an item of it is sent
    (`unit_of_row`); a row no unit key can name is passed over.

    Raises:
        NothingToCompare: The dataset declares no vectors, or the unit holds none.
        UnitKeyError: A key the dataset's identity cannot name.
    """
    corpus = resolve(state, dataset, caller)
    binding = similarity_binding(corpus.declared, corpus.handle.descriptor.tables)
    if binding is None:
        raise NothingToCompare(no_vectors(corpus.id))
    (unit,) = units_of(corpus, [key])
    vectors = f"{binding.table}.{binding.column}"
    seed = embeddings(corpus, binding, [unit]).get(unit.key)
    if seed is None:
        raise NothingToCompare(f"item {unit.key} of {corpus.id} holds no vector in {vectors} to compare by")
    declared, tables = corpus.declared, corpus.handle.descriptor.tables
    info = tables[binding.table]
    held = [f for f in unit_fields(declared.identity) if info.column(f) is not None]
    # One more than the cap: the item is its own nearest row, and is left out.
    hits = vector_search(corpus.handle.open_table(binding.table), seed, binding.column, payload_columns=held, n=MAX_NEIGHBOURS + 1, where=None).to_pylist()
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
    return Neighbours(dataset=corpus.id, units=list(found)[:MAX_NEIGHBOURS], vectors=vectors, model=binding.model)


__all__ = ["MAX_NEIGHBOURS", "Neighbours", "NothingToCompare", "neighbours"]
