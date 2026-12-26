"""A dataset's schema: each table's version, rows, fields, key and indexes, and how the tables connect, from metadata alone.

Driven through the real viewer app over HTTP on real pylance (`GET /api/datasets/{id}/schema`): a lakehouse stand-in (a
directory catalog laid out as Sjöbod's) holding a described dataset, its chunks written in three appends with rows deleted
and an index made before the last append, beside a table no role names and one listed with no version to read; an
undescribed dataset of documents and pages; and a bare ``.lance`` table. The schema is read from each table's manifest:
a copy of the catalog with every data, deletion and index file removed answers it the same.
"""

from __future__ import annotations

import shutil
from collections.abc import Iterator
from pathlib import Path
from typing import Any, Final

import lance
import pyarrow as pa
import pytest
from fastapi.testclient import TestClient

from tests.films import write_frames
from tests.media_catalog import LAKE, lakehouse_rest, namespace_client, write_table
from tests.stand_in_lakehouse import stand_in_lakehouse
from viewer.core.config import ViewerSettings
from viewer.main import create_viewer_app
from viewer.services import schema
from workbench.lancekit import registry
from workbench.lancekit.introspect import TableAt


#: What is said of the description of a dataset nothing describes.
UNDESCRIBED: Final = {
    "declared_by": None,
    "set_by": None,
    "set_at": None,
    "overrides": None,
    "stamped": False,
    "unchecked": False,
    "problem": None,
    "left_out": {},
    "faults": {},
    "suggested": True,
}


LETTERS = f"{LAKE}~acme$letters"
FIELD = f"{LAKE}~acme$field"
SCANS = "scans~"
WIDE = f"{LAKE}~acme$wide"
STILLS = f"{LAKE}~acme$stills"

#: The letters' stamp: documents with their media, chunks searchable by their text and their vectors.
STAMP = {
    "identity": {"key_fields": ["doc_id", "chunk_id"], "doc_key": "doc_id"},
    "document": {"table": "documents", "media_blob": "media", "mime": "mime"},
    "display": {"title": ["title"], "body": "text"},
    "search": {
        "row_table": "chunks",
        "fts": {"table": "chunks", "column": "text"},
        "vectors": {"text": {"table": "chunks", "column": "vec", "dim": 4, "query_encoder": "text"}},
    },
}


def _documents() -> pa.Table:
    return pa.table(
        {"doc_id": ["d1", "d2"], "title": ["A letter", "Another"], "mime": ["image/png", "image/png"], "media": lance.blob_array([b"one", b"two"])},
        schema=pa.schema([pa.field("doc_id", pa.utf8(), nullable=False), pa.field("title", pa.utf8()), pa.field("mime", pa.utf8()), lance.blob_field("media")]),
    )


def _chunks(first: int, n: int) -> pa.Table:
    ids = list(range(first, first + n))
    return pa.table(
        {
            "doc_id": [f"d{1 + i % 2}" for i in ids],
            "chunk_id": pa.array(ids, pa.int64()),
            "text": [f"the harbour master counted {i}" for i in ids],
            "vec": pa.FixedSizeListArray.from_arrays(pa.array([float(i % 7) for i in ids for _ in range(4)], pa.float32()), 4),
        }
    )


class Catalog:
    """The catalog's root, and the versions of the letters' chunks before and after their indexes were made."""

    def __init__(self, root: Path) -> None:
        self.root = root
        client = namespace_client(root / "lake")
        write_table(root / "lake", ["acme", "letters", "documents"], _documents())
        chunks = write_table(root / "lake", ["acme", "letters", "chunks"], _chunks(0, 40), descriptor=STAMP)
        chunks = lance.write_dataset(_chunks(40, 40), chunks.uri, mode="append")
        chunks = lance.write_dataset(_chunks(80, 40), chunks.uri, mode="append")
        chunks.delete("chunk_id < 5 OR chunk_id >= 115")
        #: The chunks before any index: three fragments, ten rows deleted.
        self.before_indexes = lance.dataset(chunks.uri)
        chunks.create_scalar_index("text", "INVERTED")
        chunks.create_scalar_index("chunk_id", "BTREE")
        chunks.create_index("vec", "IVF_FLAT", num_partitions=1, metric="cosine")
        # Appended after the indexes: these 30 rows no index covers.
        lance.write_dataset(_chunks(120, 30), chunks.uri, mode="append")
        write_table(root / "lake", ["acme", "letters", "notes"], pa.table({"line": ["kept apart"]}))
        unwritten = write_table(root / "lake", ["acme", "letters", "drafts"], pa.table({"line": ["never read"]}))
        shutil.rmtree(Path(unwritten.uri.removeprefix("file://")) / "_versions")
        write_table(root / "lake", ["acme", "field", "documents"], _documents())
        pages = write_table(
            root / "lake",
            ["acme", "field", "pages"],
            pa.table({"doc_id": ["d1", "d2"], "page": [1, 1], "text": ["salt", "grain"], "x": [0.5, 1.5], "y": [2.5, 3.5]}),
        )
        pages.create_scalar_index("text", "INVERTED")
        write_frames(root / "lake", ["acme", "stills"])
        lance.write_dataset(pa.table({"n": [1, 2, 3]}), str(root / "loose" / "scans.lance"))
        # A wide table: a struct whose type is longer than a card shows, plain columns, and its indexed key last.
        nested = pa.array([{f"f{i:02}": i for i in range(40)}])
        wide = write_table(root / "lake", ["acme", "wide", "wide"], pa.table({"nested": nested, "a": [1], "b": [2], "c": [3], "d": [4], "key": [5]}))
        wide.create_scalar_index("key", "BTREE")
        del client


