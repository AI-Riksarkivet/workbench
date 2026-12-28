"""Any declared source lists its datasets at any depth, and a table with no workbench descriptor is read from its schema.

Driven through the real viewer app over HTTP on real pylance: a lakehouse stand-in (a directory catalog laid out as Sjöbod's),
a lance-namespace directory catalog with tables at its root and three namespaces deep, and a bare ``.lance`` table by
path (`workbench.sources`), the bare table marked annotatable and the directory catalog not, so each dataset says
whether it can be sent to a project and why not. The plain table is paged, sorted where Lance orders a column, searched where a full-text
index is, ranked where a vector index is, and refuses each of these where the table cannot answer it; a row's image cell
is named by its bytes and served through a signed media URL. Every read is bounded: a page starts no deeper than
`MAX_OFFSET`, a cell's text, JSON and list are cut at the read, a plain binary cell is never read, nested cells past a page's
bound and a column Lance cannot read are left out and said, and a version, row or seed row the table does not hold is a 404.
"""

from __future__ import annotations

import io
import json
import logging
import math
import os
import shutil
import threading
import uuid
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import cast

import lance
import pyarrow as pa
import pytest
from fastapi.testclient import TestClient
from lance import FieldStatistics
from lance._arrow.bf16 import bfloat16_array
from PIL import Image

from tests.arrow_answer import meta, read_table
from tests.harbour import DATASET as HARBOUR
from tests.lance_manifests import cut_short, leave_newest
from tests.media_catalog import LAKE, RefusingCatalog, namespace_client, write_table
from tests.openbao import WorkbenchStore
from tests.vending_catalog import REGION, keyed_store
from viewer.core.config import ViewerSettings, get_viewer_settings
from viewer.main import create_viewer_app
from viewer.services import plain_rows
from viewer.services.plain_rows import DETAIL_CHARS, LIST_ITEMS, MAX_OFFSET, PAGE_CHARS
from workbench import build_slots
from workbench.lancekit import registry
from workbench.lancekit.cells import FETCHED_BYTES, FOOTERS_ASKED


VECTOR = pa.list_(pa.float32(), 2)
_STAMP = {"identity": {"key_fields": ["doc_id"]}, "search": {"row_table": "chunks"}}


def _png() -> bytes:
    out = io.BytesIO()
    Image.new("RGB", (4, 4), "teal").save(out, format="PNG")
    return out.getvalue()


def _halves(values: list[float]) -> pa.Array:
    """``values`` as Lance's ``bfloat16``: the upper half of each float32, two bytes stored."""
    return bfloat16_array([*values])


def _typed() -> pa.Table:
    """A row of each type that is more than its storage, or whose cell is one, and a row of nulls."""
    halves = _halves([1.5, -2.5, 0.0, 0.0])
    tensor = pa.fixed_shape_tensor(pa.float32(), [2, 2])
    return pa.table(
        {
            "json": pa.array(['{"note": "' + "j" * 70_000 + '"}', None], pa.json_()),
            "run": pa.array([uuid.UUID(int=7).bytes, None], pa.uuid()),
            "kept": pa.ExtensionArray.from_storage(pa.bool8(), pa.array([1, None], pa.int8())),
            "half": pa.concat_arrays([_halves([1.5]), pa.nulls(1, halves.type)]),
            "halves": pa.FixedSizeListArray.from_arrays(halves, 2, mask=pa.array([False, True])),
            "tensor": pa.ExtensionArray.from_storage(tensor, pa.array([[1.0, 2.0, 3.0, 4.0], None], tensor.storage_type)),
            "shape": pa.ExtensionArray.from_storage(pa.opaque(pa.binary(), "geometry", "gis"), pa.array([b"\x01\x02", None])),
            "level": pa.array([10, None], pa.int64()).dictionary_encode(),
        }
    )


