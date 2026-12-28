"""Large reads are found, then fetched, as chunks whose ids never change (`docs/design/data-path.md` §8).

The atlas's points (`GET /api/atlas/points`, then `/points/{chunk}`) and a recording's rows (`GET /api/doc-chunks`,
then `/doc-chunks/{chunk}`) are a manifest, one Arrow row per chunk, and the chunks it lists, each a run of one Lance
fragment's rows read as one column group. Driven over HTTP against real pylance tables:

- a small table is one chunk, and the chunks hold exactly the table's rows; each chunk carries the box its points lie
  in; a space's sample is its rows at evenly spaced live positions, each naming its fragment and offset, read at the
  version its manifest names whatever was committed between;
- an append adds chunks and changes no id the table already held; a delete on a fragment gives that fragment's chunks
  new ids, even one whose range it left as it was, and a swap of two columns' names gives every chunk reading them new
  ids; a fetch of an id the table no longer holds is a 404;
- the manifest is planned from the table's own fragment metadata, so after a server start a table with no zone map has
  its manifest read, and revalidated by its tag, with its data files gone; where x and y keep zone maps, a chunk's box is
  theirs over the physical rows it was read from (a deleted row's included), and a fragment appended after them has
  none; a chunk is sent for the browser to keep;
- the ids change with what the code puts in a chunk, since a browser keeps one for a year;
- a map's chunk and its sample cross the network compressed for a client that takes gzip, and as they are for one that
  does not, the same rows either way, the sample still revalidated by its tag;
- a chunk id grants nothing: a caller the catalog refuses is refused whatever id it names. Driven against a REST catalog
  on a real socket that answers per bearer (``tests.vending_catalog``).
"""

from __future__ import annotations

import hashlib
import json
import uuid
from pathlib import Path
from typing import TYPE_CHECKING, cast
from urllib.parse import urlparse

import lance
import numpy as np
import pyarrow as pa
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from lance.indices import IndexConfig

import lance_atlas.chunks
from tests.arrow_answer import chunk_rows, meta, read_by_chunks, read_table
from tests.media_catalog import lakehouse_dir, lakehouse_rest, write_table
from tests.vending_catalog import VendingCatalog
from viewer.api import security
from viewer.api.v1.endpoints import atlas
from viewer.core.config import ViewerSettings
from viewer.main import create_viewer_app
from workbench.governed.token_exchange import LakehouseCaller


if TYPE_CHECKING:
    from collections.abc import Iterable

    from lance.dataset import AlterColumn


_DATASET = {"dataset": "lake~wh$corpus"}
_DESCRIPTOR = {
    "identity": {"key_fields": ["doc_id", "chunk_id"]},
    "search": {"row_table": "chunks"},
    "time": {"start": "start", "end": "end"},
    "display": {"body": "text", "title": ["title"]},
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
            "title": [f"scans/{doc}-{i}.tif" if i else None for doc, i in zip(docs, at, strict=True)],
            "lang": ["sv" if i % 2 else "en" for i in at],
            "x": pa.array([0.5 * i for i in at], pa.float32()),
            "y": pa.array([-0.25 * i for i in at], pa.float32()),
            "cluster": pa.array([i % 3 for i in at], pa.int32()),
        }
    )


def _app(root: Path) -> FastAPI:
    return create_viewer_app(ViewerSettings.model_validate({**lakehouse_dir(str(root))}))


