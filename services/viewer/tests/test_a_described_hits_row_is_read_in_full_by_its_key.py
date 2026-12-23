"""A described hit names its row by its key, and `GET /api/row` answers that row whole, as a plain table's row door does.

Driven through the real viewer app over HTTP on the demo page corpus (`scripts/seed_demo_corpus.py`'s ``pages``), real
Lance tables whose key is a text and two integers: the row the key names is the very answer the plain door gives for its
row id (every column with its Arrow type, its cells bounded alike, its picture named by its bytes); a key that names no
row but a document names that document's; a key no part of which is the document names its row as well; and a key that
cannot name a row is refused, each for its own reason.
"""

from __future__ import annotations

from collections.abc import Iterator
from pathlib import Path
from typing import Any

import lance_namespace
import lancedb
import pyarrow as pa
import pytest
from fastapi.testclient import TestClient

from scripts.seed_demo_corpus import DOCUMENTS, pages_dataset, seed_dataset
from tests.arrow_answer import decoded, meta, read_table
from tests.media_catalog import lake, lakehouse_dir, write_table
from viewer.core.config import ViewerSettings
from viewer.main import create_viewer_app


DATASET = lake("wh$pages")
DOC = DOCUMENTS[0]["doc_id"]


@pytest.fixture(scope="module")
def client(tmp_path_factory: pytest.TempPathFactory) -> Iterator[TestClient]:
    root = tmp_path_factory.mktemp("catalog")
    properties = {"root": str(root)}
    seed_dataset(lance_namespace.connect("dir", properties), lancedb.connect_namespace("dir", properties), ["wh", "pages"], pages_dataset())
    with TestClient(create_viewer_app(ViewerSettings.model_validate(lakehouse_dir(root)))) as viewer:
        yield viewer


def _row(client: TestClient, key: list[str], **params: Any) -> Any:
    return client.get("/api/row", params={"dataset": DATASET, "key": key, **params})


def test_a_hits_key_answers_what_the_plain_row_door_answers_for_its_row(client: TestClient) -> None:
    hit = _row(client, [DOC, "1", "1"])

    assert hit.status_code == 200, hit.text
    row = read_table(hit)
    page = meta(row, "page")
    assert (page["table"], row.column("text").to_pylist()) == ("chunks", [DOCUMENTS[0]["pages"][1]])
    assert meta(row, "media") == {"image": "image/png"}
    plain = client.get(
        f"/api/datasets/{DATASET}/tables/chunks/rows/{row.column('_rowid')[0].as_py()}",
        params={"version": f"{page['version']}@{page['committed_at']}"},
    )
    assert decoded(hit.content) == decoded(plain.content)


def test_a_key_that_names_no_row_but_a_document_answers_the_documents_row(client: TestClient) -> None:
    row = read_table(_row(client, [DOC, "999", "0"]))

    assert (meta(row, "page")["table"], row.column("title").to_pylist()) == ("documents", [DOCUMENTS[0]["title"]])


def test_a_key_that_names_no_document_names_its_row(tmp_path: Path) -> None:
    letters = pa.table({"volume": ["v1", "v1"], "letter": ["a", "b"], "text": ["Ada sails.", "Ada and Bo."]})
    described = {"identity": {"key_fields": ["letter"], "doc_key": "volume"}, "search": {"row_table": "letters"}}
    write_table(tmp_path, ["wh", "letters", "letters"], letters, descriptor=described)

    with TestClient(create_viewer_app(ViewerSettings.model_validate(lakehouse_dir(tmp_path)))) as client:
        row = client.get("/api/row", params={"dataset": lake("wh$letters"), "key": "b"})

    assert row.status_code == 200, row.text
    assert read_table(row).column("text").to_pylist() == ["Ada and Bo."]


@pytest.mark.parametrize(
    ("key", "params", "status", "why"),
    [
        pytest.param(["ffffffffffffffff", "0", "0"], {}, 404, "holds no row by the key", id="nothing by that key"),
        pytest.param([DOC], {}, 422, "doc_id, speech_id, chunk_id", id="a part missing"),
        pytest.param([DOC, "one", "0"], {}, 422, "speech_id", id="text for an integer"),
        pytest.param([DOC, "0", "0"], {"table": "lines"}, 404, "'lines'", id="a search it does not declare"),
    ],
)
def test_a_key_that_cannot_name_a_row_is_refused_with_why(client: TestClient, key: list[str], params: dict[str, str], status: int, why: str) -> None:
    refused = _row(client, key, **params)

    assert refused.status_code == status, refused.text
    assert why in refused.json()["detail"]
