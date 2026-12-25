"""A hit says its document, which its own key need not, and its caption, its row's own or its frame's, and carries no
picture; and a read of the frames' that fails is logged and never looks like hits without captions."""

from __future__ import annotations

import logging
from pathlib import Path
from typing import Any

import lance
import pyarrow as pa
import pytest

from search.services.postprocess import attach_captions
from tests.media_catalog import write_table
from tests.media_services import running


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

    @pytest.mark.parametrize(
        ("kind", "key", "hit_by"),
        [
            pytest.param(pa.large_string(), "Ada's", "Ada's", id="large-text"),
            pytest.param(pa.dictionary(pa.int32(), pa.string()), "Ada's", "Ada's", id="a-dictionary"),
            pytest.param(pa.uint32(), 7, 7, id="an-unsigned-number"),
            pytest.param(pa.string(), "7", 7, id="text-where-the-hits-hold-numbers"),
            pytest.param(pa.int64(), 7, "7", id="numbers-where-the-hits-hold-text"),
        ],
    )
    def test_a_frames_caption_is_found_however_its_table_keeps_the_key(self, tmp_path: Path, kind: pa.DataType, key: object, hit_by: object) -> None:
        frames = _frames(tmp_path, {"doc_id": pa.array([key]).cast(kind), "frame_idx": pa.array([0], pa.int64()), "caption": ["a cat"]})
        # The second names no document: text no number is, where the frames hold numbers.
        named = pa.table({"doc_id": [hit_by, 9 if isinstance(hit_by, int) else "none"]})

        hits = attach_captions(frames, named, caption_column="caption", key_fields=["doc_id"])

        assert hits.column("caption").to_pylist() == ["a cat", None]

    @pytest.mark.parametrize(
        ("vectors", "caption"),
        [
            pytest.param({}, "page 1 of 2", id="its row's own"),
            pytest.param(
                {"scene": {"table": "frames", "column": "vec", "dim": 2, "query_encoder": "text", "caption_source": "caption"}}, "a cat", id="its frame's"
            ),
        ],
    )
    def test_a_hit_says_its_document_and_the_caption_its_description_names(
        self, vectors: dict[str, Any], caption: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        _frames(tmp_path, {"page": ["p1"], "frame_idx": pa.array([0]), "caption": ["a cat"], "vec": pa.array([[0.0, 1.0]], pa.list_(pa.float32(), 2))})
        descriptor = {
            "identity": {"key_fields": ["page"], "doc_key": "doc_id"},
            "display": {"caption": "caption", "metadata": [{"field": "scan", "label": "Scan"}, {"field": "pages", "label": "Pages"}]},
            "search": {"row_table": "pages", "fts": {"table": "pages", "column": "text"}, "vectors": vectors},
        }
        pages = pa.table({"doc_id": ["a"], "page": ["p1"], "text": ["a ship sails"], "caption": ["page 1 of 2"], "scan": [b"\x89PNG"], "pages": [2]})
        write_table(tmp_path, ["acme", "corpus", "pages"], pages, descriptor=descriptor).create_scalar_index("text", index_type="INVERTED")
        source = {"kind": "namespace", "name": "src", "impl": "dir", "properties": {"root": str(tmp_path)}}

        with running("search", {"WORKBENCH_SOURCES": [source], "WORKBENCH_DEFAULT_DATASET": "src~acme$corpus"}, monkeypatch) as search:
            answer = search.get("/api/search", params={"q": "ship", "mode": "fts"})

        assert answer.status_code == 200, answer.text
        (hit,) = pa.ipc.open_stream(answer.content).read_all().to_pylist()
        assert (hit.get("doc_id"), hit["page"], hit.get("caption"), hit.get("pages"), "scan" in hit) == ("a", "p1", caption, 2, False)
