"""A row with integer key fields is found in a real table, where Lance refuses to compare them with text."""

from __future__ import annotations

from typing import Any

import lancedb
import pyarrow as pa

from search.services.similar import key_predicate, seed_vector
from workbench.lancekit.descriptor import Declared


KEY_FIELDS = ["doc_id", "speech_id", "chunk_id"]
DECLARED = Declared.model_validate({"identity": {"key_fields": KEY_FIELDS, "doc_key": "doc_id"}})

_DIM = 4


def _seeded_table(path: Any) -> Any:
    schema = pa.schema(
        [
            pa.field("doc_id", pa.utf8()),
            pa.field("speech_id", pa.int64()),
            pa.field("chunk_id", pa.int64()),
            pa.field("embedding", pa.list_(pa.float32(), _DIM)),
        ]
    )
    rows = pa.table(
        {
            "doc_id": pa.array(["fe00cd746463ad2c", "fe00cd746463ad2c", "a7419c0b2d5e8f31"]),
            "speech_id": pa.array([0, 0, 1], pa.int64()),
            "chunk_id": pa.array([19, 20, 1], pa.int64()),
            "embedding": pa.array([[0.1, 0.2, 0.3, 0.4], [0.5, 0.6, 0.7, 0.8], [0.9, 1.0, 1.1, 1.2]], pa.list_(pa.float32(), _DIM)),
        },
        schema=schema,
    )
    return lancedb.connect(str(path)).create_table("chunks", rows)


def test_the_seed_row_is_actually_FOUND_in_a_real_lance_table(tmp_path: Any) -> None:
    table = _seeded_table(tmp_path / "db")

    where = key_predicate(DECLARED, "fe00cd746463ad2c/0/19")
    vec = seed_vector(table, where=where, column="embedding")

    assert len(vec) == _DIM
    assert vec[0] == pa.scalar(0.1, pa.float32()).as_py(), "the predicate selected a row that is not the seed"