def _settings(root: Path) -> ViewerSettings:
    return ViewerSettings.model_validate(
        {
            "WORKBENCH_SOURCES": [
                {"kind": "sjobod", "name": LAKE, "dir": str(root / "lake"), "identity": "none"},
                {"kind": "tables", "name": "scans", "uri": str(root / "loose" / "scans.lance")},
            ]
        }
    )


@pytest.fixture(scope="module")
def catalog(tmp_path_factory: pytest.TempPathFactory) -> Catalog:
    return Catalog(tmp_path_factory.mktemp("catalog"))


@pytest.fixture(scope="module")
def viewer(catalog: Catalog) -> Iterator[TestClient]:
    with TestClient(create_viewer_app(_settings(catalog.root))) as client:
        yield client


def _schema(client: TestClient, dataset: str, **params: Any) -> dict[str, Any]:
    answer = client.get(f"/api/datasets/{dataset}/schema", params=params)
    assert answer.status_code == 200, answer.text
    return answer.json()


def _table(schema: dict[str, Any], name: str) -> dict[str, Any]:
    return next(table for table in schema["tables"] if table["name"] == name)


def test_each_table_answers_its_version_rows_fields_key_and_indexes(viewer: TestClient, catalog: Catalog) -> None:
    facts = viewer.get(f"/api/datasets/{LETTERS}").json()["tables"]

    schema = _schema(viewer, LETTERS)

    documents = _table(schema, "documents")
    assert {k: documents[k] for k in ("version", "committed_at", "row_count", "primary_key", "indexes")} == {
        "version": facts["documents"]["version"],
        "committed_at": facts["documents"]["committed_at"],
        "row_count": 2,
        "primary_key": [],
        "indexes": [],
    }
    assert documents["fields"] == [
        {"name": "doc_id", "arrow_type": "string", "nullable": False, "vector_dim": None, "is_blob": False, "text": True},
        {"name": "title", "arrow_type": "string", "nullable": True, "vector_dim": None, "is_blob": False, "text": True},
        {"name": "mime", "arrow_type": "string", "nullable": True, "vector_dim": None, "is_blob": False, "text": True},
        {"name": "media", "arrow_type": "extension<lance.blob.v2<BlobType>>", "nullable": True, "vector_dim": None, "is_blob": True, "text": False},
    ]
    chunks = _table(schema, "chunks")
    assert (chunks["row_count"], [f["name"] for f in chunks["fields"]], _table(schema, "chunks")["fields"][3]["vector_dim"]) == (
        140,
        ["doc_id", "chunk_id", "text", "vec"],
        4,
    )
    assert sorted((ix["name"], ix["index_type"], ix["columns"], ix["positions"]) for ix in chunks["indexes"]) == [
        ("chunk_id_idx", "BTree", ["chunk_id"], None),
        ("text_idx", "Inverted", ["text"], False),
        ("vec_idx", "Vector", ["vec"], None),
    ]
    assert {ix["name"]: ix["method"] for ix in chunks["indexes"]} == {"chunk_id_idx": None, "text_idx": None, "vec_idx": "IVF_FLAT"}


def test_an_index_behind_its_table_counts_the_rows_appended_since_as_uncovered(viewer: TestClient) -> None:
    chunks = _table(_schema(viewer, LETTERS), "chunks")

    assert sorted((ix["name"], ix["indexed_rows"], ix["unindexed_rows"]) for ix in chunks["indexes"]) == [
        ("chunk_id_idx", 110, 30),
        ("text_idx", 110, 30),
        ("vec_idx", 110, 30),
    ]


def test_a_table_written_in_appends_with_rows_deleted_answers_its_fragments_and_deleted_rows(viewer: TestClient) -> None:
    chunks = _table(_schema(viewer, LETTERS), "chunks")

    assert (chunks["fragments"], chunks["deleted_rows"], chunks["row_count"]) == (4, 10, 140)


