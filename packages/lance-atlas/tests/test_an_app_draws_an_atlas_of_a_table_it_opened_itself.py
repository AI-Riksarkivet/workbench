"""An app with no workbench service serves the atlas of a Lance table it opens itself (`examples/atlas`), over HTTP on real
pylance: the manifest, the chunks it lists, the sample at the manifest's version, and a selection's numbers beside the
whole's. What a chunk holds and when its id changes is driven through the viewer, which reads with the same library
(`services/viewer/tests/test_large_reads_are_found_then_fetched_as_chunks_whose_ids_never_change.py`)."""

from __future__ import annotations

from datetime import timedelta
from typing import TYPE_CHECKING, Any

import lance
import pyarrow as pa
from fastapi.testclient import TestClient

from examples.atlas.app import create_app
from lance_atlas import SELECTED_ROWS, Channel, Space


if TYPE_CHECKING:
    from pathlib import Path

    from httpx import Response

_SPACE = Space(x="east", y="north", document="film", keys=("scene",), label="title", channels=(Channel(name="genre", column="genre"),))


def _films(first: int, count: int) -> pa.Table:
    at = range(first, first + count)
    return pa.table(
        {
            "film": [f"f{i // 4}" for i in at],
            "scene": pa.array([i % 4 for i in at], pa.int32()),
            "title": [f"Film {i // 4}" for i in at],
            "genre": ["crime" if i % 4 else "comedy" for i in at],
            "minutes": pa.array(at, pa.int32()),
            "east": [float(i % 2048) for i in at],
            "north": [-float(i % 2048) for i in at],
        }
    )


def _table(response: Response) -> pa.Table:
    assert response.status_code == 200, response.text
    return pa.ipc.open_stream(response.content).read_all()


def _fetch(client: TestClient, listed: dict[str, Any]) -> Response:
    return client.get(f"/atlas/points/{listed['id']}", params={name: listed[name] for name in ("fragment", "start", "end")})


def test_a_page_finds_and_fetches_every_point_and_a_sample_of_the_same_version_whatever_is_committed_since(tmp_path: Path) -> None:
    uri = str(tmp_path / "films.lance")
    # Two fragments, the first of two chunks.
    lance.write_dataset(_films(0, 40_000), uri, enable_stable_row_ids=True)
    lance.write_dataset(_films(40_000, 8), uri, mode="append")
    with TestClient(create_app(uri, _SPACE)) as client:
        manifest = _table(client.get("/atlas/points"))
        listed = manifest.to_pylist()
        chunks = [_table(_fetch(client, one)) for one in listed]
        version = (manifest.schema.metadata or {})[b"version"].decode()
        lance.dataset(uri).delete("minutes = 0")
        sample = _table(client.get("/atlas/sample", params={"version": version}))
        touched, untouched = _fetch(client, listed[0]), _fetch(client, listed[2])
        lance.write_dataset(_films(0, 8), uri, mode="overwrite")
        lance.dataset(uri).cleanup_old_versions(older_than=timedelta(0), delete_unverified=True)
        gone = client.get("/atlas/sample", params={"version": version})

    assert [(one["fragment"], one["start"], one["end"]) for one in listed] == [(0, 0, 32_768), (0, 32_768, 40_000), (1, 0, 8)]
    drawn = [(row["doc"], row["key:scene"], row["channel:genre"], row["x"], row["y"]) for chunk in chunks for row in chunk.to_pylist()]
    assert drawn == [(r["film"], r["scene"], r["genre"], r["east"], r["north"]) for r in _films(0, 40_008).to_pylist()]
    # Every sampled point is a point of the chunk its fragment and offset name, the deleted row's among them.
    place = {(one["fragment"], one["start"] + at): row["rowid"] for one, chunk in zip(listed, chunks, strict=True) for at, row in enumerate(chunk.to_pylist())}
    sampled = sample.to_pylist()
    assert (len(sampled), sampled[0]["rowid"]) == (20_000, place[0, 0])
    assert all(place[row["fragment"], row["offset"]] == row["rowid"] for row in sampled)
    assert (touched.status_code, untouched.status_code) == (404, 200)
    assert (gone.status_code, gone.json()) == (404, {"detail": f"the table no longer holds the version {version}"})


def test_a_selections_numbers_are_counted_in_the_steps_and_categories_of_the_whole(tmp_path: Path) -> None:
    uri = str(tmp_path / "films.lance")
    lance.write_dataset(_films(0, 64), uri, enable_stable_row_ids=True)
    with TestClient(create_app(uri, _SPACE, numbers=("minutes",))) as client:
        manifest = _table(client.get("/atlas/points"))
        version = (manifest.schema.metadata or {})[b"version"].decode()
        points = _table(_fetch(client, manifest.to_pylist()[0])).to_pylist()
        # Of the second to fourth films, their one comedy scene each and one crime scene: neither the range nor the order
        # they would be counted in on their own.
        chosen = [row["rowid"] for row in points if (row["doc"], row["key:scene"]) in {("f1", 0), ("f2", 0), ("f3", 0), ("f3", 1)}]
        minutes, genres = (client.get(f"/atlas/distribution/{column}", params={"version": version}).json() for column in ("minutes", "genre"))

        def selected(rowids: list[int], like: dict[str, object]) -> Response:
            return client.post(f"/atlas/distribution/{like['column']}", params={"version": version}, json={"rowids": rowids, "like": like})

        some_minutes, some_genres = (selected(chosen, like).json() for like in (minutes, genres))
        # The table holds it, and the page was not told of it.
        refused = selected(chosen, {**minutes, "column": "film"})
        some_of_many = client.post("/atlas/distribution/minutes", params={"version": version}, json={"rowids": chosen, "of": 400, "like": minutes}).json()
        too_many = selected(list(range(SELECTED_ROWS + 1)), minutes)
        no_row = selected([-1], minutes)
        no_chunk = client.get("/atlas/points/films", params={"fragment": 0, "start": 0, "end": 64})

    # 64 whole numbers in 32 steps of two; the selection's are 4, 8, 12 and 13.
    assert minutes == _distribution(
        "minutes", kind="number", whole=True, edges=[2.0 * i for i in range(33)], counts=[2] * 32, least=0.0, greatest=63.0, read=64
    )
    assert some_minutes == {**minutes, "least": 4.0, "greatest": 13.0, "counts": [0, 0, 1, 0, 1, 0, 2, *[0] * 25], "read": 4, "rows": 4}
    assert genres == _distribution("genre", kind="category", categories=["crime", "comedy"], counts=[48, 16], read=64)
    assert some_genres == {**genres, "counts": [1, 3], "read": 4, "rows": 4}
    assert (refused.status_code, refused.json()) == (400, {"detail": "this atlas shows no column 'film'"})
    assert some_of_many == {**some_minutes, "rows": 400, "cut": ["rows"]}
    assert too_many.status_code == 422
    assert (no_row.status_code, no_row.json()) == (400, {"detail": "a row id is a whole number from 0 to 2^64-1"})
    assert (no_chunk.status_code, no_chunk.json()) == (400, {"detail": "a chunk's id is 32 hexadecimal digits"})


def _distribution(column: str, *, read: int, **said: object) -> dict[str, object]:
    return {
        "column": column,
        "whole": False,
        "edges": [],
        "least": None,
        "greatest": None,
        "categories": [],
        "others": 0,
        "missing": 0,
        "read": read,
        "rows": read,
        "gone": 0,
        "cut": [],
        **said,
    }
