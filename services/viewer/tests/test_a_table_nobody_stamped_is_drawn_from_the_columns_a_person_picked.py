"""A table with no workbench descriptor feeds the Atlas, the Graph and the Tree from the columns a person picks.

Driven through the real viewer app over HTTP on real pylance tables in a lance-namespace directory catalog
(`viewer.services.derived_views`, `viewer.api.v1.endpoints.derived_views`). An atlas places each row by two numeric
columns or projects a vector column, a graph links an edge table's ends or a self-referencing table's rows, and a tree
nests rows by their parent or their path. A node's rows are the rows the node was counted over, read by the same
definition. Every read is bounded and says so: a table past the cap is read as an evenly spaced sample, a cell is cut at
the read, a graph keeps its heaviest edges, a tree its largest branches to a fixed depth, non-finite numbers are left
out and counted, the deadline cuts a read and stops the work on it, cold builds take a slot or are refused, one cold
answer is built once, and an answer larger than the cache's budget is not kept. A column a request names is looked up
in the schema before anything is read.
"""

from __future__ import annotations

import asyncio
import json
import threading
import time
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any

import lance
import pyarrow as pa
import pytest
from fastapi.testclient import TestClient
from lance._arrow.bf16 import bfloat16_array

from tests.arrow_answer import meta, read_parts, read_table
from tests.media_catalog import namespace_client, write_table
from viewer.api.v1.endpoints import derived_views as doors
from viewer.core.config import ViewerSettings, get_viewer_settings
from viewer.main import create_viewer_app
from viewer.services import derived_views
from viewer.services.derived_views import AtlasSpec, Budget
from viewer.services.plain_rows import ColumnView
from workbench.build_slots import CallerGone
from workbench.lancekit.answers import AnswerKey, Answers


BASE = "/api/datasets/archive~field/tables"


def _points() -> pa.Table:
    """Ten rows on a line, in two kinds, the kind a dictionary of its names as a published label's class is; their
    vectors lie in two clusters along the first axis."""
    vectors = [[10.0 + i * 0.1, 0.2 * (i % 2), 0.0] if i < 5 else [-10.0 - i * 0.1, 0.2 * (i % 2), 0.0] for i in range(10)]
    return pa.table(
        {
            "name": [f"p{i}" for i in range(10)],
            "kind": pa.array(["a"] * 5 + ["b"] * 5).dictionary_encode().cast(pa.dictionary(pa.int32(), pa.string())),
            "east": pa.array([float(i * 1000) for i in range(10)]),
            "north": pa.array([float(-i) for i in range(10)]),
            "heat": pa.array([None, *[float(i) for i in range(1, 30, 3)]][:10]),
            "embedding": pa.FixedSizeListArray.from_arrays(pa.array([v for row in vectors for v in row], pa.float32()), 3),
        }
    )


def _packed() -> pa.Table:
    """The same two clusters stored smaller: their vectors as ``bfloat16``, their kind as a boolean in a byte; and each
    row's own number and the row it points to, which is the next, one a dictionary of the numbers."""
    halves = bfloat16_array([v for row in _points()["embedding"].to_pylist() for v in row])
    return pa.table(
        {
            "embedding": pa.FixedSizeListArray.from_arrays(halves, 3),
            "near": pa.ExtensionArray.from_storage(pa.bool8(), pa.array([1] * 5 + [0] * 5, pa.int8())),
            "id": pa.array(range(10), pa.int64()).dictionary_encode(),
            "next": pa.array([*range(1, 10), None], pa.int64()),
        }
    )


def _far() -> pa.Table:
    """Two rows, one the other's child, of whole numbers past 2^53, half floats and moments a nanosecond apart."""
    return pa.table(
        {
            "id": [1, 2],
            "parent": pa.array([None, 1], pa.int64()),
            "at": pa.array([2**60 + 1, 2**61], pa.int64()),
            "half": pa.array([0.5, 1.5], pa.float16()),
            "when": pa.array([1_700_000_000_000_000_001, 1_700_000_000_000_000_000], pa.timestamp("ns")),
        }
    )


def _links() -> pa.Table:
    """An edge table: a heavy pair, a light pair, a self-loop, a row with no target and a sink no row starts from."""
    return pa.table(
        {
            "src": ["ada", "ada", "ada", "bo", "cy", "dee", "eve"],
            "dst": ["bo", "bo", "cy", "bo", None, "zed", "ada"],
            "rel": ["knows", "knows", "met", "self", "lost", "met", "knows"],
            "w": [5.0, 5.0, 1.0, 1.0, 1.0, 0.5, 0.25],
        }
    )