def _observations() -> pa.Table:
    notes = ["salt in the harbour", "iron to the works", "salt and grain", "letters from the governor"]
    return pa.table(
        {
            "n": pa.array([3, 1, 4, 2], pa.int64()),
            "note": notes,
            # Closed names as a dictionary of them, as a published label's class is: text the page orders by.
            "kind": pa.array(["cargo", "cargo", "cargo", "post"]).dictionary_encode().cast(pa.dictionary(pa.int32(), pa.string())),
            "tags": pa.array([["a"], ["b"], ["a", "b"], []], pa.list_(pa.utf8())),
            "embedding": pa.FixedSizeListArray.from_arrays(pa.array([1, 0, 0.9, 0.1, 0, 1, 0.1, 0.9], pa.float32()), 2),
        }
    )


@pytest.fixture
def client(tmp_path: Path, secret_store: WorkbenchStore) -> Iterator[TestClient]:
    write_table(tmp_path / "lake", ["acme", "corpus", "chunks"], pa.table({"doc_id": ["d1"]}), descriptor=_STAMP)
    archive = tmp_path / "archive"
    write_table(archive, ["at_root"], pa.table({"x": [1]}))
    write_table(
        archive,
        ["wide"],
        pa.table({"text": ["t" * 70_000], "items": pa.array([list(range(200))], pa.list_(pa.int64())), "raw": pa.array([b"\x89PNG" * 10], pa.large_binary())}),
    )
    deep = write_table(archive, ["a", "b", "c", "observations"], _observations())
    deep.create_scalar_index("note", "INVERTED")
    lance.dataset(namespace_client=namespace_client(archive), table_id=["a", "b", "c", "observations"]).create_index(
        "embedding", "IVF_FLAT", num_partitions=1, metric="cosine"
    )
    images = pa.table(
        {"title": ["one", "two"], "image": lance.blob_array([_png(), b"plain bytes"])},
        schema=pa.schema([pa.field("title", pa.utf8()), lance.blob_field("image")]),
    )
    lance.write_dataset(images, str(tmp_path / "loose" / "scans.lance"), data_storage_version="2.2", enable_stable_row_ids=True)
    lance.write_dataset(pa.table({"y": [1]}), str(tmp_path / "loose" / "beside.lance"))
    # Beside the archive's root, outside every declared location: no id may reach it.
    lance.write_dataset(pa.table({"secret": ["outside"]}), str(tmp_path / "outside.lance"))
    sources = [
        {"kind": "sjobod", "name": LAKE, "dir": str(tmp_path / "lake"), "identity": "none"},
        {"kind": "namespace", "name": "archive", "impl": "dir", "properties": {"root": str(archive)}},
        {"kind": "tables", "name": "scans", "uri": str(tmp_path / "loose" / "scans.lance"), "annotatable": True},
    ]
    settings = ViewerSettings.model_validate({"WORKBENCH_SOURCES": sources, **secret_store.viewer(tmp_path)})
    app = create_viewer_app(settings)
    app.dependency_overrides[get_viewer_settings] = lambda: settings
    with TestClient(app) as test_client:
        yield test_client


ROWS = "/api/datasets/archive~a$b$c/tables/observations/rows"


UNMARKED = "Archive can be read here but not labeled: whoever runs the workbench may allow labeling it"


