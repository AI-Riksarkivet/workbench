"""The one nearest-neighbour query (`workbench.lancekit.nearest.vector_search`) answers the same rows at the same distances
through a lancedb table, as search and the annotator open one, and through a Lance dataset, as the viewer does."""

from __future__ import annotations

from pathlib import Path

import lance
import lancedb
import numpy as np
import pyarrow as pa
import pytest

from workbench.lancekit.nearest import vector_search


@pytest.mark.parametrize("metric", ["cosine", "l2"])
def test_both_handles_answer_the_same_neighbours(tmp_path: Path, metric: str) -> None:
    rng = np.random.default_rng(7)
    values = rng.normal(size=(2000, 8)).astype("float32")
    rows = pa.table({"id": pa.array(range(2000)), "v": pa.FixedSizeListArray.from_arrays(pa.array(values.reshape(-1)), 8)})
    table = lancedb.connect(tmp_path).create_table("rows", rows)
    dataset = lance.dataset(tmp_path / "rows.lance")
    dataset.create_index("v", "IVF_PQ", num_partitions=16, num_sub_vectors=4, metric=metric)
    table.checkout_latest()

    def asked(handle: object) -> list[tuple[int, float]]:
        found = vector_search(handle, values[3].tolist(), "v", payload_columns=["id"], n=10, where="id % 2 = 1", metric=metric)
        return [(row["id"], row["_distance"]) for row in found.to_pylist()]

    through_lance = asked(lance.dataset(tmp_path / "rows.lance"))
    assert through_lance[0] == (3, pytest.approx(0, abs=1e-6))
    assert through_lance == asked(table)