def _org() -> pa.Table:
    """A parent tree with an orphan (its parent is no row) and a two-node cycle no root reaches; and a path per row."""
    return pa.table(
        {
            "id": pa.array([1, 2, 3, 4, 5, 6, 7], pa.int64()),
            "parent": pa.array([None, 1, 1, 2, 99, 7, 6], pa.int64()),
            "title": ["root", "left", "right", "leaf", "orphan", "loop-a", "loop-b"],
            "path": ["a/b/c", "a/b/d", "a/e", "a/e", "f", None, "f/g"],
            "n": pa.array([1, 2, 3, 4, 5, 6, 7], pa.int64()),
        }
    )


def _odd() -> pa.Table:
    """Non-finite numbers where a weight, a size and a position are read, a row with no vector, and an integer and a text id
    that read alike."""
    nan, inf = float("nan"), float("inf")
    return pa.table(
        {
            "src": ["a", "b", "c", "a"],
            "dst": ["b", "c", "a", "c"],
            "w": [1.0, nan, 2.0, inf],
            "path": ["x/y", "x/z", "q", "x/y"],
            "size": [1.0, inf, 2.0, 3.0],
            "east": [1.0, nan, 3.0, -inf],
            "north": [1.0, 2.0, 3.0, 4.0],
            "far": [-1e308, 1e308, 0.0, 1e308],
            "spot": pa.array([[0.0, 1.0], None, [nan, 1.0], [1.0, 0.0]], pa.list_(pa.float32(), 2)),
            "num": pa.array([1, 2, 3, 1], pa.int64()),
            "text": ["1", "2", "3", "9"],
        }
    )


#: Paths a person writes: a leading, a trailing and a doubled separator, levels that are empty, letters past ASCII.
PATHS = ["/usr/lib/x", "/usr/lib/y", "/usr/bin/z", "a//b", "a/b/", "//", "å/ä/ö", "å/ä", "/usr/lib/x"]


@pytest.fixture
def make_client(tmp_path: Path) -> Iterator[Callable[..., TestClient]]:
    archive = tmp_path / "archive"
    tables = {
        "points": _points(),
        "packed": _packed(),
        "far": _far(),
        "links": _links(),
        "org": _org(),
        "odd": _odd(),
        "paths": pa.table({"path": PATHS}),
        "empty": pa.schema([("a", pa.float64()), ("b", pa.float64()), ("s", pa.string()), ("t", pa.string())]).empty_table(),
        "times": pa.table({"t": pa.array([1, 2], pa.time32("s")), "d": pa.array([1, 2], pa.duration("s")), "s": ["a", "b"]}),
    }
    for name, data in tables.items():
        write_table(archive, ["field", name], data)
    opened: list[TestClient] = []

    def make(**extra: object) -> TestClient:
        settings = ViewerSettings.model_validate(
            {"WORKBENCH_SOURCES": [{"kind": "namespace", "name": "archive", "impl": "dir", "properties": {"root": str(archive)}}], **extra}
        )
        app = create_viewer_app(settings)
        app.dependency_overrides[get_viewer_settings] = lambda: settings
        client = TestClient(app)
        client.__enter__()
        opened.append(client)
        return client

    yield make
    for client in opened:
        client.__exit__(None, None, None)


@pytest.fixture
def client(make_client: Callable[..., TestClient]) -> TestClient:
    return make_client()


def _stream(body: bytes) -> pa.Table:
    with pa.ipc.open_stream(body) as reader:
        return reader.read_all()


def _graph(response: Any) -> dict[str, Any]:
    """A derived graph's Arrow answer as its nodes, its edges and what the read saw."""
    assert response.status_code == 200, response.text
    parts = read_parts(response)
    return {"nodes": parts["nodes"].to_pylist(), "edges": parts["edges"].to_pylist(), "diagnostics": meta(parts["nodes"], "diagnostics")}


def _rows(response: Any) -> dict[str, Any]:
    """A node's page of rows as what it is cut from and its rows."""
    answer = read_table(response)
    return {**meta(answer, "page"), "rows": answer.to_pylist()}


def _nodes(tree: dict[str, Any]) -> list[dict[str, Any]]:
    found: list[dict[str, Any]] = []
    stack = [tree]
    while stack:
        node = stack.pop()
        found.append(node)
        children = node.get("children")
        if isinstance(children, list):
            stack.extend(children)
    return found