def test_a_table_answers_its_own_rules_of_compaction_and_no_index_lance_keeps_for_itself(tmp_path: Path) -> None:
    left = write_table(tmp_path / "lake", ["acme", "tended", "left"], pa.table({"n": [0]}))
    left.update_config({"lance.compaction.materialize_deletions": "false", "lance.compaction.target_rows_per_fragment": "many"})
    # A bare table, written as Lance writes one unasked: with no stable row ids, which alone leaves a reuse index.
    (tmp_path / "loose").mkdir()
    uri = str(tmp_path / "loose" / "scans.lance")
    for n in range(6):
        table = lance.write_dataset(pa.table({"n": [n]}), uri, mode="append" if n else "create")
    table.create_scalar_index("n", "BTREE")
    table.optimize.compact_files(defer_index_remap=True)
    table.update_config({"lance.compaction.target_rows_per_fragment": "4", "lance.compaction.materialize_deletions_threshold": "0.5"})
    assert "__lance_frag_reuse" in {ix.name for ix in lance.dataset(uri).describe_indices()}

    with TestClient(create_viewer_app(_settings(tmp_path))) as viewer:
        scans = _table(_schema(viewer, SCANS), "scans")
        kept = _table(_schema(viewer, f"{LAKE}~acme$tended"), "left")
        ids = [
            viewer.get(f"/api/datasets/{dataset}").json()["tables"][name]["stable_row_ids"]
            for dataset, name in ((SCANS, "scans"), (f"{LAKE}~acme$tended", "left"))
        ]

    assert [ix["name"] for ix in scans["indexes"]] == ["n_idx"]
    assert scans["compaction"] == {"target_rows": 4, "deleted_share": 0.5}
    # A value that is no number is unsaid: Lance's own default stands.
    assert kept["compaction"] == {"target_rows": 1_048_576, "deleted_share": None}
    assert ids == [False, True]


def test_a_plain_table_answers_as_one_table_its_rows_suggested_as_the_items(viewer: TestClient) -> None:
    """The one table is the one candidate for the items (`suggestion.Reason.EVERY_TABLE`), filled in as the description
    form fills it in, marked suggested; nothing names its key, so no column is."""
    schema = _schema(viewer, SCANS)

    assert [(t["name"], t["row_count"], t["roles"], [f["name"] for f in t["fields"]]) for t in schema["tables"]] == [
        ("scans", 3, [{"role": "items", "name": None, "columns": {}, "suggested": True}], ["n"])
    ]
    assert (schema["connections"], schema["unrelated"], schema["description"]) == (
        [],
        [],
        UNDESCRIBED,
    )


def test_a_table_no_role_names_and_nothing_connects_is_listed_as_unrelated(viewer: TestClient) -> None:
    schema = _schema(viewer, LETTERS)

    assert (schema["unrelated"], _table(schema, "notes")["roles"]) == (["notes"], [])


def test_a_table_that_cannot_be_read_is_named_with_why_and_fails_no_other_tables_answer(viewer: TestClient) -> None:
    schema = _schema(viewer, LETTERS)

    assert schema["unreadable"] == {"drafts": registry.LISTED_NOT_WRITTEN}
    assert [t["name"] for t in schema["tables"]] == ["chunks", "documents", "notes"]


def test_a_described_dataset_answers_the_roles_and_connections_its_stamp_gives(viewer: TestClient) -> None:
    schema = _schema(viewer, LETTERS)

    assert schema["description"] == {**UNDESCRIBED, "declared_by": "stamp", "stamped": True, "suggested": False}
    assert {t["name"]: t["roles"] for t in schema["tables"]} == {
        "documents": [
            {"role": "documents", "name": None, "columns": {"key": ["doc_id"], "media": ["media"], "mime": ["mime"], "title": ["title"]}, "suggested": False}
        ],
        "chunks": [
            {
                "role": "items",
                "name": "default",
                "columns": {"key": ["doc_id", "chunk_id"], "document_key": ["doc_id"], "full_text": ["text"], "vector": ["vec"], "body": ["text"]},
                "suggested": False,
            }
        ],
        "notes": [],
    }
    assert schema["connections"] == [
        {"table": "chunks", "columns": ["doc_id"], "references": "documents", "referenced_columns": ["doc_id"], "link": "document", "suggested": False}
    ]


