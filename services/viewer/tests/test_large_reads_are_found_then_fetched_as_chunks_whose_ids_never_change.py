"""Large reads are found, then fetched, as chunks whose ids never change (`docs/design/data-path.md` §8).

The atlas's points (`GET /api/atlas/points`, then `/points/{chunk}`) and a recording's rows (`GET /api/doc-chunks/{doc}`,
then `/doc-chunks/{doc}/{chunk}`) are a manifest, one Arrow row per chunk, and the chunks it lists, each a run of one Lance
fragment's rows read as one column group. Driven over HTTP against real pylance tables:

- a small table is one chunk, and the chunks hold exactly the table's rows;
- an append adds chunks and changes no id the table already held; a delete on a fragment gives that fragment's chunks
  new ids, even one whose range it left as it was, and a swap of two columns' names gives every chunk reading them new
  ids; a fetch of an id the table no longer holds is a 404;
- the manifest is revalidated by its tag, and a chunk is sent for the browser to keep;
- a chunk id grants nothing: a caller the catalog refuses is refused whatever id it names. Driven against a REST catalog
  on a real socket that answers per bearer (``tests.vending_catalog``).
"""

from __future__ import annotations

from pathlib import Path
from typing import TYPE_CHECKING, cast

import lance
import pyarrow as pa
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from tests.arrow_answer import chunk_rows, meta, read_by_chunks, read_table
from tests.media_catalog import lakehouse_dir, lakehouse_rest, write_table
from tests.vending_catalog import VendingCatalog
from viewer.api import security
from viewer.core.config import ViewerSettings
from viewer.main import create_viewer_app
from viewer.services import find_fetch
from workbench.governed.token_exchange import LakehouseCaller


if TYPE_CHECKING:
    from collections.abc import Iterable

    from lance.dataset import AlterColumn


_DATASET = {"dataset": "lake~wh$corpus"}
_DESCRIPTOR = {
    "identity": {"key_fields": ["doc_id", "chunk_id"]},
    "search": {"row_table": "chunks"},
    "time": {"start": "start", "end": "end"},
    "display": {"body": "text"},
    "atlas": [{"name": "text", "x": "x", "y": "y", "cluster": "cluster", "table": "chunks", "channels": [{"name": "lang", "column": "lang"}]}],
}


def _rename(ds: lance.LanceDataset, path: str, name: str) -> None:
    """Rename one column. ``alter_columns`` takes each alteration as its own argument (it runs ``list(alterations)``,
    pylance 15.0.0), while its annotation reads each one as an iterable of them: the cast states what is passed."""
    ds.alter_columns(cast("Iterable[AlterColumn]", {"path": path, "name": name}))


def _rows(docs: list[str], first: int = 0) -> pa.Table:
    at = range(first, first + len(docs))
    return pa.table(
        {
            "doc_id": docs,
            "chunk_id": pa.array(at, pa.int32()),
            "start": pa.array([float(i) for i in at], pa.float64()),
            "end": pa.array([i + 0.5 for i in at], pa.float64()),
            "text": [f"part {i}" for i in at],
            "lang": ["sv" if i % 2 else "en" for i in at],
            "x": pa.array([0.5 * i for i in at], pa.float32()),
            "y": pa.array([-0.25 * i for i in at], pa.float32()),
            "cluster": pa.array([i % 3 for i in at], pa.int32()),
        }
    )


def _app(root: Path) -> FastAPI:
    return create_viewer_app(ViewerSettings.model_validate({**lakehouse_dir(str(root))}))


