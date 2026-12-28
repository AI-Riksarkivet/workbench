"""A canvas name is read the way the catalog holds it: a dataset's items are of one of its searches' tables, and a table's
own name, which no door opens an item by, is refused naming the dataset that holds it.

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


DESCRIPTOR = {
    "identity": {"key_fields": ["doc_id"]},
    "searches": [{"name": "default", "row_table": "chunks"}, {"name": "pages", "row_table": "pages"}],
    "display": {"body": "text"},
}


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
    pages = pa.table({"doc_id": ["d1"], "text": ["a page"]})
    client.create_table(lance_namespace.CreateTableRequest(id=["acme", "media", "pages"], properties={"sjobod.uuid": "u-pages"}), encode_arrow_stream(pages))
    return AppState(settings=MediaSettings.model_validate({**lakehouse_dir(root)}))


def test_input_tables_reads_each_name_as_the_catalog_holds_it(catalog: AppState) -> None:
    media, nested, unknown = "lake~acme$media", "lake~acme$media$nested", "acme"
    places = [corpus.ItemsOf(media), corpus.ItemsOf(media, "pages"), corpus.ItemsOf(nested), corpus.ItemsOf(unknown), corpus.ItemsOf(f"{media}$chunks")]

    inputs = corpus.input_tables(catalog, places, ANONYMOUS_CALLER)

    assert inputs is not None
    assert inputs.found == {
        corpus.ItemsOf(media): corpus.InputTable(name=f"{media}$chunks", uuid="u-chunks", default=True),
        corpus.ItemsOf(media, "pages"): corpus.InputTable(name=f"{media}$pages", uuid="u-pages"),
    }
    assert inputs.refused == {f"{media}$chunks": f"{media}$chunks is a table, and items are sent by the dataset that holds it, {media}"}


def test_an_item_of_a_table_the_dataset_lists_no_items_by_is_refused(catalog: AppState) -> None:
    inputs = corpus.input_tables(catalog, [corpus.ItemsOf("lake~acme$media", "nested")], ANONYMOUS_CALLER)

    assert inputs is not None
    assert inputs.refused == {"lake~acme$media": "nested is not a table lake~acme$media lists its items by"}
