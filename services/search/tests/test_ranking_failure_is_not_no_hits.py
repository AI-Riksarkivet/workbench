"""A ranking of frames that fails is an error, and never an answer with no hits."""

from __future__ import annotations

from typing import Any

import pytest

from search.services import frames
from workbench.exceptions import ServiceUnavailableError


def _rank_that(*, scoped_exc: Exception | None, unscoped_exc: Exception | None, rows: list[dict[str, Any]] | None = None):
    calls: list[bool] = []

    def rank(*, scoped: bool) -> list[dict[str, Any]]:
        calls.append(scoped)
        exc = scoped_exc if scoped else unscoped_exc
        if exc is not None:
            raise exc
        return rows if rows is not None else [{"id": 1}]

    return rank, calls


def test_a_failed_UNSCOPED_rank_is_reported_not_rendered_as_no_hits() -> None:
    rank, _ = _rank_that(scoped_exc=None, unscoped_exc=RuntimeError("object store connection reset"))

    with pytest.raises(ServiceUnavailableError) as caught:
        frames._ranked_or_fallback(rank, scoped=False)
    assert "connection reset" in str(caught.value) or "rank" in str(caught.value).lower()


def test_the_scoped_to_unscoped_RETRY_still_works() -> None:
    """A scope may name a column that only the row table has."""
    rank, calls = _rank_that(
        scoped_exc=RuntimeError("Invalid user input: Schema error: No field named meta_year"),
        unscoped_exc=None,
        rows=[{"id": 7}],
    )

    assert frames._ranked_or_fallback(rank, scoped=True) == [{"id": 7}]
    assert calls == [True, False], "the unscoped retry did not run"


def test_BOTH_failing_still_reports_rather_than_returning_empty() -> None:
    rank, calls = _rank_that(scoped_exc=RuntimeError("no field named x"), unscoped_exc=RuntimeError("read timed out"))

    with pytest.raises(ServiceUnavailableError):
        frames._ranked_or_fallback(rank, scoped=True)
    assert calls == [True, False]


def test_a_working_ranker_is_untouched() -> None:
    rank, calls = _rank_that(scoped_exc=None, unscoped_exc=None, rows=[{"id": 1}, {"id": 2}])

    assert frames._ranked_or_fallback(rank, scoped=False) == [{"id": 1}, {"id": 2}]
    assert calls == [False], "an unscoped call must not attempt a scoped rank first"