def test_an_undescribed_dataset_answers_the_roles_and_connections_its_suggestion_fills_in_marked_suggested(viewer: TestClient) -> None:
    """Only what exactly one candidate fits, or Lance states: no table states the pages' key, which a person is asked for,
    so no column is named as it."""
    schema = _schema(viewer, FIELD)

    assert schema["description"] == UNDESCRIBED
    assert {t["name"]: t["roles"] for t in schema["tables"]} == {
        "documents": [{"role": "documents", "name": None, "columns": {"key": ["doc_id"], "media": ["media"]}, "suggested": True}],
        "pages": [
            {"role": "items", "name": None, "columns": {"document_key": ["doc_id"], "full_text": ["text"]}, "suggested": True},
            {"role": "atlas", "name": None, "columns": {"x": ["x"], "y": ["y"]}, "suggested": True},
        ],
    }
    assert schema["connections"] == [
        {"table": "pages", "columns": ["doc_id"], "references": "documents", "referenced_columns": ["doc_id"], "link": "document", "suggested": True}
    ]


def test_a_frames_table_answers_which_column_is_the_picture_and_which_its_thumbnail(viewer: TestClient) -> None:
    roles = _table(_schema(viewer, STILLS), "chunk_frames")["roles"]

    assert [role["columns"] for role in roles if role["role"] == "frames"] == [
        {"frame": ["frame_blob"], "frame_index": ["frame_idx"], "thumbnail": ["frame_thumb"], "thumbnail_mime": ["frame_thumb_mime"]}
    ]


def test_the_schema_reads_no_row_its_answer_the_same_with_every_data_deletion_and_index_file_gone(viewer: TestClient, catalog: Catalog, tmp_path: Path) -> None:
    """Each table's manifest alone answers it: a copy of the catalog keeping only each table's manifests (``_versions``)
    and the directory catalog's own table of its tables (``__manifest``) is read the same, by a viewer that never opened
    the originals."""
    shutil.copytree(catalog.root, tmp_path / "copy")
    found = [found for name in ("data", "_deletions", "_indices") for found in (tmp_path / "copy").rglob(name) if found.is_dir()]
    removed = [path for path in found if "__manifest" not in path.parts]
    for found in removed:
        shutil.rmtree(found)

    with TestClient(create_viewer_app(_settings(tmp_path / "copy"))) as stripped:
        answered = [_schema(stripped, dataset) for dataset in (LETTERS, FIELD, SCANS)]

    assert sorted({found.name for found in removed}) == ["_deletions", "_indices", "data"]
    assert answered == [_schema(viewer, dataset) for dataset in (LETTERS, FIELD, SCANS)]


def test_a_read_at_an_older_version_answers_that_version_without_the_indexes_made_since(viewer: TestClient, catalog: Catalog) -> None:
    before = TableAt.of(catalog.before_indexes)

    chunks = _table(_schema(viewer, LETTERS, at=[f"chunks@{before.written}"]), "chunks")

    assert (chunks["version"], chunks["indexes"], chunks["fragments"], chunks["deleted_rows"], chunks["row_count"]) == (before.version, [], 3, 10, 110)


def test_a_dataset_past_the_tables_answered_in_full_names_the_rest_those_with_a_role_or_a_connection_first(
    viewer: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(schema, "TABLES", 2)

    answered = _schema(viewer, LETTERS)

    assert ([t["name"] for t in answered["tables"]], answered["tables_cut"]) == (["chunks", "documents"], ["notes"])


def test_a_table_past_the_fields_answered_keeps_its_key_role_and_indexed_columns_and_cuts_a_type_too_long_to_read(
    viewer: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(schema, "FIELDS", 3)

    wide = _table(_schema(viewer, WIDE), "wide")

    assert ([f["name"] for f in wide["fields"]], wide["fields_cut"]) == (["nested", "a", "key"], 3)
    nested = wide["fields"][0]["arrow_type"]
    assert (len(nested), nested[:22], nested[-1]) == (schema.TYPE_CHARS, "struct<f00: int64, f01", "…")


def test_on_a_lakehouse_the_schema_asks_the_catalog_nothing_past_the_datasets_open(tmp_path: Path) -> None:
    """Read after the page's facts, at the versions they name or at those the caller's open holds, the schema makes no
    catalog call: every fact it answers was read when the dataset opened. Every call is held to the doors
    `docs/sjobod/used-doors.json` declares (the stand-in's ledger)."""
    Catalog(tmp_path)
    with (
        stand_in_lakehouse(tmp_path / "lake") as lakehouse,
        TestClient(create_viewer_app(ViewerSettings.model_validate(lakehouse_rest(lakehouse.url)))) as client,
    ):
        facts = client.get(f"/api/datasets/{LETTERS}").json()
        at = [f"{name}@{info['version']}@{info['committed_at']}" for name, info in facts["tables"].items()]
        opened = len(lakehouse.bearers)

        held, pinned = _schema(client, LETTERS), _schema(client, LETTERS, at=at)

        assert len(lakehouse.bearers) - opened == 0
    assert held == pinned
    assert [t["name"] for t in held["tables"]] == ["chunks", "documents", "notes"]