def test_a_maps_points_are_sent_compressed_to_a_client_that_takes_gzip(tmp_path: Path) -> None:
    write_table(tmp_path, ["wh", "corpus", "chunks"], _rows([f"d{i // 50}" for i in range(2_000)]), descriptor=_DESCRIPTOR)

    with TestClient(_app(tmp_path)) as client:
        manifest = read_table(client.get("/api/atlas/points", params=_DATASET))
        chunk = manifest.to_pylist()[0]
        doors = {
            f"/api/atlas/points/{chunk['id']}": {**_DATASET, **{name: chunk[name] for name in ("fragment", "start", "end")}},
            "/api/atlas/sample": {**_DATASET, "version": meta(manifest, "version")},
        }
        for door, params in doors.items():
            # Plain first, so the second is answered from what the first left kept.
            plain = client.get(door, params=params, headers={"Accept-Encoding": "br, gzip;q=0"})
            packed = client.get(door, params=params, headers={"Accept-Encoding": "gzip, br"})

            assert "content-encoding" not in plain.headers
            assert packed.headers["content-encoding"] == "gzip"
            assert {plain.headers["vary"], packed.headers["vary"]} == {"Accept-Encoding"}
            assert int(packed.headers["content-length"]) * 2 < int(plain.headers["content-length"])
            assert packed.content == plain.content
            assert read_table(packed).num_rows == 2_000
        # One weak tag for the sample's two forms, and what a cache tells them apart by said on the answer of none too.
        assert packed.headers["etag"].startswith("W/")
        unchanged = client.get(door, params=params, headers={"If-None-Match": packed.headers["etag"]})
        assert (unchanged.status_code, unchanged.headers["vary"]) == (304, "Accept-Encoding")


