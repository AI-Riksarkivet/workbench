"""A row's key names one row, whose own vector is searched with and which is no neighbour of itself."""

from __future__ import annotations

from typing import Any

import pyarrow as pa
import pytest
from pydantic import ValidationError as PydanticValidationError

from search.services.similar import (
    SimilarSpec,
    drop_seed,
    seed_vector,
)
from workbench.exceptions import NotFoundError, ValidationError


KEY_FIELDS = ["doc_id", "speech_id", "chunk_id"]


class _Table:
    """A lancedb table that answers ``rows`` to every query."""

    def __init__(self, rows: list[dict[str, Any]], columns: list[str]) -> None:
        self.rows = rows
        self.schema = type("S", (), {"names": columns})()
        self.seen_where: str | None = None

    def search(self, *_a: Any, **_k: Any) -> _Table:
        return self

    def where(self, clause: str, **_k: Any) -> _Table:
        self.seen_where = clause
        return self

    def select(self, *_a: Any, **_k: Any) -> _Table:
        return self

    def limit(self, *_a: Any, **_k: Any) -> _Table:
        return self

    def to_arrow(self) -> pa.Table:
        return pa.Table.from_pylist(self.rows) if self.rows else pa.table({})


def test_a_key_matching_no_row_is_a_404_not_a_null_vector() -> None:
    table = _Table([], ["doc_id", "embedding"])

    with pytest.raises(NotFoundError):
        seed_vector(table, where="doc_id = 'nope'", column="embedding")


def test_a_row_whose_vector_is_null_is_refused() -> None:
    """A row may be written before it is embedded."""
    table = _Table([{"doc_id": "d1", "embedding": None}], ["doc_id", "embedding"])

    with pytest.raises(NotFoundError):
        seed_vector(table, where="doc_id = 'd1'", column="embedding")


def test_a_missing_embedding_column_is_refused_rather_than_returning_nothing() -> None:
    """`vector_search` answers no rows for such a column, which would read as nothing being alike."""
    table = _Table([{"doc_id": "d1"}], ["doc_id"])

    with pytest.raises(ValidationError):
        seed_vector(table, where="doc_id = 'd1'", column="embedding")


def test_the_seed_is_dropped_from_its_own_neighbours() -> None:
    hits = [
        {"doc_id": "d1", "speech_id": 2, "chunk_id": 3, "_distance": 0.0},
        {"doc_id": "d1", "speech_id": 2, "chunk_id": 9, "_distance": 0.11},
    ]

    kept = drop_seed(pa.Table.from_pylist(hits), "d1/2/3", KEY_FIELDS).to_pylist()

    assert [h["chunk_id"] for h in kept] == [9]


def test_only_the_seed_is_dropped_not_every_row_sharing_a_document() -> None:
    hits = [
        {"doc_id": "d1", "speech_id": 2, "chunk_id": 3, "_distance": 0.0},
        {"doc_id": "d1", "speech_id": 2, "chunk_id": 4, "_distance": 0.2},
        {"doc_id": "d1", "speech_id": 5, "chunk_id": 3, "_distance": 0.3},
    ]

    kept = drop_seed(pa.Table.from_pylist(hits), "d1/2/3", KEY_FIELDS).to_pylist()

    assert len(kept) == 2


def test_n_is_capped_so_one_call_cannot_ask_for_the_corpus() -> None:
    with pytest.raises(PydanticValidationError):
        SimilarSpec(key="d1/2/3", n=100_000)


def test_the_spec_asks_for_ONE_MORE_than_requested() -> None:
    spec = SimilarSpec(key="d1/2/3", n=24)

    assert spec.fetch_n == 25
