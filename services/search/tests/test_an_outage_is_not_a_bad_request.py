"""Every read a search makes answers 400 for the caller's mistake, and lets an outage through as it is."""

from __future__ import annotations

from collections.abc import Iterator
from typing import TYPE_CHECKING, Any, cast

import pyarrow as pa
import pytest

from search.services import frames, service, similar
from search.services.encoders.base import Deadline
from search.services.spec import SearchSpec
from search.services.target import SearchTarget
from workbench.exceptions import ValidationError
from workbench.lancekit import nearest
from workbench.lancekit.descriptor import FtsBinding, VectorBinding


if TYPE_CHECKING:
    from workbench.lancekit.registry import DatasetHandle


#: How pylance (15.0.0) words a filter on a column the table lacks. lancedb (0.42.1) words it otherwise, and without the
#: phrase `workbench.lancekit.query_errors` looks for.
CALLER_ERROR = RuntimeError("lance error: Invalid user input: Schema error: No field named nosuch. Valid fields are doc_id, n, v")

#: The object store went away in the middle of a read.
OUTAGE = OSError("connection reset by peer while reading s3://warehouse/corpus.lance")


class _Raises:
    """A lancedb query or a Lance scanner that raises ``exc`` when it is run."""

    def __init__(self, exc: Exception) -> None:
        self._exc = exc

    def __getattr__(self, _name: str) -> Any:  # noqa: ANN401 — a stand-in for any builder method
        def _chain(*_a: object, **_k: object) -> _Raises:
            return self

        return _chain

    def to_arrow(self) -> Any:  # noqa: ANN401 — never returns
        raise self._exc

    to_table = to_arrow


class _Schema:
    def __init__(self, names: list[str]) -> None:
        self.names = names


class _Table:
    """A lancedb table or a Lance dataset whose reads raise ``exc``."""

    def __init__(self, exc: Exception, names: list[str]) -> None:
        self._exc = exc
        self.schema = _Schema(names)

    def search(self, *_a: object, **_k: object) -> _Raises:
        return _Raises(self._exc)

    def scanner(self, *_a: object, **_k: object) -> _Raises:
        return _Raises(self._exc)


class _Vec:
    """A query vector with the two parts of a numpy array that a search uses."""

    def tolist(self) -> list[float]:
        return [0.1, 0.2]

    def __iter__(self) -> Iterator[float]:
        return iter(self.tolist())


def _target(exc: Exception, **over: Any) -> SearchTarget:
    tbl = _Table(exc, ["doc_id", "v", "body"])
    target = SearchTarget(
        dataset_id="corpus",
        table_name="chunks",
        row_table_name="chunks",
        key_fields=["doc_id"],
        payload_columns=["doc_id", "body"],
        filterable=[],
        topic_columns=[],
        fts=None,
        vectors={},
        alignments_column=None,
        caption_column=None,
        body_column="body",
        row_tbl=tbl,
        row_ds=tbl,
        tables={"chunks": tbl},
    )
    for name, value in over.items():
        setattr(target, name, value)
    return target


def _ctx(target: SearchTarget) -> service.SearchContext:
    return service.SearchContext(
        target=target,
        get_reranker=lambda: None,
        spec=SearchSpec(q="hello"),
        where="n = 1",
        rerank_query="hello",
        deadline=Deadline(60),
        text_vec=_Vec(),
    )


class _StubHandle:
    """Handed only to `resolve_target`, which the test replaces."""


def _browse_args() -> dict[str, Any]:
    """The model clients of `run_search`, which a search with no query text never asks for."""
    return {
        "get_embedder": cast("Any", lambda: None),
        "get_reranker": cast("Any", lambda: None),
        "deadline": Deadline(60),
    }


def _outage_propagates(call: Any) -> None:  # noqa: ANN401 — any zero-arg callable under test
    try:
        call()
    except ValidationError as exc:
        pytest.fail(f"an object-store outage was reported to the caller as HTTP 400 {str(exc)!r} — the operator sees a client error, not an outage")
    except OSError as exc:
        assert "connection reset" in str(exc)
        return
    pytest.fail("the outage was swallowed entirely — the call returned normally")


class TestVectorSearch:
    def _search(self, exc: Exception) -> pa.Table:
        return nearest.vector_search(_Table(exc, ["v"]), [0.0], "v", payload_columns=["doc_id"], n=5, where="n = 1")

    def test_an_outage_is_not_a_400(self) -> None:
        _outage_propagates(lambda: self._search(OUTAGE))

    def test_a_malformed_predicate_is_still_a_400(self) -> None:
        with pytest.raises(ValidationError):
            self._search(CALLER_ERROR)


class TestFtsSearch:
    def _search(self, exc: Exception) -> pa.Table:
        return service._search_fts(_ctx(_target(exc, fts=FtsBinding(table="chunks", column="body"))))

    def test_an_outage_is_not_a_400(self) -> None:
        _outage_propagates(lambda: self._search(OUTAGE))

    def test_a_malformed_predicate_is_still_a_400(self) -> None:
        with pytest.raises(ValidationError):
            self._search(CALLER_ERROR)


class TestHybridSearch:
    def _search(self, exc: Exception) -> pa.Table:
        target = _target(
            exc,
            fts=FtsBinding(table="chunks", column="body"),
            vectors={"semantic": VectorBinding(table="chunks", column="v", dim=2, query_encoder="text")},
        )
        return service._search_hybrid(_ctx(target))

    def test_an_outage_is_not_a_400(self) -> None:
        _outage_propagates(lambda: self._search(OUTAGE))

    def test_a_malformed_predicate_is_still_a_400(self) -> None:
        with pytest.raises(ValidationError):
            self._search(CALLER_ERROR)


class TestBrowseScan:
    """The rows `run_search` lists for a filter with no query."""

    def _run(self, monkeypatch: pytest.MonkeyPatch, exc: Exception) -> pa.Table:
        monkeypatch.setattr(service, "resolve_target", lambda _handle, _table=None: _target(exc))
        return service.run_search(
            cast("DatasetHandle", _StubHandle()),
            spec=SearchSpec(where="n = 1"),
            filters={},
            image_bytes=None,
            **_browse_args(),
        )

    def test_an_outage_is_not_a_400(self, monkeypatch: pytest.MonkeyPatch) -> None:
        _outage_propagates(lambda: self._run(monkeypatch, OUTAGE))

    def test_a_malformed_predicate_is_still_a_400(self, monkeypatch: pytest.MonkeyPatch) -> None:
        with pytest.raises(ValidationError):
            self._run(monkeypatch, CALLER_ERROR)


class TestFrameJoin:
    def _join(self, exc: Exception) -> pa.Table:
        return frames.frames_to_row_hits(_target(exc), pa.Table.from_pylist([{"doc_id": "a", "_distance": 0.1}]), None)

    def test_an_outage_is_not_a_400(self) -> None:
        _outage_propagates(lambda: self._join(OUTAGE))

    def test_a_malformed_predicate_is_still_a_400(self) -> None:
        with pytest.raises(ValidationError):
            self._join(CALLER_ERROR)


class TestSeedLookup:
    def _seed(self, exc: Exception) -> Any:  # noqa: ANN401 — never returns
        return similar.seed_vector(_Table(exc, ["v"]), where="doc_id = 'a'", column="v")

    def test_an_outage_is_not_a_400(self) -> None:
        _outage_propagates(lambda: self._seed(OUTAGE))

    def test_a_malformed_predicate_is_still_a_400(self) -> None:
        with pytest.raises(ValidationError):
            self._seed(CALLER_ERROR)