def test_the_atlas_and_a_recording_are_read_by_manifest_then_chunks_and_a_small_one_is_one_chunk(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    location = write_table(tmp_path, ["wh", "corpus", "chunks"], _rows(["a", "a", "a", "b", "b"]), descriptor=_DESCRIPTOR).uri

    with TestClient(_app(tmp_path)) as client:
        status = client.get("/api/atlas/status", params=_DATASET).json()
        small, small_chunks = read_by_chunks(client, "/api/atlas/points", _DATASET)
        recording, recording_chunks = read_by_chunks(client, "/api/doc-chunks", {**_DATASET, "key": "a"})
        monkeypatch.setattr(lance_atlas.chunks, "CHUNK_ROWS", 2)
        split, split_chunks = read_by_chunks(client, "/api/atlas/points", _DATASET)
        parts, parts_chunks = read_by_chunks(client, "/api/doc-chunks", {**_DATASET, "key": "a"})
        monkeypatch.setattr(atlas, "SAMPLE_POINTS", 2)
        planned = meta(read_table(client.get("/api/atlas/points", params=_DATASET)), "version")
        lance.dataset(location).delete("chunk_id = 1")
        replanned = meta(read_table(client.get("/api/atlas/points", params=_DATASET)), "version")
        # The sample of the version the manifest was planned at, though a delete was committed between the two reads.
        sampled_before = read_table(client.get("/api/atlas/sample", params={**_DATASET, "version": planned}))
        sample = read_table(client.get("/api/atlas/sample", params={**_DATASET, "version": replanned}))

    assert status == {"projected": True, "space": "text", "spaces": {"text": True}}
    assert (small.num_rows, meta(small, "count"), meta(small, "whole"), meta(small, "detail")) == (1, 5, 1_048_576, 131_072)
    assert [(r["key:chunk_id"], r["doc"], r["channel:lang"]) for r in chunk_rows(small_chunks)] == [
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
        "rows": 5,
        "group": "atlas:text",
        "bytes": 5 * lance_atlas.POINT_BYTES,
        "min_x": None,
        "min_y": None,
        "max_x": None,
        "max_y": None,
    }
    # Each doc is labelled by its first row's title, or its key where that row has none.
    assert [meta(read_table(small_chunks[0]), k) for k in ("count", "min_x", "min_y", "max_x", "max_y", "docFiles")] == [5, 0.0, -1.0, 2.0, 0.0, ["a", "b-3"]]
    # Two of the five, at live positions 0 and 2 (5 * i // 2): after row 1's delete, rows 0 and 3 of the fragment.
    assert [(r["key:chunk_id"], r["fragment"], r["offset"]) for r in sampled_before.to_pylist()] == [(0, 0, 0), (2, 0, 2)]
    assert [(r["key:chunk_id"], r["fragment"], r["offset"]) for r in sample.to_pylist()] == [(0, 0, 0), (3, 0, 2)]
    # Each stands for as many live rows as lie between two of them.
    assert [[meta(read, k) for k in ("count", "rows", "each")] for read in (sampled_before, sample)] == [[2, 5, 2.5], [2, 4, 2.0]]
    assert [(r["rows"], r["t_start"], r["t_end"]) for r in recording.to_pylist()] == [(3, 0.0, 2.5)]
    assert [r["text"] for r in chunk_rows(recording_chunks)] == ["part 0", "part 1", "part 2"]
    assert [(r["start"], r["end"], r["rows"]) for r in split.to_pylist()] == [(0, 2, 2), (2, 4, 2), (4, 5, 1)]
    assert [r["key:chunk_id"] for r in chunk_rows(split_chunks)] == [0, 1, 2, 3, 4]
    assert [(r["start"], r["end"], r["t_start"], r["t_end"]) for r in parts.to_pylist()] == [(0, 2, 0.0, 1.5), (2, 3, 2.0, 2.5)]
    assert [r["text"] for r in chunk_rows(parts_chunks)] == ["part 0", "part 1", "part 2"]


def test_a_point_has_both_its_places_a_group_or_none_and_its_key_as_wide_as_its_table_holds_it(tmp_path: Path) -> None:
    """The columns a person names hold what they hold: a row with half a place, one of no group, a name with a space."""
    rows = {
        "doc_id": ["a", "a", "a", "a"],
        "chunk_id": pa.array([2**40, 1, 2, 3], pa.int64()),
        "how far": [0.5, None, 1.5, 2.5],
        "north": [1, 2, None, 4],
        "theme": [None, 0, 1, 1],
    }
    space = {"name": "map", "table": "chunks", "x": "how far", "y": "north", "cluster": "theme"}
    descriptor = {"identity": {"key_fields": ["doc_id", "chunk_id"]}, "search": {"row_table": "chunks"}, "atlas": [space]}
    for corpus, themes in (("corpus", rows["theme"]), ("wide", [2**40, 0, 1, 1])):
        write_table(tmp_path, ["wh", corpus, "chunks"], pa.table({**rows, "theme": themes}), descriptor=descriptor)

    with TestClient(_app(tmp_path)) as client:
        status = client.get("/api/atlas/status", params=_DATASET).json()
        _, chunks = read_by_chunks(client, "/api/atlas/points", _DATASET)
        _, refused = read_by_chunks(client, "/api/atlas/points", {"dataset": "lake~wh$wide"})

    assert status["spaces"] == {"map": True}
    assert [(r["key:chunk_id"], r["x"], r["y"], r["cluster"]) for r in chunk_rows(chunks)] == [(2**40, 0.5, 1.0, -1), (3, 2.5, 4.0, 1)]
    assert [(r.status_code, r.json()["detail"]) for r in refused] == [
        (400, "'theme' holds a number too large to be a group: the largest an atlas colours by is 2,147,483,647")
    ]


def test_a_point_is_coloured_by_a_uuid_as_it_is_written(tmp_path: Path) -> None:
    batches = [uuid.UUID(int=1), None, uuid.UUID(int=2)]
    rows = _rows(["a", "a", "b"]).append_column("batch", pa.ExtensionArray.from_storage(pa.uuid(), pa.array([b and b.bytes for b in batches], pa.binary(16))))
    space = {"name": "text", "x": "x", "y": "y", "cluster": "cluster", "table": "chunks", "channels": [{"name": "batch", "column": "batch"}]}
    write_table(tmp_path, ["wh", "corpus", "chunks"], rows, descriptor={**_DESCRIPTOR, "atlas": [space]})

    with TestClient(_app(tmp_path)) as client:
        _, chunks = read_by_chunks(client, "/api/atlas/points", _DATASET)

    assert [chunk.status_code for chunk in chunks] == [200]
    assert sorted(row["channel:batch"] for row in chunk_rows(chunks)) == ["", str(batches[0]), str(batches[2])]


@pytest.mark.parametrize(
    ("places", "sent"),
    [
        # A projection's, which half floats, half the bytes, hold.
        (pa.array([-3.21, 4.004, 11.07], pa.float64()), pa.float16()),
        # Metres of a national grid, past a half float's 65,504; and degrees within one town, which it does not tell apart.
        (pa.array([674_000.5, 674_100.25, 673_900.75], pa.float64()), pa.float32()),
        (pa.array([59.3293, 59.3601, 59.3012], pa.float64()), pa.float32()),
        (pa.array([1_099_511, 7, 2_199_023], pa.int64()), pa.float32()),
        # Days since 1970, whose zone map says its bounds as dates.
        (pa.array([20_000, 20_001, 20_002], pa.int32()).cast(pa.date32()), pa.float32()),
    ],
    ids=["projection", "metres", "degrees", "whole", "days"],
)
def test_a_point_is_drawn_where_its_columns_place_it_and_in_its_chunks_box(tmp_path: Path, places: pa.Array, sent: pa.DataType) -> None:
    rows = _rows(["a", "a", "b"]).set_column(7, "x", places)
    ds = write_table(tmp_path, ["wh", "corpus", "chunks"], rows, descriptor=_DESCRIPTOR)
    for column in ("x", "y"):
        ds.create_scalar_index(column, IndexConfig(index_type="zonemap", parameters={}))

    with TestClient(_app(tmp_path)) as client:
        manifest, [chunk] = read_by_chunks(client, "/api/atlas/points", _DATASET)

    points = read_table(chunk)
    drawn = np.asarray(points["x"].to_numpy(), dtype=np.float64)
    table = np.asarray(places.cast(pa.int32()) if pa.types.is_date32(places.type) else places, dtype=np.float64)
    assert points.schema.field("x").type == sent
    # Within a pixel of a map 2,048 of them wide.
    assert np.abs(drawn - table).max() <= (table.max() - table.min()) / 2048
    [listed] = manifest.to_pylist()
    box = (listed["min_x"], listed["max_x"]) if listed["min_x"] is not None else (meta(points, "min_x"), meta(points, "max_x"))
    assert box[0] <= drawn.min()
    assert box[1] >= drawn.max()


def test_an_append_changes_no_chunk_id_and_a_delete_or_a_swap_renews_the_chunks_it_touched(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(lance_atlas.chunks, "CHUNK_ROWS", 2)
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


def test_the_manifest_reads_no_row_first_or_revalidated_and_a_chunk_is_sent_to_be_kept(tmp_path: Path) -> None:
    # A table with no zone map: nothing but the table's manifest can say what its chunks are.
    plain = write_table(tmp_path / "plain", ["wh", "corpus", "chunks"], _rows(["a", "a", "b"]), descriptor=_DESCRIPTOR)
    lance.write_dataset(_rows(["c", "c"], first=3), plain.uri, mode="append")
    with TestClient(_app(tmp_path / "plain")) as client:
        _, chunks = read_by_chunks(client, "/api/atlas/points", _DATASET)
    # No row can be read once the data files are gone: the manifest is answered from the table's manifest alone.
    for data in Path(urlparse(plain.uri).path, "data").iterdir():
        data.unlink()
    with TestClient(_app(tmp_path / "plain")) as client:
        found = client.get("/api/atlas/points", params=_DATASET)
        again = client.get("/api/atlas/points", params=_DATASET, headers={"If-None-Match": found.headers.get("etag", "")})

    # A table whose x and y keep zone maps (a zone a row, so a chunk's box shows which rows it was read from), one of the
    # rows they cover deleted and a fragment appended after them.
    zoned = write_table(tmp_path / "zoned", ["wh", "corpus", "chunks"], _rows(["a", "a", "b"]), descriptor=_DESCRIPTOR)
    for column in ("x", "y"):
        zoned.create_scalar_index(column, IndexConfig(index_type="zonemap", parameters={"rows_per_zone": 1}))
    lance.dataset(zoned.uri).delete("chunk_id = 0")
    lance.write_dataset(_rows(["c", "c"], first=3), zoned.uri, mode="append")
    with TestClient(_app(tmp_path / "zoned")) as client:
        boxed = read_table(client.get("/api/atlas/points", params=_DATASET))

    assert found.status_code == 200, found.text
    assert found.headers["cache-control"] == "private, no-cache"
    assert [(r["fragment"], r["rows"], r["min_x"]) for r in read_table(found).to_pylist()] == [(0, 3, None), (1, 2, None)]
    assert (again.status_code, again.content, again.headers["etag"]) == (304, b"", found.headers["etag"])
    assert [chunk.status_code for chunk in chunks] == [200, 200]
    assert chunks[0].headers["cache-control"] == "private, max-age=31536000, immutable"
    # The live rows of fragment 0 lie in its physical rows 0 to 2, the deleted one's included; the appended fragment
    # has no box.
    assert [(r["fragment"], r["rows"], r["min_x"], r["min_y"], r["max_x"], r["max_y"]) for r in boxed.to_pylist()] == [
        (0, 2, 0.0, -0.5, 1.0, 0.0),
        (1, 2, None, None, None, None),
    ]


def test_the_ids_change_with_what_the_code_puts_in_a_chunk(tmp_path: Path) -> None:
    """Red where a chunk of these rows holds anything else than it did: set `lance_atlas.chunks.CHUNK_REVISION` to the digest
    named, or a browser goes on drawing the chunks it kept."""
    rows = {
        "doc_id": ["a", "a", "b", "a"],
        "letter": ["x", "y", "x", "z"],
        "line": pa.array([2**40, 1, 2, 3], pa.int64()),
        "start": [1.5, 0.5, 0.0, None],
        "end": [2.0, 1.0, 1.0, 2.5],
        "text": ["salt", "järn", "wood", None],
        "title": ["scans/a.tif", None, None, "scans/z.tif"],
        "words": ['[[1.5, "salt"]]', None, None, "[]"],
        "lang": ["sv", None, "en", "sv"],
        "x": [0.12345, 1.004, 2.5, None],
        "y": [6_580_000.25, 6_580_100.5, 6_580_050.0, 6_580_025.75],
        "theme": pa.array([3, None, 1, 0], pa.int32()),
    }
    descriptor = {
        **_DESCRIPTOR,
        "identity": {"key_fields": ["doc_id", "letter", "line"]},
        "atlas": [{"name": "map", "x": "x", "y": "y", "cluster": "theme", "table": "chunks", "channels": [{"name": "lang", "column": "lang"}]}],
        "capabilities": {"alignments": "chunks.words"},
    }
    write_table(tmp_path, ["wh", "corpus", "chunks"], pa.table(rows), descriptor=descriptor)
    with TestClient(_app(tmp_path)) as client:
        chunks = [
            chunk
            for door, of in (("atlas/points", {}), ("doc-chunks", {"key": "a"}))
            for chunk in read_by_chunks(client, f"/api/{door}", {**_DATASET, **of})[1]
        ]

    held = [[[(f.name, str(f.type)) for f in t.schema], sorted((t.schema.metadata or {}).items()), t.to_pylist()] for t in map(read_table, chunks)]
    assert [len(values) for *_, values in held] == [3, 2, 1]
    assert hashlib.sha256(json.dumps(held, default=str).encode()).hexdigest()[:12] == lance_atlas.chunks.CHUNK_REVISION


def test_the_ids_change_with_the_role_a_column_is_read_for(tmp_path: Path) -> None:
    """A column that colours the points and is their cluster too: described as the one alone, its chunks hold other columns."""
    space = {"name": "text", "x": "x", "y": "y", "table": "chunks", "channels": [{"name": "Theme", "column": "cluster"}]}
    table = write_table(tmp_path, ["wh", "corpus", "chunks"], _rows(["a", "b"]))
    ids, columns = [], []
    for described in ({**space, "cluster": "cluster"}, space):
        table.update_schema_metadata({"lance_media.descriptor": json.dumps({**_DESCRIPTOR, "atlas": [described]})})
        with TestClient(_app(tmp_path)) as client:
            manifest, chunks = read_by_chunks(client, "/api/atlas/points", _DATASET)
            ids.append(manifest.column("id").to_pylist())
            columns.append(read_table(chunks[0]).column_names)

    assert columns[0] != columns[1]
    assert ids[0] != ids[1]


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
