"""A read of the hits' captions that fails is logged, and never looks like hits without captions."""

from __future__ import annotations

import logging
from pathlib import Path
from typing import Any

import lance
import pyarrow as pa
import pytest

from search.services.postprocess import attach_captions
from tests.media_catalog import write_table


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