def test_an_atlas_places_each_row_by_the_columns_picked_and_says_what_it_sampled(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    picks = {"x": "east", "y": "north", "color": "kind", "label": "name"}
    whole = _stream(client.get(f"{BASE}/points/atlas", params=picks).content)
    monkeypatch.setattr(derived_views, "ATLAS_POINTS", 4)
    sampled = _stream(client.get(f"{BASE}/points/atlas", params={**picks, "label": "kind"}).content)
    monkeypatch.setattr(derived_views, "CATEGORY_LIKE", 2)
    heat = _stream(client.get(f"{BASE}/points/atlas", params={"x": "east", "y": "north", "color": "heat"}).content)

    assert (whole.column("x").to_pylist()[0], whole.column("x").to_pylist()[-1], whole.column("y").to_pylist()[0]) == (-1.0, 1.0, 1.0)
    assert whole.column("rowid").to_pylist() == list(range(10))
    assert (whole.column("color").to_pylist()[4:6], whole.column("label").to_pylist()[2]) == (["a", "b"], "p2")
    assert {k.decode(): v.decode() for k, v in (whole.schema.metadata or {}).items()} == {
        "count": "10",
        "total": "10",
        "read": "10",
        "dropped": "0",
        "sampled": "false",
        "method": "columns",
        "color_kind": "category",
    }
    assert (sampled.column("rowid").to_pylist(), (sampled.schema.metadata or {})[b"sampled"]) == ([0, 2, 5, 7], b"true")
    # A numeric colour's missing value is no value, never a 0.
    assert [str(v) for v in heat.column("color").to_pylist()[:2]] == ["nan", "4.0"]


def test_a_vector_column_is_projected_onto_its_principal_components_the_same_way_every_time(client: TestClient) -> None:
    first = client.get(f"{BASE}/points/atlas", params={"vector": "embedding", "color": "kind"})
    again = client.get(f"{BASE}/points/atlas", params={"vector": "embedding", "color": "kind"})
    points = _stream(first.content)
    xs = points.column("x").to_pylist()
    meta = points.schema.metadata or {}

    assert (first.status_code, first.content == again.content) == (200, True)
    assert (meta[b"method"], float(meta[b"variance"]) > 0.99) == (b"pca", True)
    # The two clusters fall on either side of the first component, each kind on its own side.
    assert {k: {x > 0 for x, kind in zip(xs, points.column("color").to_pylist(), strict=True) if kind == k} for k in ("a", "b")} in (
        {"a": {True}, "b": {False}},
        {"a": {False}, "b": {True}},
    )


def test_columns_stored_smaller_than_they_are_place_colour_and_link_as_their_values_do(client: TestClient) -> None:
    drawn, packed = (
        _stream(client.get(f"{BASE}/{table}/atlas", params={"vector": "embedding", "color": colour}).content)
        for table, colour in (("points", "kind"), ("packed", "near"))
    )
    graph = _graph(client.get(f"{BASE}/packed/graph", params={"shape": "self", "source": "id", "target": "next"}))

    assert [round(x, 1) for x in packed.column("x").to_pylist()] == [round(x, 1) for x in drawn.column("x").to_pylist()]
    assert packed.column("color").to_pylist() == ["true"] * 5 + ["false"] * 5
    assert (len(graph["nodes"]), sorted((e["source"], e["target"]) for e in graph["edges"])[:2]) == (10, [("i:0", "i:1"), ("i:1", "i:2")])


def test_numbers_and_times_past_what_a_double_or_python_holds_are_drawn(client: TestClient) -> None:
    """Whole numbers past 2^53, as the time in nanoseconds is; half floats; and moments of a nanosecond."""
    atlas = client.get(f"{BASE}/far/atlas", params={"x": "at", "y": "id", "color": "half"})
    graph = client.get(f"{BASE}/far/graph", params={"shape": "self", "source": "id", "target": "parent", "weight": "at"})
    tree = client.get(f"{BASE}/far/tree", params={"shape": "parent", "node": "id", "parent": "parent", "label": "when", "size": "at"})

    assert [answer.status_code for answer in (atlas, graph, tree)] == [200] * 3, [answer.text[:300] for answer in (atlas, graph, tree)]
    assert _stream(atlas.content).column("color").to_pylist() == ["0.5", "1.5"]
    assert [edge["weight"] for edge in _graph(graph)["edges"]] == [float(2**61)]
    assert tree.json()["hierarchy"]["children"][0]["name"] == "2023-11-14 22:13:20.000000001"
    assert tree.json()["hierarchy"]["children"][0]["children"][0]["name"] == "2023-11-14 22:13:20"


def test_an_edge_table_is_a_graph_of_its_heaviest_edges_with_what_was_left_out(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(derived_views, "GRAPH_EDGES", 2)
    graph = _graph(client.get(f"{BASE}/links/graph", params={"shape": "edges", "source": "src", "target": "dst", "relation": "rel", "weight": "w"}))

    assert [(e["source"], e["target"], e["description"]) for e in graph["edges"]] == [("s:ada", "s:bo", "knows"), ("s:ada", "s:cy", "met")]
    assert sorted((n["id"], n["name"], n["mentions"], n["rows"]) for n in graph["nodes"]) == [
        ("s:ada", "ada", 11, 4),
        ("s:bo", "bo", 10, 3),
        ("s:cy", "cy", 1, 1),
    ]
    assert graph["diagnostics"] == {
        "extent": {"total": 7, "read": 7, "sampled": False, "cut": None},
        "nodes": 6,
        "edges": 5,
        "null_rows": 1,
        "dropped_weights": 0,
        "self_loops": 1,
        "unmatched_targets": 1,
        "mixed_types": False,
        "clipped_keys": 0,
        "cut_nodes": 3,
        "cut_edges": 3,
    }


def test_a_row_joining_a_node_to_itself_counts_once_toward_what_the_node_weighs(client: TestClient) -> None:
    picks = {"shape": "edges", "source": "src", "target": "dst"}
    drawn = {n["id"]: n for n in _graph(client.get(f"{BASE}/links/graph", params=picks))["nodes"]}
    weighed = {n["id"]: n for n in _graph(client.get(f"{BASE}/links/graph", params={**picks, "weight": "w"}))["nodes"]}

    assert {key: n["mentions"] for key, n in drawn.items()} == {key: n["rows"] for key, n in drawn.items()}
    assert weighed["s:bo"]["mentions"] == 11


def test_a_self_referencing_table_is_a_graph_of_its_rows_named_and_coloured_by_their_columns(client: TestClient) -> None:
    graph = _graph(client.get(f"{BASE}/org/graph", params={"shape": "self", "source": "id", "target": "parent", "label": "title", "group": "path"}))
    named = {n["id"]: (n["name"], n["type"]) for n in graph["nodes"]}

    assert (named["i:1"], named["i:4"], len(named)) == (("root", "a/b/c"), ("leaf", "a/e"), 7)
    assert sorted((e["source"], e["target"]) for e in graph["edges"]) == [("i:2", "i:1"), ("i:3", "i:1"), ("i:4", "i:2"), ("i:6", "i:7"), ("i:7", "i:6")]
    assert (graph["diagnostics"]["unmatched_targets"], graph["diagnostics"]["edges"], graph["diagnostics"]["null_rows"]) == (1, 5, 0)


def test_an_integer_and_a_text_id_that_read_alike_are_different_nodes_and_the_mix_is_flagged(client: TestClient) -> None:
    graph = _graph(client.get(f"{BASE}/odd/graph", params={"shape": "edges", "source": "num", "target": "text"}))

    assert sorted(n["id"] for n in graph["nodes"]) == ["i:1", "i:2", "i:3", "s:1", "s:2", "s:3", "s:9"]
    assert graph["diagnostics"]["mixed_types"] is True


def test_a_parent_tree_nests_its_rows_and_counts_its_orphans_and_cycles(client: TestClient) -> None:
    tree = client.get(f"{BASE}/org/tree", params={"shape": "parent", "node": "id", "parent": "parent", "label": "title", "size": "n"}).json()
    root = tree["hierarchy"]

    assert [(c["name"], json.loads(c["id"]), c["rows"]) for c in root["children"]] == [("root", {"id": "i:1"}, 4), ("orphan", {"id": "i:5"}, 1)]
    assert [(c["name"], c.get("value"), c["rows"]) for c in root["children"][0]["children"]] == [
        ("left", None, 2),
        ("right", 3.0, 1),
        ("root (itself)", 1.0, 1),
    ]
    assert tree["diagnostics"] == {
        "extent": {"total": 7, "read": 7, "sampled": False, "cut": None},
        "nodes": 7,
        "roots": 1,
        "orphans": 1,
        "cycles": 2,
        "null_rows": 0,
        "dropped_sizes": 0,
        "clipped": 0,
        "depth": 3,
        "cut_nodes": 0,
    }


def test_a_path_tree_skips_empty_levels_and_a_nodes_rows_are_the_rows_it_counted(client: TestClient) -> None:
    tree = client.get(f"{BASE}/paths/tree", params={"shape": "path", "node": "path", "separator": "/"}).json()
    nodes = [n for n in _nodes(tree["hierarchy"]) if "id" in n]
    listed = {
        n["id"]: _rows(client.get(f"{BASE}/paths/tree/rows", params={"shape": "path", "node": "path", "separator": "/", "key": n["id"], "limit": 200}))
        for n in nodes
    }

    def levels(key: str) -> tuple[str, ...]:
        return tuple(json.loads(key)["path"])

    assert sorted(levels(n["id"]) for n in nodes if not json.loads(n["id"]).get("alone")) == [
        ("a",),
        ("a", "b"),
        ("usr",),
        ("usr", "bin"),
        ("usr", "bin", "z"),
        ("usr", "lib"),
        ("usr", "lib", "x"),
        ("usr", "lib", "y"),
        ("å",),
        ("å", "ä"),
        ("å", "ä", "ö"),
    ]
    assert {key: (page["total"], len(page["rows"])) for key, page in listed.items()} == {n["id"]: (n["rows"], n["rows"]) for n in nodes}
    assert sorted(r["path"] for r in listed[json.dumps({"path": ["usr", "lib"]}, separators=(",", ":"))]["rows"]) == [
        "/usr/lib/x",
        "/usr/lib/x",
        "/usr/lib/y",
    ]
    assert (tree["hierarchy"]["rows"], tree["diagnostics"]["null_rows"]) == (8, 1)


def test_every_node_of_a_parent_tree_and_a_graph_lists_the_rows_it_counted_and_one_past_its_keys_is_thinned_evenly(
    client: TestClient, make_client: Callable[..., TestClient], monkeypatch: pytest.MonkeyPatch
) -> None:
    spec = {"shape": "parent", "node": "id", "parent": "parent"}
    edges = {"shape": "edges", "source": "src", "target": "dst", "weight": "w"}

    def drawn(reader: TestClient) -> tuple[dict[str, Any], dict[str, int], dict[str, int], dict[str, Any], dict[str, Any]]:
        tree = reader.get(f"{BASE}/org/tree", params=spec).json()
        trees = {n["id"]: n["rows"] for n in _nodes(tree["hierarchy"]) if "id" in n}
        tree_rows = {key: _rows(reader.get(f"{BASE}/org/tree/rows", params={**spec, "key": key}))["total"] for key in trees}
        graph = _graph(reader.get(f"{BASE}/links/graph", params=edges))
        graph_rows = {n["id"]: _rows(reader.get(f"{BASE}/links/graph/rows", params={**edges, "key": n["id"]})) for n in graph["nodes"]}
        return tree["diagnostics"]["extent"], trees, tree_rows, graph, graph_rows

    extent, trees, tree_rows, graph, graph_rows = drawn(client)
    # The tree's seven rows hold 40 bytes of typed keys (``i:1``, then ``i:2`` and ``i:1``, ...) and every second from the
    # first 22, so ``i:2``, a child of ``i:1``, is left out of it and of ``i:1``'s rows; the graph's seven hold 59 and
    # every third from the first 27 (``s:ada`` and ``s:bo``, ``s:bo`` twice, ``s:eve`` and ``s:ada``). Read by a pod that
    # keeps no answer.
    monkeypatch.setattr(derived_views, "KEY_BYTES", 27)
    cut_extent, cut_trees, cut_tree_rows, cut_graph, cut_graph_rows = drawn(make_client(WORKBENCH_ANSWER_BYTES=0))

    assert (tree_rows, len(trees), extent["cut"]) == (trees, 7, None)
    assert (cut_tree_rows, cut_extent["read"], cut_extent["cut"]) == (
        cut_trees,
        4,
        "a tree holds at most 27 bytes of ids and parents, so every 2nd row read was kept",
    )
    assert (cut_trees['{"id":"i:1"}'], '{"id":"i:2"}' in cut_trees) == (2, False)
    # Every node, one only ever pointed at ("zed", "bo" here) as much as one rows start from, is named by rows: its
    # count, its first row and its listing are the same rows.
    for drawn_graph, rows in ((graph, graph_rows), (cut_graph, cut_graph_rows)):
        listed = {n["id"]: (n["rows"], n["first"] in [r["_rowid"] for r in rows[n["id"]]["rows"]]) for n in drawn_graph["nodes"]}
        assert listed == {key: (page["total"], True) for key, page in rows.items()}
    assert sorted(r["dst"] for r in graph_rows["s:bo"]["rows"]) == ["bo", "bo", "bo"]
    assert (sorted(cut_graph_rows), cut_graph["diagnostics"]["extent"]["read"], cut_graph["diagnostics"]["extent"]["cut"]) == (
        ["s:ada", "s:bo", "s:eve"],
        3,
        "a graph holds at most 27 bytes of ids (from and to together), so every 3rd row read was kept",
    )


def test_a_non_finite_weight_size_or_position_is_left_out_counted_and_every_answer_is_strict_json(client: TestClient) -> None:
    graph = client.get(f"{BASE}/odd/graph", params={"shape": "edges", "source": "src", "target": "dst", "weight": "w"})
    tree = client.get(f"{BASE}/odd/tree", params={"shape": "path", "node": "path", "size": "size"})
    atlas = _stream(client.get(f"{BASE}/odd/atlas", params={"x": "east", "y": "north"}).content)
    far = _stream(client.get(f"{BASE}/odd/atlas", params={"x": "far", "y": "north"}).content)
    projected = client.get(f"{BASE}/odd/atlas", params={"vector": "spot"})

    assert (graph.status_code, tree.status_code) == (200, 200), (graph.text, tree.text)
    json.loads(tree.text, parse_constant=lambda name: pytest.fail(f"{name} in a JSON answer"))
    assert (_graph(graph)["diagnostics"]["dropped_weights"], len(_graph(graph)["edges"])) == (2, 2)
    assert (tree.json()["diagnostics"]["dropped_sizes"], tree.json()["hierarchy"]["rows"]) == (1, 3)
    assert ((atlas.schema.metadata or {})[b"dropped"], atlas.column("rowid").to_pylist()) == (b"2", [0, 2])
    assert projected.status_code == 200, projected.text
    placed = _stream(projected.content)
    assert ((placed.schema.metadata or {})[b"dropped"], placed.column("rowid").to_pylist()) == (b"2", [0, 3])
    # Positions near the largest float are scaled without overflowing their span.
    assert far.column("x").to_pylist() == [-1.0, 1.0, 0.0, 1.0]


def test_a_huge_cell_is_cut_at_the_read_a_deep_path_at_the_trees_depth_and_a_wide_ones_smallest_branches_summed_as_one(
    make_client: Callable[..., TestClient], tmp_path: Path
) -> None:
    archive = tmp_path / "archive"
    write_table(archive, ["field", "deep"], pa.table({"path": ["/".join(["a"] * 40_000)]}))
    # Forty branches of one row each, and a smallest branch, first by name, of three rows whose sizes Python's `sum` adds
    # to 0.6 (added one by one they make 0.6000000000000001). Beside forty again, three branches of one row whose sizes,
    # largest first, Python's `sum` adds to 1.0 (one by one, 0.9999999999999999).
    forty = [f"r/c{i:02d}" for i in range(derived_views.TREE_CHILDREN)]
    write_table(archive, ["field", "wide"], pa.table({"path": [*forty, "r/a/a", "r/a/b", "r/a/c"], "size": [1.0] * len(forty) + [0.1, 0.2, 0.3]}))
    write_table(archive, ["field", "wider"], pa.table({"path": [*forty, "r/d1", "r/d2", "r/d3"], "size": [1.0] * len(forty) + [0.7, 0.2, 0.1]}))
    write_table(
        archive, ["field", "long"], pa.table({"src": [f"{i:04d}" + "x" * 20_000 for i in range(50)], "dst": [f"{i:04d}" + "y" * 20_000 for i in range(50)]})
    )
    client = make_client()

    tree = client.get(f"{BASE}/deep/tree", params={"shape": "path", "node": "path"})
    graph = client.get(f"{BASE}/long/graph", params={"shape": "edges", "source": "src", "target": "dst"})
    branches = client.get(f"{BASE}/wide/tree", params={"shape": "path", "node": "path", "size": "size"}).json()
    singles = client.get(f"{BASE}/wider/tree", params={"shape": "path", "node": "path", "size": "size"}).json()

    assert (tree.status_code, tree.json()["diagnostics"]["depth"], tree.json()["diagnostics"]["clipped"]) == (200, derived_views.TREE_DEPTH, 1)
    assert len(tree.content) < 64 * 1024
    assert (graph.status_code, _graph(graph)["diagnostics"]["clipped_keys"]) == (200, 100)
    assert {len(n["id"]) for n in _graph(graph)["nodes"]} == {derived_views.KEY_CHARS + 2}
    more = branches["hierarchy"]["children"][0]["children"][-1]
    assert (more, branches["diagnostics"]["cut_nodes"]) == ({"name": "1 more", "value": 0.6, "rows": 3}, 4)
    assert singles["hierarchy"]["children"][0]["children"][-1] == {"name": "3 more", "value": 1.0, "rows": 3}


@pytest.mark.parametrize(
    ("table", "read", "picks", "status", "detail"),
    [
        pytest.param("points", "atlas", {"x": "east` OR 1=1 --", "y": "north"}, 400, "no column 'east` OR 1=1 --'", id="a-name-the-schema-lacks"),
        pytest.param("points", "atlas", {"x": "name", "y": "north"}, 400, "holds text values; the x position reads", id="text-as-a-position"),
        pytest.param("points", "atlas", {"x": "east", "y": "north", "vector": "embedding"}, 400, "not both", id="two-placements"),
        pytest.param("points", "atlas", {"x": "east", "y": "east"}, 400, "must be different columns", id="one-column-twice"),
        pytest.param("points", "atlas", {"vector": "east"}, 400, "holds float values; the position reads vector", id="a-number-as-a-vector"),
        pytest.param("links", "graph", {"shape": "edges", "source": "src", "target": "w"}, 400, "holds float values; the to reads", id="a-number-as-a-node"),
        pytest.param("links", "graph", {"shape": "self", "source": "src", "target": "src"}, 400, "must be different columns", id="an-id-pointing-at-itself"),
        pytest.param("org", "tree", {"shape": "parent", "node": "id"}, 400, "needs the column that names each row's parent", id="no-parent"),
        pytest.param("org", "tree/rows", {"shape": "path", "node": "path", "key": "not json"}, 400, "not a tree node's key", id="a-key-that-is-no-key"),
        pytest.param("org", "tree", {"shape": "path", "node": "x" * 257}, 422, "at most 256 characters", id="an-over-long-name"),
    ],
)
def test_a_pick_the_table_cannot_answer_is_refused_by_name_before_anything_is_read(
    client: TestClient, monkeypatch: pytest.MonkeyPatch, table: str, read: str, picks: dict[str, str], status: int, detail: str
) -> None:
    reads: list[list[int]] = []
    monkeypatch.setattr(derived_views, "_take", lambda ds, positions, projection: reads.append(positions) or ds.take(positions, columns=projection))

    refused = client.get(f"{BASE}/{table}/{read}", params=picks)

    assert (refused.status_code, detail in refused.text, reads) == (status, True, []), refused.text


def test_an_empty_table_is_drawn_empty(client: TestClient) -> None:
    graph = client.get(f"{BASE}/empty/graph", params={"shape": "edges", "source": "s", "target": "t"})
    atlas = client.get(f"{BASE}/empty/atlas", params={"x": "a", "y": "b"})
    tree = client.get(f"{BASE}/empty/tree", params={"shape": "path", "node": "s", "size": "a"})

    assert (graph.status_code, _graph(graph)["nodes"], atlas.status_code, _stream(atlas.content).num_rows) == (200, [], 200, 0)
    assert (tree.status_code, tree.json()["hierarchy"]["rows"]) == (200, 0)


def test_a_read_past_its_deadline_or_its_bytes_and_a_path_tree_past_its_levels_or_names_are_cut_and_say_so_and_work_past_it_stops(
    client: TestClient, make_client: Callable[..., TestClient], monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(derived_views, "FIRST_CHUNK_ROWS", 2)
    monkeypatch.setattr(derived_views, "READ_BYTES", 1)
    small = client.get(f"{BASE}/org/tree", params={"shape": "path", "node": "path"}).json()
    monkeypatch.setattr(derived_views, "READ_BYTES", 1 << 30)
    # The nine paths hold 21 levels, the first three 9 and the fourth two more: past ten, so the tree is made again from
    # every third row, 8 levels, from the first branch to the last.
    monkeypatch.setattr(derived_views, "PATH_LEVELS", 10)
    spec = {"shape": "path", "node": "path", "separator": "/"}
    levels = client.get(f"{BASE}/paths/tree", params=spec).json()
    counted = {n["id"]: n["rows"] for n in _nodes(levels["hierarchy"]) if "id" in n}
    listed = {key: _rows(client.get(f"{BASE}/paths/tree/rows", params={**spec, "key": key}))["total"] for key in counted}
    # The first three hold twelve bytes of distinct level names and the fourth two more, every third row 15 and every
    # fifth 7; read by a pod that keeps no answer.
    monkeypatch.setattr(derived_views, "PATH_LEVELS", 1000)
    monkeypatch.setattr(derived_views, "PATH_TEXT_BYTES", 12)
    named = make_client(WORKBENCH_ANSWER_BYTES=0).get(f"{BASE}/paths/tree", params=spec).json()

    now = [0.0]

    def slow(ds: lance.LanceDataset, positions: list[int], projection: dict[str, str]) -> pa.Table:
        now[0] += 0.9
        return ds.take(positions, columns=projection)

    # Each chunk takes 0.9 s on the read's own clock: the read may take two thirds of 2.4 s, so it stops after two.
    monkeypatch.setattr(derived_views, "clock", lambda: now[0])
    monkeypatch.setattr(derived_views, "_take", slow)
    monkeypatch.setattr(derived_views, "READ_BYTES", 1 << 30)
    monkeypatch.setattr(derived_views, "CHUNK_ROWS", 2)
    monkeypatch.setattr(derived_views, "DEADLINE_SECONDS", 2.4)
    cut = _graph(client.get(f"{BASE}/links/graph", params={"shape": "edges", "source": "src", "target": "dst"}))
    monkeypatch.setattr(derived_views, "clock", time.monotonic)
    monkeypatch.setattr(derived_views, "DEADLINE_SECONDS", 0.0)
    stopped = client.get(f"{BASE}/org/graph", params={"shape": "edges", "source": "id", "target": "parent"})

    assert (cut["diagnostics"]["extent"]["read"], cut["diagnostics"]["extent"]["cut"]) == (4, "the read stopped after 1.6 s")
    assert (stopped.status_code, "did not answer within 0 s" in stopped.text) == (503, True)
    assert (small["diagnostics"]["extent"]["read"], small["diagnostics"]["extent"]["cut"]) == (0, "the read stopped at 1 byte of values")
    extent = levels["diagnostics"]["extent"]
    assert (extent["read"], extent["sampled"], extent["cut"], levels["hierarchy"]["rows"]) == (
        3,
        True,
        "a tree holds at most 10 path parts (each level of each row's path is one), so every 3rd row read was kept",
        3,
    )
    assert ([n["name"] for n in levels["hierarchy"]["children"]], listed) == (["a", "usr", "å"], counted)
    assert (named["diagnostics"]["extent"]["read"], named["diagnostics"]["extent"]["cut"]) == (
        2,
        "a tree holds at most 12 bytes of different level names, so every 5th row read was kept",
    )


def test_cold_builds_take_a_slot_one_answer_is_built_once_and_one_past_the_budget_is_not_kept(
    make_client: Callable[..., TestClient], monkeypatch: pytest.MonkeyPatch
) -> None:
    builds: list[str] = []
    real = doors.build_atlas
    building, finish = threading.Event(), threading.Event()

    def counted(ds: lance.LanceDataset, columns: list[ColumnView], spec: AtlasSpec, *, within: Budget) -> bytes:
        builds.append("atlas")
        if not building.is_set():
            building.set()
            assert finish.wait(30)
        return real(ds, columns, spec, within=within)

    monkeypatch.setattr(doors, "build_atlas", counted)
    client = make_client(VIEWER_DERIVED_BUILDS=1)
    answers: list[int] = []
    callers = [
        threading.Thread(target=lambda: answers.append(client.get(f"{BASE}/points/atlas", params={"x": "east", "y": "north"}).status_code)) for _ in range(3)
    ]
    for caller in callers:
        caller.start()
    assert building.wait(30)
    busy = client.get(f"{BASE}/points/atlas", params={"x": "north", "y": "east"})
    finish.set()
    for caller in callers:
        caller.join()
    kept = client.get(f"{BASE}/points/atlas", params={"x": "east", "y": "north"}).status_code
    small = make_client(WORKBENCH_ANSWER_BYTES=64)
    unkept = [small.get(f"{BASE}/points/atlas", params={"x": "east", "y": "north"}).status_code for _ in range(2)]

    assert (answers, busy.status_code, busy.headers.get("retry-after"), kept) == ([200, 200, 200], 503, "5", 200)
    assert (unkept, builds) == ([200, 200], ["atlas", "atlas", "atlas"])


def test_the_last_caller_to_leave_stops_the_build_at_its_next_check(tmp_path: Path, client: TestClient) -> None:
    """The caller's side: a client that went away is no longer waited for, and the last one to go stops the build. The
    build's side: a read stops at its next chunk once it is stopped."""

    async def scenario() -> bool:
        answers = Answers(1 << 20)
        stopped: list[bool] = []

        def build(stop: threading.Event) -> bytes:
            stopped.append(stop.wait(5))
            return b""

        async def left() -> bool:
            return True

        with pytest.raises(CallerGone):
            await answers.get_or_build_async(AnswerKey(dataset="d", reads=(), request="view"), build, len, gone=left)
        while not stopped:
            await asyncio.sleep(0.01)
        return stopped[0]

    points = lance.dataset(namespace_client=namespace_client(tmp_path / "archive"), table_id=["field", "points"])

    assert asyncio.run(scenario()) is True
    with pytest.raises(derived_views.Abandoned):
        derived_views.read_spread(points, {"e": "`east`"}, 10, within=derived_views.Budget(time.monotonic() + 5, cancelled=_set()))


def _set() -> threading.Event:
    event = threading.Event()
    event.set()
    return event


def test_a_new_version_of_the_table_is_drawn_afresh_and_the_profile_suggests_from_a_sample(client: TestClient, tmp_path: Path) -> None:
    picks = {"x": "east", "y": "north"}
    before = _stream(client.get(f"{BASE}/points/atlas", params=picks).content).num_rows
    lance.write_dataset(_points().slice(0, 2), namespace_client=namespace_client(tmp_path / "archive"), table_id=["field", "points"], mode="append")
    after = _stream(client.get(f"{BASE}/points/atlas", params=picks).content).num_rows
    profile = client.get(f"{BASE}/org/profile").json()
    times = {c["name"]: c["distinct"] for c in client.get(f"{BASE}/times/profile").json()["columns"]}
    by_name = {c["name"]: c for c in profile["columns"]}

    assert (before, after) == (10, 12)
    assert (by_name["path"]["separator"], round(by_name["path"]["separated"], 3), by_name["parent"]["refers_to"]) == ("/", 0.833, {"id": 0.8, "n": 0.8})
    assert (by_name["title"]["distinct"], by_name["parent"]["nulls"], by_name["path"]["examples"]) == (7, 1, ["a/b/c", "a/b/d", "a/e"])
    # A time or a duration feeds no role: the profile names it and reads none of it.
    assert times == {"t": None, "d": None, "s": 2}