def test_every_source_lists_its_datasets_whatever_their_depth_and_each_opens_as_it_is_read(client: TestClient) -> None:
    """The first listing names every dataset and its tables with none opened; each then opens at its own door with its
    tables, descriptor and views, and the next listing carries the facts of those opened."""
    cold = client.get("/api/datasets").json()["sources"]
    ids = [d["id"] for s in cold for d in s["datasets"]]
    opened = {dataset_id: client.get(f"/api/datasets/{dataset_id}").json() for dataset_id in ids}
    descriptor = client.get("/api/datasets/lake~acme$corpus/descriptor").json()
    warm = client.get("/api/datasets").json()["sources"]

    assert [(s["name"], s["kind"], [(d["id"], d["tables"], d["read_only"], d["facts"]) for d in s["datasets"]], s["unlisted"]) for s in cold] == [
        ("lake", "sjobod", [("lake~acme$corpus", ["chunks"], None, None)], []),
        ("archive", "namespace", [("archive~", ["at_root", "wide"], UNMARKED, None), ("archive~a$b$c", ["observations"], UNMARKED, None)], []),
        ("scans", "tables", [("scans~", ["scans"], None, None)], []),
    ]
    assert [(d["id"], d["stamped"], sorted(d["tables"]), d["read_only"]) for d in opened.values()] == [
        ("lake~acme$corpus", True, ["chunks"], None),
        ("archive~", False, ["at_root", "wide"], UNMARKED),
        ("archive~a$b$c", False, ["observations"], UNMARKED),
        ("scans~", False, ["scans"], None),
    ]
    assert (descriptor["declared"]["search"]["row_table"], sorted(descriptor["tables"])) == ("chunks", ["chunks"])
    assert [(d["id"], d["facts"]["stamped"], {t: f["row_count"] for t, f in d["facts"]["tables"].items()}) for s in warm for d in s["datasets"]] == [
        ("lake~acme$corpus", True, {"chunks": 1}),
        ("archive~", False, {"at_root": 1, "wide": 1}),
        ("archive~a$b$c", False, {"observations": 4}),
        ("scans~", False, {"scans": 2}),
    ]


