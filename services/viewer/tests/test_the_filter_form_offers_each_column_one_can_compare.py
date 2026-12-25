"""The Filters form is offered a described table's columns by kind (`GET /api/columns`): each one a filter compares a value
with, and none it cannot read (a vector, a list, bytes)."""

from __future__ import annotations

from decimal import Decimal
from pathlib import Path

import pyarrow as pa
from fastapi.testclient import TestClient

from tests.media_catalog import lake, lakehouse_dir, write_table
from viewer.core.config import ViewerSettings
from viewer.main import create_viewer_app


def test_a_described_tables_columns_are_offered_by_the_kind_a_filter_compares(tmp_path: Path) -> None:
    columns = {
        "id": pa.array(["a"]),
        "place": pa.array(["Visby"]).dictionary_encode(),
        "pages": pa.array([3], pa.int32()),
        "toll": pa.array([Decimal("1.50")], pa.decimal128(10, 2)),
        "debt": pa.array([Decimal("1.50")], pa.decimal256(50, 2)),
        "sealed": pa.array([True]),
        "written": pa.array([0], pa.date32()),
        "read_at": pa.array([0], pa.timestamp("us", "UTC")),
        "tags": pa.array([["harbour"]]),
        "scan": pa.array([b"1"], pa.binary()),
        "embedding": pa.array([[1.0, 2.0]], pa.list_(pa.float32(), 2)),
    }
    described = {"identity": {"key_fields": ["id"], "doc_key": "id"}, "search": {"row_table": "letters"}}
    write_table(tmp_path, ["wh", "letters", "letters"], pa.table(columns), descriptor=described)

    with TestClient(create_viewer_app(ViewerSettings.model_validate(lakehouse_dir(tmp_path)))) as client:
        offered = client.get("/api/columns", params={"dataset": lake("wh$letters")}).json()

    assert {column["name"]: column["type"] for column in offered} == {
        "id": "text",
        "place": "text",
        "pages": "number",
        "toll": "number",
        "debt": "number",
        "sealed": "boolean",
        "written": "date",
        "read_at": "timestamp",
    }
