"""A ranking left out of an ``all`` search is logged, and so is a caption read that fails."""

from __future__ import annotations

import logging
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import lance
import pyarrow as pa
import pytest

from search.services import service
from search.services.encoders.base import Deadline
from search.services.postprocess import attach_captions
from search.services.spec import SearchSpec
from search.services.target import SearchTarget
from tests.media_catalog import write_table
from workbench.exceptions import ValidationError
from workbench.lancekit.descriptor import FtsBinding, VectorBinding


#: How pylance (15.0.0) words a filter on a column the table lacks. lancedb (0.42.1) words it otherwise, and without the
#: phrase `workbench.lancekit.query_errors` looks for.
CALLER_ERROR = RuntimeError("lance error: Invalid user input: Schema error: No field named nosuch. Valid fields are doc_id, v, body")

#: The object store went away in the middle of a read.
OUTAGE = OSError("connection reset by peer while reading s3://warehouse/corpus.lance")


class _Builder:
    """A lancedb query that answers ``rows``, or raises ``exc``, when it is run."""

    def __init__(self, exc: Exception | None, rows: list[dict[str, Any]]) -> None:
        self._exc = exc
        self._rows = rows

    def __getattr__(self, _name: str) -> Any:  # noqa: ANN401 — a stand-in for any builder method
        def _chain(*_a: object, **_k: object) -> _Builder:
            return self

        return _chain

    def to_arrow(self) -> pa.Table:
        if self._exc is not None:
            raise self._exc
        return pa.Table.from_pylist(self._rows)


class _Schema:
    def __init__(self, names: list[str]) -> None:
        self.names = names


class _Table:
    """A row table whose keyword leg and vector leg fail apart from each other.

    The vector leg passes its query as a list, and the keyword leg passes a ``MatchQuery``.
    """

    def __init__(self, *, fts_exc: Exception | None = None, vec_exc: Exception | None = None, rows: list[dict[str, Any]] | None = None) -> None:
        self._fts_exc = fts_exc
        self._vec_exc = vec_exc
        self._rows = rows if rows is not None else [{"doc_id": "a", "body": "hello"}]
        self.schema = _Schema(["doc_id", "v", "body"])

    def search(self, query: object, *_a: object, **_k: object) -> _Builder:
        is_vector = isinstance(query, list)
        return _Builder(self._vec_exc if is_vector else self._fts_exc, self._rows)


class _Vec:
    """A query vector with the two parts of a numpy array that a search uses."""

    def tolist(self) -> list[float]:
        return [0.1, 0.2]

    def __iter__(self) -> Iterator[float]:
        return iter(self.tolist())


_SEMANTIC = VectorBinding(table="chunks", column="v", dim=2, query_encoder="text")


def _target(tbl: _Table, *, fts: FtsBinding | None, vectors: dict[str, VectorBinding]) -> SearchTarget:
    return SearchTarget(
        dataset_id="corpus",
        table_name="chunks",
        row_table_name="chunks",
        key_fields=["doc_id"],
        payload_columns=["doc_id", "body"],
        filterable=[],
        topic_columns=[],
        fts=fts,
        vectors=vectors,
        alignments_column=None,
        caption_column=None,
        body_column="body",
        row_tbl=tbl,
        row_ds=tbl,
        tables={"chunks": tbl},
    )


def _ctx(target: SearchTarget) -> service.SearchContext:
    return service.SearchContext(
        target=target,
        get_reranker=lambda: None,
        spec=SearchSpec(q="hello", mode="all"),
        where=None,
        rerank_query="hello",
        deadline=Deadline(60),
        text_vec=_Vec(),
    )


_FTS = FtsBinding(table="chunks", column="body")


class TestTheFtsLegOfAll:
    def test_an_outage_is_not_swallowed(self) -> None:
        ctx = _ctx(_target(_Table(fts_exc=OUTAGE), fts=_FTS, vectors={"semantic": _SEMANTIC}))

        with pytest.raises(OSError, match="connection reset"):
            service._search_all(ctx)

    def test_a_malformed_query_drops_the_leg_and_LOGS_it(self, caplog: pytest.LogCaptureFixture) -> None:
        ctx = _ctx(_target(_Table(fts_exc=CALLER_ERROR), fts=_FTS, vectors={"semantic": _SEMANTIC}))

        with caplog.at_level(logging.WARNING, logger="search.services.service"):
            hits = service._search_all(ctx).to_pylist()

        assert [h["doc_id"] for h in hits] == ["a"], "the surviving vector leg must still be fused"
        assert caplog.records, "the FTS leg was dropped from the fused search and NOTHING recorded it"
        assert any(r.exc_info for r in caplog.records), "the drop was logged without the exception that caused it"