def test_a_dataset_that_cannot_be_opened_is_said_so_by_the_lists_own_read_and_refused_at_its_door(
    client: TestClient, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """Two datasets the catalog lists and nobody can open: one whose tables' versions are gone (a table whose data was
    removed, as seen live), and one whose every table the lakehouse lists to the caller and refuses them the rows of
    (Sjöbod's describer). The first listing cannot know either, having opened nothing; the list's own read of each answers
    200 with why, while each one's own door refuses it (404 for the absent, 403 for the refused), and from then every
    listing carries that reason on the dataset. One holding other tables opens with the gone one named; each gone table is
    said in ONE warning line with no traceback, and later listings open none of them again."""
    archive = namespace_client(tmp_path / "archive")
    for table in (["wide"], ["a", "b", "c", "observations"]):
        uri = lance.dataset(namespace_client=archive, table_id=table).uri.removeprefix("file://")
        shutil.rmtree(Path(uri) / "_versions")
    lakehouse = RefusingCatalog(tmp_path / "lake")
    lakehouse.refused = {"chunks"}
    real_connect = registry.connect_as
    monkeypatch.setattr(registry, "connect_as", lambda source, caller: lakehouse if source.name == LAKE else real_connect(source, caller))
    caplog.set_level(logging.WARNING, logger="workbench.lancekit.registry")

    cold = client.get("/api/datasets").json()["sources"]
    listed = {dataset: client.get(f"/api/datasets/{dataset}/summary") for dataset in ("archive~a$b$c", "lake~acme$corpus")}
    doors = {dataset: client.get(f"/api/datasets/{dataset}") for dataset in ("archive~a$b$c", "lake~acme$corpus")}
    root = client.get("/api/datasets/archive~/summary").json()
    listings = [client.get("/api/datasets").json()["sources"] for _ in range(2)]

    gone = "the catalog lists it, but holds no version of it to read: declared and never written, or its data removed"
    refused = "the catalog lists its tables, but does not let you read the rows of any of them"
    assert [(s["name"], [(d["id"], d["unopenable"]) for d in s["datasets"]]) for s in cold] == [
        ("lake", [("lake~acme$corpus", None)]),
        ("archive", [("archive~", None), ("archive~a$b$c", None)]),
        ("scans", [("scans~", None)]),
    ]
    assert {dataset: (r.status_code, r.json()) for dataset, r in listed.items()} == {
        "archive~a$b$c": (200, {"facts": None, "unopenable": gone}),
        "lake~acme$corpus": (200, {"facts": None, "unopenable": refused}),
    }
    assert {dataset: (r.status_code, r.json()["detail"]) for dataset, r in doors.items()} == {
        "archive~a$b$c": (404, f"dataset 'archive~a$b$c': {gone}"),
        "lake~acme$corpus": (403, f"dataset 'lake~acme$corpus': {refused}"),
    }
    assert (root["unopenable"], sorted(root["facts"]["tables"]), root["facts"]["unreadable"]) == (None, ["at_root"], {"wide": gone})
    assert listings[0] == listings[1]
    assert [
        (
            s["name"],
            [(d["id"], d["tables"], d["facts"] and d["facts"]["unreadable"], d["unopenable"]) for d in s["datasets"]],
            s["unlisted"],
        )
        for s in listings[0]
        if s["name"] != "scans"
    ] == [
        ("lake", [("lake~acme$corpus", ["chunks"], None, refused)], []),
        ("archive", [("archive~", ["at_root", "wide"], {"wide": gone}, None), ("archive~a$b$c", ["observations"], None, gone)], []),
    ]
    assert sorted((r.getMessage(), r.exc_info) for r in caplog.records if r.name == "workbench.lancekit.registry") == [
        ("table observations of archive~a$b$c is listed but holds no version to read", None),
        ("table wide of archive~ is listed but holds no version to read", None),
    ]


@pytest.mark.parametrize(
    ("described", "said"),
    [
        pytest.param(
            {"identity": {"key_fields": ["x"], "doc_key": "letter"}},
            "the item key, the column x, holds numbers with decimals, not text or whole numbers",
            id="a-key-no-item-is-found-by",
        ),
        pytest.param(
            {"identity": {"key_fields": []}}, "the descriptor stamped on 'letters' is not one the workbench reads: 1 validation error for Declared", id="no-key"
        ),
    ],
)
def test_a_dataset_whose_description_its_views_cannot_read_by_is_shown_plain_and_says_why(
    harbour: Callable[..., TestClient], described: dict[str, object], said: str
) -> None:
    client = harbour(more=described)
    tables = f"/api/datasets/{HARBOUR}/tables/letters"

    facts = client.get(f"/api/datasets/{HARBOUR}").json()
    rows = read_table(client.get(f"{tables}/rows", params={"sort": "x", "order": "desc"}))
    read = {
        door: client.get(door, params=params).status_code
        for door, params in (
            (f"/api/datasets/{HARBOUR}/schema", {}),
            (f"/api/datasets/{HARBOUR}/descriptor/suggestion", {}),
            (f"{tables}/profile", {}),
            (f"{tables}/atlas", {"x": "x", "y": "y"}),
        )
    }

    assert (facts["stamped"], facts["capabilities"], (facts["problem"] or "").partition("\n")[0]) == (False, [], said)
    assert (rows.column("letter").to_pylist(), read) == (["c", "b", "a"], dict.fromkeys(read, 200))


def test_a_page_is_sorted_where_lance_orders_the_column_one_sort_at_a_time(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    answer = read_table(client.get(ROWS, params={"sort": "n", "order": "desc", "limit": 2, "offset": 1}))
    page = meta(answer, "page")
    released = plain_rows.release_memory
    holding, finish = threading.Event(), threading.Event()

    def held_open() -> None:
        if not holding.is_set():
            holding.set()
            assert finish.wait(30)
        released()

    # A sort holds its slot until its memory is given back: held there, a second sort meanwhile finds none free.
    monkeypatch.setattr(plain_rows, "release_memory", held_open)
    held: list[int] = []
    first = threading.Thread(target=lambda: held.append(client.get(ROWS, params={"sort": "n", "offset": 2}).status_code))
    first.start()
    assert holding.wait(30)
    monkeypatch.setattr(build_slots, "TURN_SECONDS", 0.0)
    busy = client.get(ROWS, params={"sort": "note", "offset": 3})
    finish.set()
    first.join()

    assert ([c["name"] for c in page["columns"] if c["sortable"]], page["total"]) == (["n", "note", "kind"], 4)
    assert [(r["n"], r["tags"], r["embedding"]) for r in answer.to_pylist()] == [(3, ["a"], None), (2, [], None)]
    assert ([c["dim"] for c in page["columns"] if c["name"] == "embedding"], page["unread"]) == ([2], ["embedding"])
    assert (held, busy.status_code, busy.headers.get("retry-after")) == ([200], 503, "5")


@pytest.mark.parametrize(
    ("params", "bounds", "status", "detail"),
    [
        pytest.param({"sort": "tags"}, {}, 400, "holds json values, which Lance does not order", id="sort-a-list"),
        pytest.param({"q": "salt", "column": "n"}, {}, 400, "needs a full-text index", id="search-an-unindexed-column"),
        pytest.param({"q": '"salt in"'}, {}, 400, "keeps no word positions, so it cannot find a phrase", id="find-a-phrase-without-positions"),
        pytest.param({"near": 0, "vector": "note"}, {}, 400, "need a vector index", id="rank-by-a-text-column"),
        pytest.param(
            {"sort": "note"},
            {"SORT_READ_BYTES": 1},
            400,
            "sorting by 'note' reads its whole column, {figure:,} bytes on disk, past the 1 byte a sort may read",
            id="sort-past-what-a-sort-may-read",
        ),
        pytest.param(
            {"sort": "note", "offset": 2},
            {"SORT_HELD_BYTES": 1},
            400,
            "a page sorted by 'note' at offset 2 holds about",
            id="sort-past-what-a-sort-may-keep",
        ),
    ],
)
def test_what_the_table_cannot_answer_is_refused_with_the_reason(
    client: TestClient, monkeypatch: pytest.MonkeyPatch, tmp_path: Path, params: dict[str, object], bounds: dict[str, int], status: int, detail: str
) -> None:
    for bound, size in bounds.items():
        monkeypatch.setattr(plain_rows, bound, size)
    ds = lance.dataset(namespace_client=namespace_client(tmp_path / "archive"), table_id=["a", "b", "c", "observations"])
    note = ds.lance_schema.field("note")
    stats = cast("list[FieldStatistics]", ds.stats.data_stats().fields)
    figure = next(field.bytes_on_disk for field in stats if note is not None and field.id == note.id())
    refused = client.get(ROWS, params=params)

    assert refused.status_code == status
    assert detail.format(figure=figure) in refused.json()["detail"]


def test_a_text_search_runs_where_a_full_text_index_is(client: TestClient) -> None:
    rows = read_table(client.get(ROWS, params={"q": "salt"})).to_pylist()

    assert sorted(r["note"] for r in rows) == ["salt and grain", "salt in the harbour"]


def test_similar_rows_are_ranked_by_the_indexed_vector_without_the_row_itself(client: TestClient) -> None:
    rows = read_table(client.get(ROWS, params={"near": 0, "limit": 1})).to_pylist()

    assert [r["note"] for r in rows] == ["iron to the works"]


@pytest.mark.parametrize("newer", [pytest.param(False, id="at-the-newest-version"), pytest.param(True, id="beside-a-newer-one-lance-cannot-read")])
def test_a_rows_image_is_named_by_its_bytes_and_served_through_a_signed_url(client: TestClient, tmp_path: Path, newer: bool) -> None:
    answer = read_table(client.get("/api/datasets/scans~/tables/scans/rows"))
    page = meta(answer, "page")
    if newer:
        scans = lance.dataset(str(tmp_path / "loose" / "scans.lance"))
        scans.delete("title = 'two'")
        leave_newest(tmp_path / "loose", ["scans"], cut_short)
    version = f"{page['version']}@{page['committed_at']}"
    rowids = answer.column("_rowid").to_pylist()
    rows = [read_table(client.get(f"/api/datasets/scans~/tables/scans/rows/{rowid}", params={"version": version})) for rowid in rowids]
    item = {"role": "cell", "table": page["qualified"], "column": "image", "row": rowids[0], "version": version}
    [signed] = client.post("/api/signed-media", json={"items": [item]}).json()["urls"]
    served = client.get(str(signed["url"]))

    assert ([meta(r, "media") for r in rows], page["qualified"]) == ([{"image": "image/png"}, {}], "scans~scans")
    assert (served.status_code, served.headers["content-type"], served.content) == (200, "image/png", _png())


@pytest.mark.parametrize(
    ("files", "first"),
    [
        pytest.param(FOOTERS_ASKED + 1, 10, id="many-files-are-never-all-asked"),
        pytest.param(40, 40, id="a-few-are-all-asked-once"),
    ],
)
def test_a_page_asks_the_store_for_its_rows_own_files(files: int, first: int) -> None:
    """A row a file, each longer than a page's rows are asked for together by, the first longer than any page fetches whole. So does
    a page of the rows an index finds."""
    pictures = [os.urandom(FETCHED_BYTES + 1), *(os.urandom(140_000) for _ in range(files - 1))]
    rows = pa.table({"n": pa.array(range(files), pa.int64()), "note": [f"note {n}" for n in range(files)], "picture": pictures})
    with keyed_store({None}, rows, rows_per_file=1, indexed="n", index="BTREE") as (store, location):
        storage = {"aws_endpoint": store.url, "aws_region": REGION, "allow_http": "true", "aws_skip_signature": "true"}
        source = {"kind": "tables", "name": "scans", "uri": location, "storage": storage}
        with TestClient(create_viewer_app(ViewerSettings.model_validate({"WORKBENCH_SOURCES": [source]}))) as client:
            notes, asked = [], []
            for offset in (0, 10):
                before = len(store.paths)
                page = read_table(client.get("/api/datasets/scans~/tables/chunks/rows", params={"limit": 10, "offset": offset}))
                notes += page.column("note").to_pylist()
                asked.append(len({path for path in store.paths[before:] if "/data/" in path}))
            store.paths.clear()
            one = read_table(client.get("/api/datasets/scans~/tables/chunks/rows", params={"filter": json.dumps({"column": "n", "op": "eq", "value": "30"})}))
            found = {path for path in store.paths if "/data/" in path}

    assert notes == [f"note {n}" for n in range(20)]
    assert asked == [first, 10]
    assert (one.column("note").to_pylist(), len(found)) == (["note 30"], 1)


def test_a_read_is_bounded_and_what_the_table_does_not_hold_is_not_found(client: TestClient) -> None:
    wide = "/api/datasets/archive~/tables/wide/rows"
    listed = read_table(client.get(wide))
    page = meta(listed, "page")
    detail = read_table(client.get(f"{wide}/{listed.column('_rowid')[0].as_py()}"))
    row = detail.to_pylist()[0]
    misses = [
        client.get(wide, params={"offset": MAX_OFFSET + 1}).status_code,
        client.get(wide, params={"version": f"99@{page['committed_at']}"}).status_code,
        client.get(f"{wide}/99").status_code,
        client.get(ROWS, params={"near": 99}).status_code,
    ]

    assert (page["max_offset"], len(row["text"]), len(row["items"]), row["raw"], meta(detail, "page")["unread"]) == (
        MAX_OFFSET,
        DETAIL_CHARS + 1,
        LIST_ITEMS + 1,
        None,
        ["raw"],
    )
    assert misses == [422, 410, 404, 404]


@pytest.fixture
def shapes(tmp_path: Path) -> Iterator[TestClient]:
    """A directory of bare tables: one column of each type; nested cells of very different sizes; the rows a search found,
    kept with the numbers Lance gave them; and one with a column whose name Lance cannot read, words in lists, and a
    vector of each kind none can be compared with."""
    nested = pa.table({"n": [1, 2], "outline": [{"points": [0.5] * 200_000}, {"points": []}], "corner": [{"x": 1}, {"x": 2}]})
    found = pa.table(
        {"note": ["salt", "iron"], "_score": ["high", "low"], "v": pa.array([[1, 0], [0, 1]], VECTOR), "_distance": pa.array([0.5, 0.25], pa.float32())}
    )
    odd = pa.table(
        {
            "n": [1, 2, 3, 4],
            "a`b": ["w", "x", "y", "z"],
            "words": [["salt sea"], ["iron"], [], None],
            "v": pa.array([[1, 0], [0, 0], [math.nan, 1], None], VECTOR),
        }
    )
    for name, data in {"typed": _typed(), "nested": nested, "found": found, "odd": odd}.items():
        ds = lance.write_dataset(data, str(tmp_path / "shapes" / f"{name}.lance"), data_storage_version="2.2")
        for words in {"note", "words"} & set(data.column_names):
            ds.create_scalar_index(words, "INVERTED", with_position=True)
        if "v" in data.column_names:
            ds.create_index("v", "IVF_FLAT", num_partitions=1, metric="cosine")
    settings = ViewerSettings.model_validate({"WORKBENCH_SOURCES": [{"kind": "tables", "name": "shapes", "uri": str(tmp_path / "shapes")}]})
    app = create_viewer_app(settings)
    app.dependency_overrides[get_viewer_settings] = lambda: settings
    with TestClient(app) as test_client:
        yield test_client


def test_a_column_is_what_its_type_says_and_a_page_reads_no_more_of_a_cell_than_it_shows(shapes: TestClient) -> None:
    typed = "/api/datasets/shapes~/tables/typed/rows"
    listed = read_table(shapes.get(typed, params={"sort": "level"}))
    page = meta(listed, "page")
    detail = read_table(shapes.get(f"{typed}/{listed.column('_rowid')[0].as_py()}"))

    assert {c["name"]: (c["kind"], c["dim"], c["sortable"]) for c in page["columns"]} == {
        "json": ("json", None, False),
        "run": ("uuid", None, True),
        "kept": ("boolean", None, True),
        "half": ("float", None, False),
        "halves": ("vector", 2, False),
        "tensor": ("vector", 4, False),
        "shape": ("binary", None, False),
        "level": ("integer", None, True),
    }
    assert (page["unread"], meta(detail, "page")["unread"]) == (["halves", "tensor", "shape"], ["shape"])
    assert [len(answer.column("json")[0].as_py()) for answer in (listed, detail)] == [PAGE_CHARS + 1, DETAIL_CHARS + 1]
    assert (listed.column("run").to_pylist(), listed.column("level").to_pylist(), listed.column("json")[1].as_py()) == (
        [uuid.UUID(int=7), None],
        [10, None],
        None,
    )


def test_a_pages_nested_cells_past_their_bound_are_left_out_and_said_and_the_rest_is_read(shapes: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(plain_rows, "PAGE_WHOLE_BYTES", plain_rows.MiB)
    nested = "/api/datasets/shapes~/tables/nested/rows"
    answer = shapes.get(nested)
    listed = read_table(answer)
    said = json.loads(answer.headers["x-read-summary"])
    second = read_table(shapes.get(f"{nested}/{listed.column('_rowid')[1].as_py()}"))

    assert (listed.column("n").to_pylist(), listed.column("outline").to_pylist(), listed.column("corner").to_pylist()) == (
        [1, 2],
        [None, None],
        [{"x": 1}, {"x": 2}],
    )
    assert (meta(listed, "page")["unread"], said["cut"]) == (["outline"], [{"bound": "nested values past 1 MiB", "value": "left empty"}])
    # The row whose own cell fits shows it.
    assert (second.column("outline").to_pylist(), meta(second, "page")["unread"]) == ([{"points": []}], [])


def test_a_table_holding_a_rankings_own_numbers_is_listed_with_them_and_says_why_it_ranks_nothing(shapes: TestClient) -> None:
    found = "/api/datasets/shapes~/tables/found/rows"
    listed = read_table(shapes.get(found))
    page = meta(listed, "page")
    refused = [shapes.get(found, params=params) for params in ({"q": "salt"}, {"near": 0})]

    assert (listed.column("_score").to_pylist(), listed.column("_distance").to_pylist(), page["ranked_by"]) == (["high", "low"], [0.5, 0.25], None)
    assert [c["name"] for c in page["columns"] if c["text_search"] or c["similar"]] == []
    assert [answer.status_code for answer in refused] == [400, 400]
    assert ["column of its own called _score" in refused[0].text, "column of its own called _distance" in refused[1].text] == [True, True]


def test_a_column_lance_cannot_read_is_left_out_and_said_and_the_rest_is_read_and_searched(shapes: TestClient) -> None:
    odd = "/api/datasets/shapes~/tables/odd/rows"
    listed = read_table(shapes.get(odd))
    page = meta(listed, "page")
    row = read_table(shapes.get(f"{odd}/{listed.column('_rowid')[0].as_py()}"))
    searched = read_table(shapes.get(odd, params={"q": '"salt sea"'}))

    assert (listed.column("n").to_pylist(), listed.column("a`b").to_pylist(), page["unread"]) == ([1, 2, 3, 4], [None] * 4, ["a`b", "v"])
    assert [c["name"] for c in page["columns"] if c["sortable"] or c["operators"]] == ["n", "words", "v"]
    assert (row.column("words").to_pylist(), meta(row, "page")["unread"]) == ([["salt sea"]], ["a`b"])
    assert (searched.column("n").to_pylist(), meta(searched, "page")["ranked_by"]) == ([1], "_score")


@pytest.mark.parametrize(
    ("near", "why"),
    [
        pytest.param(1, "the row holds a vector of zeros in 'v'", id="zeros"),
        pytest.param(2, "the row holds a vector in 'v' with a value that is no number", id="no-number"),
        pytest.param(3, "the row holds no vector in 'v'", id="none"),
    ],
)
def test_no_rows_are_listed_by_likeness_to_one_whose_vector_none_can_be_compared_with(shapes: TestClient, near: int, why: str) -> None:
    refused = shapes.get("/api/datasets/shapes~/tables/odd/rows", params={"near": near})

    assert refused.status_code == 400, refused.text
    assert why in refused.json()["detail"]


@pytest.mark.parametrize(
    ("method", "path", "body", "detail"),
    [
        pytest.param("get", "/api/datasets/archive~..", None, "invalid dataset id 'archive~..': id segment '..' names no table or namespace", id="dataset"),
        pytest.param("get", "/api/datasets/archive~/tables/..%5Coutside/rows", None, "missing from dataset 'archive~'", id="rows"),
        pytest.param("post", "/api/signed-media", {"table": "archive~..$outside"}, "id segment '..' names no table or namespace", id="cell-above"),
        pytest.param("post", "/api/signed-media", {"table": "archive~outside"}, "table 'outside' is not one source 'archive' lists", id="cell-unlisted"),
        pytest.param("post", "/api/signed-media", {"table": "archive~../outside"}, "id segment '../outside' holds a path or control character", id="cell"),
    ],
)
def test_no_id_reaches_a_table_outside_the_declared_locations(client: TestClient, method: str, path: str, body: dict[str, str] | None, detail: str) -> None:
    """A sibling ``outside.lance`` lies beside the archive's root: no id a request can send opens it."""
    if method == "post":
        answer = client.post(path, json={"items": [{"role": "cell", "column": "secret", "row": 0, "version": "1@2026-12-21T09:00:00Z", **(body or {})}]})
        status, said = answer.status_code, answer.json()["urls"][0]["detail"]
    else:
        answer = client.get(path)
        status, said = answer.status_code, answer.json()["detail"]

    assert (status, detail in said) == (200 if method == "post" else 404, True), said
