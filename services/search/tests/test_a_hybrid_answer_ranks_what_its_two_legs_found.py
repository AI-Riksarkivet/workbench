"""A hybrid search answers one ranking of what its keyword leg and its vector leg found: by rank, or by a weight between
their scores. A row both legs found is answered once, as the vector leg read it, and hits as good keep the order they
were found in, the vector leg's first.
"""

from __future__ import annotations

import pyarrow as pa
import pytest

from search.services.hybrid import RELEVANCE, fused_by_rank, fused_by_weight


def _leg(name: str, scores: str, found: list[tuple[int, float]]) -> pa.Table:
    return pa.table(
        {
            "_rowid": pa.array([row for row, _ in found], pa.uint64()),
            "read_by": pa.array([f"{name} {row}" for row, _ in found], pa.string()),
            scores: pa.array([score for _, score in found], pa.float32()),
        }
    )


#: Best first, as Lance answers each: rows 1 and 2 are in both legs, each the best of one.
NEAREST = _leg("near", "_distance", [(1, 0.0), (3, 0.5), (2, 1.0)])
KEYWORD = _leg("words", "_score", [(2, 4.0), (4, 3.0), (1, 2.0)])
NO_NEAREST, NO_KEYWORD = NEAREST.slice(0, 0), KEYWORD.slice(0, 0)


def _answered(table: pa.Table) -> list[tuple[str, object]]:
    assert table.column_names == ["read_by", RELEVANCE]
    return [(row["read_by"], pytest.approx(row[RELEVANCE], abs=1e-6)) for row in table.to_pylist()]


def test_by_rank_a_row_both_legs_found_comes_first_and_equals_keep_the_vector_legs_order() -> None:
    both, one = 1 / 61 + 1 / 63, 1 / 62
    assert _answered(fused_by_rank(NEAREST, KEYWORD, n=10)) == [("near 1", both), ("near 2", both), ("near 3", one), ("words 4", one)]
    assert _answered(fused_by_rank(NEAREST, KEYWORD, n=3)) == [("near 1", both), ("near 2", both), ("near 3", one)]


@pytest.mark.parametrize(
    ("nearest", "keyword", "weight", "ranked"),
    [
        pytest.param(NEAREST, KEYWORD, 0.25, [("near 2", 0.75), ("words 4", 0.375), ("near 1", 0.25), ("near 3", 0.125)], id="mostly-by-words"),
        pytest.param(NEAREST, KEYWORD, 0.75, [("near 1", 0.75), ("near 3", 0.375), ("near 2", 0.25), ("words 4", 0.125)], id="mostly-by-nearness"),
        pytest.param(NEAREST, NO_KEYWORD, 0.25, [("near 1", 1.0), ("near 3", 0.5), ("near 2", 0.0)], id="no-words-matched"),
        pytest.param(NO_NEAREST, KEYWORD, 0.25, [("words 2", 1.0), ("words 4", 0.5), ("words 1", 0.0)], id="nothing-near"),
        pytest.param(
            _leg("near", "_distance", [(5, 0.3), (6, 0.3)]), _leg("words", "_score", [(7, 2.0)]), 0.5, [("near 5", 0.5), ("near 6", 0.5), ("words 7", 0.5)],
            id="every-hit-of-a-leg-as-good",
        ),
        pytest.param(NO_NEAREST, NO_KEYWORD, 0.5, [], id="nothing-found"),
    ],
)  # fmt: skip
def test_by_weight_each_legs_scores_count_over_the_range_it_found(nearest: pa.Table, keyword: pa.Table, weight: float, ranked: list[tuple[str, float]]) -> None:
    assert _answered(fused_by_weight(nearest, keyword, weight=weight, n=10)) == ranked