class TestTheVectorLegsOfAll:
    def test_an_outage_is_not_swallowed(self) -> None:
        ctx = _ctx(_target(_Table(vec_exc=OUTAGE), fts=None, vectors={"semantic": _SEMANTIC}))

        with pytest.raises(OSError, match="connection reset"):
            service._search_all(ctx)

    def test_a_malformed_query_drops_the_leg_and_LOGS_it(self, caplog: pytest.LogCaptureFixture) -> None:
        """`vector_search` has made a `ValidationError` of the mistake before the leg is judged."""
        ctx = _ctx(_target(_Table(vec_exc=CALLER_ERROR), fts=_FTS, vectors={"semantic": _SEMANTIC}))

        with caplog.at_level(logging.WARNING, logger="search.services.service"):
            hits = service._search_all(ctx).to_pylist()

        assert [h["doc_id"] for h in hits] == ["a"], "the surviving FTS leg must still be fused"
        assert caplog.records, "the vector leg was dropped from the fused search and NOTHING recorded it"


class TestEveryLegDropped:
    def test_a_fusion_with_nothing_left_to_fuse_is_not_an_empty_200(self, caplog: pytest.LogCaptureFixture) -> None:
        ctx = _ctx(_target(_Table(fts_exc=CALLER_ERROR, vec_exc=CALLER_ERROR), fts=_FTS, vectors={"semantic": _SEMANTIC}))

        with caplog.at_level(logging.WARNING, logger="search.services.service"), pytest.raises(ValidationError):
            service._search_all(ctx)


def _frames(root: Path, columns: dict[str, pa.Array] | None = None) -> lance.LanceDataset:
    """A frame table in a directory catalog, by default with a caption for frame 0 of document ``a``."""
    data = pa.table(columns or {"doc_id": ["a", "a"], "frame_idx": pa.array([0, 1], pa.int64()), "caption": ["a cat", "a tail"]})
    return write_table(root, ["acme", "corpus", "frames"], data)


def _hits() -> pa.Table:
    return pa.Table.from_pylist([{"doc_id": "a", "body": "hello"}])


class TestAttachCaptions:
    def test_a_failed_scan_is_LOGGED_not_rendered_as_no_captions(self, tmp_path: Path, caplog: pytest.LogCaptureFixture) -> None:
        """The frame table has captions but no ``frame_idx``, so Lance refuses the scan's filter."""
        frames = _frames(tmp_path, {"doc_id": ["a"], "caption": ["a cat"]})

        with caplog.at_level(logging.WARNING, logger="search.services.postprocess"):
            attach_captions(frames, _hits(), caption_column="caption", key_fields=["doc_id"])

        assert caplog.records, "the caption scan failed and NOTHING recorded it"
        assert any(r.exc_info for r in caplog.records), "the failure was logged without the exception that caused it"

    @pytest.mark.parametrize(
        ("frame_columns", "hits"),
        [
            (None, _hits()),
            ({"doc_id": ["a"], "frame_idx": pa.array([0], pa.int64())}, _hits()),
            ({}, pa.table({"doc_id": pa.array([], pa.string()), "body": pa.array([], pa.string())})),
        ],
        ids=["no-frame-table", "no-caption-column", "no-hits"],
    )
    def test_genuine_ABSENCE_stays_a_silent_no_op(
        self, tmp_path: Path, frame_columns: dict[str, Any] | None, hits: pa.Table, caplog: pytest.LogCaptureFixture
    ) -> None:
        frames = None if frame_columns is None else _frames(tmp_path, frame_columns or None)
        with caplog.at_level(logging.WARNING, logger="search.services.postprocess"):
            hits = attach_captions(frames, hits, caption_column="caption", key_fields=["doc_id"])

        assert not caplog.records, "absence was logged as a failure"
        assert "caption" not in hits.column_names

    def test_a_working_scan_still_attaches(self, tmp_path: Path) -> None:
        hits = attach_captions(_frames(tmp_path), _hits(), caption_column="caption", key_fields=["doc_id"])

        assert hits.to_pylist()[0]["caption"] == "a cat"