def test_the_atlas_and_a_recording_are_read_by_manifest_then_chunks_and_a_small_one_is_one_chunk(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    write_table(tmp_path, ["wh", "corpus", "chunks"], _rows(["a", "a", "a", "b", "b"]), descriptor=_DESCRIPTOR)

    with TestClient(_app(tmp_path)) as client:
        small, small_chunks = read_by_chunks(client, "/api/atlas/points", _DATASET)
        recording, recording_chunks = read_by_chunks(client, "/api/doc-chunks/a", _DATASET)
        monkeypatch.setattr(find_fetch, "CHUNK_ROWS", 2)
        split, split_chunks = read_by_chunks(client, "/api/atlas/points", _DATASET)
        parts, parts_chunks = read_by_chunks(client, "/api/doc-chunks/a", _DATASET)

    assert (small.num_rows, meta(small, "count"), meta(small, "labels")) == (1, 5, {"lang": ["en", "sv"]})
    assert [(r["chunk_id"], r["doc"], r["lang"]) for r in chunk_rows(small_chunks)] == [
        (0, "a", "en"),
        (1, "a", "sv"),
        (2, "a", "en"),
        (3, "b", "sv"),
        (4, "b", "en"),
    ]
    assert small.to_pylist()[0] | {"id": None} == {
        "id": None,
        "fragment": 0,
        "start": 0,
        "end": 5,
        "points": 5,
        "group": "atlas:text",
        "bytes": len(small_chunks[0].content),
        "min_x": 0.0,
        "min_y": -1.0,
        "max_x": 2.0,
        "max_y": 0.0,
    }
    assert [(r["rows"], r["t_start"], r["t_end"]) for r in recording.to_pylist()] == [(3, 0.0, 2.5)]
    assert [r["text"] for r in chunk_rows(recording_chunks)] == ["part 0", "part 1", "part 2"]
    assert [(r["start"], r["end"], r["points"]) for r in split.to_pylist()] == [(0, 2, 2), (2, 4, 2), (4, 5, 1)]
    assert [r["chunk_id"] for r in chunk_rows(split_chunks)] == [0, 1, 2, 3, 4]
    assert [(r["start"], r["end"], r["t_start"], r["t_end"]) for r in parts.to_pylist()] == [(0, 2, 0.0, 1.5), (2, 3, 2.0, 2.5)]
    assert [r["text"] for r in chunk_rows(parts_chunks)] == ["part 0", "part 1", "part 2"]


def test_an_append_changes_no_chunk_id_and_a_delete_or_a_swap_renews_the_chunks_it_touched(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(find_fetch, "CHUNK_ROWS", 2)
    ds = write_table(tmp_path, ["wh", "corpus", "chunks"], _rows(["a", "a", "b"]), descriptor=_DESCRIPTOR)

    def ids(client: TestClient) -> list[tuple[int, int, int, str]]:
        manifest = read_table(client.get("/api/atlas/points", params=_DATASET))
        return [(r["fragment"], r["start"], r["end"], r["id"]) for r in manifest.to_pylist()]

    def fetch(client: TestClient, chunk: tuple[int, int, int, str]) -> int:
        fragment, start, end, cid = chunk
        return client.get(f"/api/atlas/points/{cid}", params={**_DATASET, "fragment": fragment, "start": start, "end": end}).status_code

    with TestClient(_app(tmp_path)) as client:
        planned = ids(client)
        lance.write_dataset(_rows(["c", "c"], first=3), ds.uri, mode="append")
        appended = ids(client)
        lance.write_dataset(_rows(["d"], first=5), ds.uri, mode="append")
        lance.dataset(ds.uri).delete("chunk_id = 5")
        elsewhere = ids(client)
        kept = fetch(client, planned[0])
        # A delete inside the fragment's second chunk leaves its first chunk's range as it was.
        lance.dataset(ds.uri).delete("chunk_id = 2")
        deleted = ids(client)
        stale = fetch(client, planned[0])
        # A swap of two columns by name is a schema change only: the same files, other values under each name.
        swapping = lance.dataset(ds.uri)
        for path, name in (("x", "x_was"), ("y", "x"), ("x_was", "y")):
            _rename(swapping, path, name)
        swapped = ids(client)
        unswapped = fetch(client, deleted[0])

    assert [c[:3] for c in planned] == [(0, 0, 2), (0, 2, 3)]
    assert appended[:2] == planned
    assert [c[:3] for c in appended[2:]] == [(1, 0, 2)]
    assert elsewhere == appended
    assert kept == 200
    assert [c[:3] for c in deleted] == [(0, 0, 2), (1, 0, 2)]
    assert deleted[0][3] != planned[0][3]
    assert deleted[1] == appended[2]
    assert stale == 404
    assert [c[:3] for c in swapped] == [c[:3] for c in deleted]
    assert {c[3] for c in swapped}.isdisjoint(c[3] for c in deleted)
    assert unswapped == 404


def test_the_manifest_is_revalidated_and_a_chunk_is_sent_to_be_kept(tmp_path: Path) -> None:
    write_table(tmp_path, ["wh", "corpus", "chunks"], _rows(["a", "b"]), descriptor=_DESCRIPTOR)

    with TestClient(_app(tmp_path)) as client:
        _, [chunk] = read_by_chunks(client, "/api/atlas/points", _DATASET)
        found = client.get("/api/atlas/points", params=_DATASET)
        again = client.get("/api/atlas/points", params=_DATASET, headers={"If-None-Match": found.headers["etag"]})

    assert found.headers["cache-control"] == "private, no-cache"
    assert (again.status_code, again.content, again.headers["etag"]) == (304, b"", found.headers["etag"])
    assert chunk.status_code == 200, chunk.text
    assert chunk.headers["cache-control"] == "private, max-age=31536000, immutable"


def test_a_chunk_id_grants_nothing_to_a_caller_the_catalog_refuses(tmp_path: Path) -> None:
    location = write_table(tmp_path, ["wh", "corpus", "chunks"], _rows(["a", "b"]), descriptor=_DESCRIPTOR).uri
    catalog = VendingCatalog(location, {"caller-a": {}, "caller-b": "refuse"})
    app = create_viewer_app(ViewerSettings.model_validate({**lakehouse_rest(catalog.url)}))
    as_whom = {"token": "caller-a"}
    app.dependency_overrides[security._deps.lakehouse_caller] = lambda: LakehouseCaller(subject=f"keycloak~{as_whom['token']}", token=lambda: as_whom["token"])
    try:
        with TestClient(app) as client:
            manifest, [warmed] = read_by_chunks(client, "/api/atlas/points", _DATASET)
            [row] = manifest.to_pylist()
            as_whom["token"] = "caller-b"
            refused = client.get(f"/api/atlas/points/{row['id']}", params={**_DATASET, "fragment": row["fragment"], "start": row["start"], "end": row["end"]})
    finally:
        catalog.close()

    assert warmed.status_code == 200, warmed.text
    assert refused.status_code == 403, refused.text
    assert refused.headers["content-type"] == "application/problem+json"
