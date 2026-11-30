"""A dataset's suggested descriptor: each role stated where Lance states it, filled in where exactly one candidate fits,
and asked, with its candidates, where two fit or only a person knows.

Driven through the real viewer app over HTTP on real pylance tables in a lance-namespace directory catalog declared as
the lakehouse (`workbench.lancekit.suggestion`, ``GET /api/datasets/{id}/descriptor/suggestion``). The dataset is the
owner's video corpus in miniature: documents with a video blob, its media type column and a thumbnail; chunks with a
full-text index in Swedish, filter indices, a time span, two atlases, two vectors and a score; per-chunk frames with a
second full-text index; and no primary key anywhere.
"""

from __future__ import annotations

from collections.abc import Iterator
from pathlib import Path
from typing import Any

import lance
import pyarrow as pa
import pytest
from fastapi.testclient import TestClient

from tests.films import write_films
from tests.media_catalog import LAKE, RefusingCatalog, lake, lakehouse_dir, write_table
from viewer.core.config import ViewerSettings, get_viewer_settings
from viewer.main import create_viewer_app
from workbench.lancekit import registry


@pytest.fixture
def lakehouse(tmp_path: Path) -> Path:
    root = tmp_path / "lake"
    write_films(root, ["acme", "films"])
    keyed = pa.schema([pa.field("id", pa.int64(), nullable=False, metadata={"lance-schema:unenforced-primary-key": "true"}), pa.field("note", pa.utf8())])
    write_table(root, ["acme", "keyed", "items"], pa.table({"id": [1, 2], "note": ["a", "b"]}, schema=keyed))
    # Each table's own key is `id`, and a chunk names its video by `video_id`: no relation a name proves.
    clip = pa.schema([pa.field("id", pa.utf8()), pa.field("media_mime", pa.utf8()), lance.blob_field("media_blob")])
    write_table(
        root, ["acme", "clips", "videos"], pa.table({"id": ["v1"], "media_mime": ["video/webm"], "media_blob": lance.blob_array([b"webm"])}, schema=clip)
    )
    write_table(root, ["acme", "clips", "chunks"], pa.table({"id": ["c1"], "video_id": ["v1"], "text": ["hej"]})).create_scalar_index("text", "INVERTED")
    stamp = {"identity": {"key_fields": ["doc_id"]}, "search": {"row_table": "chunks"}, "display": {"body": "text"}}
    write_table(root, ["acme", "stamped", "chunks"], pa.table({"doc_id": ["d1"], "text": ["god dag"]}), descriptor=stamp)
    return root


@pytest.fixture
def client(lakehouse: Path) -> Iterator[TestClient]:
    settings = ViewerSettings.model_validate(lakehouse_dir(lakehouse))
    app = create_viewer_app(settings)
    app.dependency_overrides[get_viewer_settings] = lambda: settings
    with TestClient(app) as test_client:
        yield test_client


def _suggestion(client: TestClient, dataset: str) -> Any:
    response = client.get(f"/api/datasets/{lake(dataset)}/descriptor/suggestion")
    assert response.status_code == 200, response.text
    return response.json()


def stated(value: object, reason: str, by: str = "lance") -> dict[str, object]:
    return {"state": "stated", "value": value, "candidates": [], "stated_by": by, "reason": reason}


def suggested(value: object, reason: str) -> dict[str, object]:
    return {"state": "suggested", "value": value, "candidates": [], "stated_by": None, "reason": reason}


def asked(reason: str, *candidates: object) -> dict[str, object]:
    return {"state": "asked", "value": None, "candidates": list(candidates), "stated_by": None, "reason": reason}


ABSENT = {"state": "absent", "value": None, "candidates": [], "stated_by": None, "reason": None}


def _chunks_search() -> dict[str, object]:
    return {
        "row_table": "chunks",
        "fts": stated({"table": "chunks", "column": "text"}, "full-text-index"),
        "filterable": stated(["doc_id", "doc_topic"], "filter-index"),
        "key_fields": asked("id-column-name", "doc_id", "chunk_id"),
        "doc_key": suggested("doc_id", "shared-id-column"),
        "time": suggested({"start": "start", "end": "end"}, "start-end-names"),
        "body": suggested("text", "full-text-column"),
        "title": asked("text-columns", "namn", "doc_topic"),
        "metadata": asked("text-columns", "namn", "doc_topic"),
    }


