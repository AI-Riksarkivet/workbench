"""A canvas name is read the way the catalog holds it: a table is its own input, a dataset names its row table.

Each input names the table by the identity its source gives it too (a lakehouse's ``sjobod.uuid``), which the publish
writes beside it. A name's first segment is its warehouse (`docs/sjobod/COMMIT-EVENTS.md`), so ``acme$media`` is a dataset (a namespace)
and ``acme$media$chunks`` may be a table or a nested namespace. The catalog decides which, never the segment count alone.
Driven on a real lance-namespace ``dir`` catalog with real pylance.
"""

from __future__ import annotations

import json
from pathlib import Path

import lance_namespace
import pyarrow as pa
import pytest

from annotator import corpus
from tests.media_catalog import lakehouse_dir
from workbench.arrow_ipc import encode_arrow_stream
from workbench.governed.deps import ANONYMOUS_CALLER
from workbench.lancekit.descriptor import DESCRIPTOR_METADATA_KEY
from workbench.media.config import MediaSettings
from workbench.media.state import AppState


DESCRIPTOR = {"identity": {"key_fields": ["doc_id"]}, "searches": [{"name": "default", "row_table": "chunks"}]}


@pytest.fixture
def catalog(tmp_path: Path) -> AppState:
    root = str(tmp_path)
    client = lance_namespace.connect("dir", {"root": root})
    for namespace in (["acme"], ["acme", "media"], ["acme", "media", "nested"]):
        client.create_namespace(lance_namespace.CreateNamespaceRequest(id=namespace))
    rows = pa.table(
        {"doc_id": ["d1"], "text": ["hello"]},
        schema=pa.schema([("doc_id", pa.string()), ("text", pa.string())], metadata={DESCRIPTOR_METADATA_KEY: json.dumps(DESCRIPTOR).encode()}),
    )
    # The identity a lakehouse answers on DescribeTable, which the directory catalog keeps as a create property.
    client.create_table(lance_namespace.CreateTableRequest(id=["acme", "media", "chunks"], properties={"sjobod.uuid": "u-chunks"}), encode_arrow_stream(rows))
    return AppState(settings=MediaSettings.model_validate({**lakehouse_dir(root)}))


def test_input_tables_reads_each_name_as_the_catalog_holds_it(catalog: AppState) -> None:
    names = ["lake~acme$media$chunks", "lake~acme$media", "lake~acme$media$nested", "acme"]

    inputs = corpus.input_tables(catalog, names, ANONYMOUS_CALLER)

    assert inputs is not None
    chunks = corpus.InputTable(name="lake~acme$media$chunks", uuid="u-chunks")
    assert inputs.found == {"lake~acme$media$chunks": chunks, "lake~acme$media": chunks}