def test_a_dataset_with_no_descriptor_is_suggested_one_stated_filled_in_or_asked_role_by_role(client: TestClient) -> None:
    suggestion = _suggestion(client, "acme$films")

    model = asked("only-a-person-knows")
    assert suggestion == {
        "dataset": lake("acme$films"),
        "declared_by": None,
        "document": suggested(
            {
                "table": "documents",
                "media_blob": "media_blob",
                "mime": suggested("media_mime", "mime-column-name"),
                "kind": suggested("video", "mime-sample"),
                "thumbnail": suggested("thumbnail", "thumbnail-name"),
                "thumbnail_mime": suggested("thumbnail_mime", "mime-column-name"),
            },
            "blob-column",
        ),
        # Two tables a full-text index makes searchable: which one's rows are the items is the person's.
        "search": asked(
            "full-text-tables",
            {
                "row_table": "chunk_frames",
                "fts": stated({"table": "chunk_frames", "column": "caption"}, "full-text-index"),
                "filterable": ABSENT,
                "key_fields": asked("id-column-name", "doc_id", "chunk_id"),
                "doc_key": suggested("doc_id", "shared-id-column"),
                "time": ABSENT,
                "body": suggested("caption", "full-text-column"),
                "title": asked("text-columns"),
                "metadata": asked("text-columns"),
            },
            _chunks_search(),
        ),
        "atlas": [
            {"name": "atlas", "table": "chunks", "x": "atlas_x", "y": "atlas_y", "cluster": "atlas_cluster"},
            {"name": "atlas_cap", "table": "chunks", "x": "atlas_cap_x", "y": "atlas_cap_y", "cluster": "atlas_cap_cluster"},
        ],
        "frames": suggested("chunk_frames.frame_blob", "frame-index-column"),
        "vectors": [
            {
                "table": "chunks",
                "column": "text_embedding",
                "dim": 2,
                "metric": "cosine",
                "source": suggested("text", "embedding-functions-hint"),
                "model": model,
            },
            {"table": "chunks", "column": "caption_embedding", "dim": 2, "metric": None, "source": ABSENT, "model": model},
        ],
        "embeddings": asked("vector-columns", "chunks.text_embedding", "chunks.caption_embedding"),
        # A float named as a score may be a feature: whether it is a model's confidence is the person's to say.
        "scores": asked("score-column-name", {"table": "chunks", "column": "score", "model": model}),
        "answers": None,
    }


def test_a_bare_id_each_table_holds_is_never_the_relation_and_an_unproven_one_is_asked(client: TestClient) -> None:
    assert _suggestion(client, "acme$clips")["search"]["value"]["doc_key"] == asked("id-column-name", "video_id")


def test_a_table_created_with_a_primary_key_has_its_key_stated(client: TestClient) -> None:
    assert _suggestion(client, "acme$keyed")["search"]["value"]["key_fields"] == stated(["id"], "primary-key")


def test_a_table_the_reader_is_refused_contributes_nothing_and_is_not_named(client: TestClient, lakehouse: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    catalog = RefusingCatalog(lakehouse)
    catalog.refused = {"chunk_frames"}
    real_connect = registry.connect_as
    monkeypatch.setattr(registry, "connect_as", lambda source, caller: catalog if source.name == LAKE else real_connect(source, caller))

    response = client.get(f"/api/datasets/{lake('acme$films')}/descriptor/suggestion")

    assert (response.json()["search"], response.json()["frames"], "chunk_frames" in response.text) == (
        suggested(_chunks_search(), "full-text-tables"),
        ABSENT,
        False,
    )


def test_a_dataset_that_carries_a_descriptor_is_answered_from_it_every_role_stated_by_it(client: TestClient) -> None:
    suggestion = _suggestion(client, "acme$stamped")

    assert (suggestion["declared_by"], suggestion["search"]["value"]) == (
        "stamp",
        {
            "row_table": "chunks",
            "fts": ABSENT,
            "filterable": ABSENT,
            "key_fields": stated(["doc_id"], "descriptor", by="descriptor"),
            "doc_key": stated("doc_id", "descriptor", by="descriptor"),
            "time": ABSENT,
            "body": stated("text", "descriptor", by="descriptor"),
            "title": ABSENT,
            "metadata": ABSENT,
        },
    )
