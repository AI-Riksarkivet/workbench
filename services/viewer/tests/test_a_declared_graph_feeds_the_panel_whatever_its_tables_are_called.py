"""A dataset's description states its graph (its node types and the relationships between them), and the graph's doors read
that, whatever the tables and columns are called.

Driven through the real viewer app over HTTP on tables in a lance-namespace directory catalog declared as the lakehouse
(`tests/harbour.py`: a harbour's letters).
"""

from __future__ import annotations

import copy
import json
from collections.abc import Callable
from pathlib import Path
from typing import Any

import httpx
import lance
import pyarrow as pa
import pytest
from fastapi.testclient import TestClient
from lance import blob_array, blob_field
from lance_namespace import DescribeTableRequest

from tests.arrow_answer import meta, read_parts, read_table
from tests.harbour import DATASET, GRAPH, STAMP, TABLES
from tests.media_catalog import lakehouse_dir, namespace_client, write_table
from viewer.core.config import ViewerSettings
from viewer.main import create_viewer_app


def _ask(client: TestClient, door: str, **params: object) -> httpx.Response:
    answer = client.get(f"/api/graph/{door}", params={"dataset": DATASET, **{name: str(value) for name, value in params.items()}})
    assert answer.status_code == 200, answer.text
    return answer


def _rows(answer: httpx.Response) -> dict[str, list[dict[str, Any]]]:
    return {name: part.to_pylist() for name, part in read_parts(answer).items()}


def _letters(client: TestClient, *ids: str) -> tuple[list[str], int, str | None]:
    """The letters the nodes ``ids`` are found in, how many passages name them, and why not every one was found."""
    answer = read_table(client.post("/api/graph/rows", params={"dataset": DATASET}, json={"entity_ids": list(ids)}))
    rows = read_table(client.post("/api/atlas/chunks", params={"dataset": DATASET}, json={"rowids": answer.column("_rowid").to_pylist()}))
    cut = (answer.schema.metadata or {}).get(b"cut")
    return rows.column("letter").to_pylist(), meta(answer, "passages"), None if cut is None else cut.decode()


def test_every_node_type_is_drawn_and_two_with_the_same_key_are_two_nodes(harbour: Callable[..., TestClient]) -> None:
    client = harbour()

    drawn = _rows(_ask(client, "subgraph"))

    assert sorted((n["id"], n["name"], n["type"], n["mentions"], n["videos"]) for n in drawn["nodes"]) == [
        ("Ort:1", "Hamnen", "Ort", 0, 0),
        ("Ort:2", "Tinget", "Ort", 0, 0),
        # Named in two letters of one volume; its type is what its row says, and one whose row says none has none.
        ("Person:1", "Ada", "CAPTAIN", 2, 1),
        ("Person:2", "Bo", "SAILOR", 1, 1),
        ("Person:3", "Cid", "OTHER", 0, 0),
    ]
    assert sorted((e["source"], e["target"], e["type"], e["description"], e["weight"]) for e in drawn["edges"]) == [
        ("Person:1", "Ort:1", "SAILED_TO", "well\nbadly", 3.0),
        ("Person:2", "Ort:2", "SAILED_TO", "", 1.0),
        ("Person:2", "Person:1", "SERVES", "", 1.0),
        ("Person:3", "Person:1", "SERVES", "", 1.0),
    ]
    # A voyage by a person nobody holds is one of the relationships, and joins nothing.
    assert _ask(client, "status").json() == {"built": True, "entities": 5, "relations": 8, "mentions": 3, "videos": 2, "cut": None}


def test_a_node_of_many_says_how_many_of_each_it_leaves_out(harbour: Callable[..., TestClient]) -> None:
    many = range(1, 51)
    tables = {
        # Each of the others serves the first, and is named in one letter with it, of the fifty it is named in.
        "people": pa.table({"no": many, "full name": [f"P{n}" for n in many], "it's": ["SAILOR"] * 50, "serves": [None, *[1] * 49]}),
        "letters": pa.table({"volume": [f"v{n}" for n in many], "letter": [f"l{n:02}" for n in many], "text": ["…"] * 50, "x": [0.0] * 50, "y": [0.0] * 50}),
        "named in": pa.table({"person": [*[1] * 50, *range(2, 51)], "in": [*[f"l{n:02}" for n in many], *["l01"] * 49]}),
    }

    parts = read_parts(_ask(harbour(tables=tables), "entity", id="Person:1"))

    # Its thirty neighbours each way, one of them the place it sailed to.
    assert {name: (rows.num_rows, meta(rows, "more")) for name, rows in parts.items() if name != "entity"} == {
        "passages": (40, 10),
        "neighbors": (31, 19),
        "cooccur": (12, 37),
    }


def test_of_what_many_relationships_between_two_nodes_say_the_first_few_are_answered(harbour: Callable[..., TestClient]) -> None:
    said = [f"voyage {n}" for n in range(20)]
    client = harbour(tables={"voyages": pa.table({"who": [1] * 20, "to where": [1] * 20, "went": said})})

    (edge,) = (e for e in _rows(_ask(client, "subgraph"))["edges"] if e["target"] == "Ort:1")
    (neighbour,) = (n for n in _rows(_ask(client, "entity", id="Person:1"))["neighbors"] if n["entity_id"] == "Ort:1")

    # One more than a line's card shows, and than a node's detail does, by which each can say there are more.
    assert (edge["description"].splitlines(), edge["weight"]) == (said[:4], 20.0)
    assert neighbour["description"].splitlines() == said[:11]


def test_a_node_answers_its_passages_neighbours_of_every_type_and_who_shares_a_passage(harbour: Callable[..., TestClient]) -> None:
    person = _rows(_ask(harbour(), "entity", id="Person:1"))

    assert person["entity"] == [{"entity_id": "Person:1", "name": "Ada", "entity_type": "CAPTAIN", "mention_count": 2}]
    assert person["passages"] == [
        {"passage_id": "Letter:a", "doc_id": "v1", "title": "v1", "start": None, "end": None, "text": "Ada sails."},
        {"passage_id": "Letter:b", "doc_id": "v1", "title": "v1", "start": None, "end": None, "text": "Ada and Bo."},
    ]
    # The kinds of the relationships between the two and what those that say anything say, each once and on a line of its own.
    assert [(n["entity_id"], n["direction"], n["relation"], n["description"]) for n in person["neighbors"]] == [
        ("Ort:1", "out", "SAILED_TO", "well\nbadly"),
        ("Person:2", "in", "SERVES", ""),
        ("Person:3", "in", "SERVES", ""),
    ]
    assert person["cooccur"] == [{"entity_id": "Person:2", "name": "Bo", "shared": 1}]


def test_a_graph_grows_and_joins_two_nodes_across_its_types(harbour: Callable[..., TestClient]) -> None:
    client = harbour()

    grown = client.post("/api/graph/neighbours", params={"dataset": DATASET}, json={"entity_id": "Ort:1", "shown": ["Person:3"]})
    joined = _rows(_ask(client, "paths", **{"from": "Ort:2", "to": "Ort:1"}))

    assert [n["id"] for n in _rows(grown)["nodes"]] == ["Person:1"]
    assert {(e["source"], e["target"]) for e in _rows(grown)["edges"]} == {("Person:1", "Ort:1"), ("Person:3", "Person:1")}
    assert [step["id"] for step in joined["paths"]] == ["Ort:2", "Person:2", "Person:1", "Ort:1"]


def test_a_key_alone_names_the_one_node_that_holds_it_and_none_where_two_types_do(harbour: Callable[..., TestClient]) -> None:
    client = harbour()

    assert [e["entity_id"] for e in _rows(_ask(client, "entity", id="3"))["entity"]] == ["Person:3"]
    # `1` is a person and a place, `Ort:3` neither's, and a key no column of numbers could hold is nobody's.
    why = {nobody: _ask(client, "entity", id=nobody) for nobody in ("1", "Ort:3", "Person:01", "Person:--1", "Person:1 OR true", "9" * 400)}
    assert [_rows(answer)["entity"] for answer in why.values()] == [[]] * len(why)
    assert {nobody: meta(read_parts(answer)["entity"], "why") for nobody, answer in why.items()} == {
        "1": "“1” is the key of more than one node, Person:1 and Ort:1, and does not say which",
        **{nobody: f"the graph holds no node “{nobody}”" for nobody in why if nobody != "1"},
    }


def test_the_rows_a_node_is_found_in_are_the_items_its_passages_are(harbour: Callable[..., TestClient]) -> None:
    # Two letters that say the same are told apart by their keys, the items' own table being the passages'.
    client = harbour(tables={"letters": TABLES["letters"].set_column(2, "text", [["Ada sails.", "Ada sails.", "Nobody."]])})

    assert _letters(client, "Person:1", "Person:2") == (["a", "b"], 2, None)
    assert _letters(client, "Person:2") == (["b"], 1, None)
    assert _letters(client, "Ort:1") == ([], 0, None)


def test_a_graph_without_passages_answers_its_nodes_and_finds_them_in_no_row(harbour: Callable[..., TestClient]) -> None:
    client = harbour({"nodes": GRAPH["nodes"][:2], "relationships": GRAPH["relationships"][:2]})

    person = _rows(_ask(client, "entity", id="Person:1"))

    assert ([e["name"] for e in person["entity"]], person["passages"], person["cooccur"]) == (["Ada"], [], [])
    assert _letters(client, "Person:1") == ([], 0, None)


#: What was said, kept in a table of its own beside the letters, and who is named in it.
SAID = {"said": pa.table({"no": [1, 2], "of": ["v1", "v1"], "says": ["Ada sails.", "Ada and Bo."]}), "said of": pa.table({"person": [1, 1], "no": [1, 2]})}


def _said(label: str) -> dict[str, Any]:
    return {"label": label, "table": "said", "key": "no", "passage": {"document": "of", "text": "says"}}


def _said_of(label: str) -> dict[str, Any]:
    return {"type": f"IN_{label}", "table": "said of", "source": "Person", "target": label, "source_key": "person", "target_key": "no"}


def test_two_passages_with_one_key_are_two_passages(harbour: Callable[..., TestClient]) -> None:
    graph = {"nodes": [GRAPH["nodes"][0], _said("Line"), _said("Note")], "relationships": [_said_of("Line"), _said_of("Note")]}

    person = _rows(_ask(harbour(graph, tables=SAID), "entity", id="Person:1"))

    assert [passage["passage_id"] for passage in person["passages"]] == ["Line:1", "Line:2", "Note:1", "Note:2"]


@pytest.mark.parametrize(
    ("volumes", "documents"),
    [
        pytest.param(["1", "1", "2"], pa.array(["1", "1"]).dictionary_encode(), id="text in a dictionary"),
        pytest.param(["1", "1", "2"], [1, 1], id="a number, the letters' a text"),
        pytest.param([1, 1, 2], ["1", "1"], id="a text, the letters' a number"),
    ],
)
def test_a_passage_is_found_among_the_items_however_its_table_keeps_their_document(
    harbour: Callable[..., TestClient], volumes: list[object], documents: pa.Array | list[object]
) -> None:
    tables = {**SAID, "letters": TABLES["letters"].set_column(0, "volume", [volumes]), "said": SAID["said"].set_column(1, "of", [documents])}
    client = harbour({"nodes": [GRAPH["nodes"][0], _said("Line")], "relationships": [_said_of("Line")]}, tables=tables)

    passages = _rows(_ask(client, "entity", id="Person:1"))["passages"]

    assert [(str(passage["doc_id"]), passage["text"]) for passage in passages] == [("1", "Ada sails."), ("1", "Ada and Bo.")]
    assert _letters(client, "Person:1") == (["a", "b"], 2, None)


@pytest.mark.parametrize(
    ("letters", "described", "why"),
    [
        pytest.param(
            TABLES["letters"].drop_columns(["volume"]),
            {"identity": {"key_fields": ["letter"]}},
            "no row of the dataset holds the words of 2 of the 2 passages",
            id="items that are each a document of their own",
        ),
        pytest.param(
            TABLES["letters"],
            {"display": {"body": "x"}},
            "the dataset names no text of its rows a passage could be found by",
            id="a number for an item's words",
        ),
    ],
)
def test_passages_nothing_of_an_item_tells_are_said_to_be_found_nowhere(
    harbour: Callable[..., TestClient], letters: pa.Table, described: dict[str, Any], why: str
) -> None:
    graph = {"nodes": [GRAPH["nodes"][0], _said("Line")], "relationships": [_said_of("Line")]}

    assert _letters(harbour(graph, tables={**SAID, "letters": letters}, more=described), "Person:1") == ([], 2, why)


def test_a_page_opened_before_its_items_named_their_documents_is_told_why_a_passage_is_found_nowhere(
    harbour: Callable[..., TestClient], tmp_path: Path
) -> None:
    graph = {"nodes": [GRAPH["nodes"][0], _said("Line")], "relationships": [_said_of("Line")]}
    client = harbour(None, tables={**SAID, "letters": TABLES["letters"].drop_columns(["volume"])})
    letters = lance.dataset(namespace_client(tmp_path).describe_table(DescribeTableRequest(id=["wh", "harbour", "letters"])).location)
    tables = client.get(f"/api/datasets/{DATASET}").json()["tables"]
    opened = [f"{name}@{table['version']}@{table['committed_at']}" for name, table in tables.items()]
    letters.add_columns({"volume": "'v1'"})
    letters.update_schema_metadata({"lance_media.descriptor": json.dumps({**STAMP, "graph": graph})})
    client.get(f"/api/datasets/{DATASET}", params={"latest": "true"})

    answer = client.post("/api/graph/rows", params={"dataset": DATASET, "at": opened}, json={"entity_ids": ["Person:1"]})

    assert (answer.status_code, read_table(answer).num_rows, (read_table(answer).schema.metadata or {}).get(b"cut", b"").decode()) == (
        200,
        0,
        "the dataset's rows name no document a passage could be looked for in",
    )


def test_one_relationship_between_several_pairs_is_read_from_each_pairs_own_table(harbour: Callable[..., TestClient]) -> None:
    client = harbour(_changed(("relationships", 1, "type"), "SAILED_TO"))

    drawn = _rows(_ask(client, "subgraph"))

    assert {(e["source"], e["target"], e["type"]) for e in drawn["edges"]} == {
        ("Person:1", "Ort:1", "SAILED_TO"),
        ("Person:2", "Ort:2", "SAILED_TO"),
        ("Person:2", "Person:1", "SAILED_TO"),
        ("Person:3", "Person:1", "SAILED_TO"),
    }


def _facts(client: TestClient) -> dict[str, Any]:
    return client.get(f"/api/datasets/{DATASET}").json()


def test_a_graph_missing_a_table_is_not_built_and_the_rest_of_the_description_stands(harbour: Callable[..., TestClient]) -> None:
    client = harbour(without=("voyages",))

    assert (_facts(client)["stamped"], _facts(client)["problem"], _facts(client)["capabilities"]) == (True, None, [])
    assert _ask(client, "status").json()["built"] is False


def _changed(path: tuple[str | int, ...], value: object) -> dict[str, Any]:
    graph = copy.deepcopy(GRAPH)
    held: Any = graph
    for step in path[:-1]:
        held = held[step]
    held[path[-1]] = value
    return graph


@pytest.mark.parametrize(
    ("graph", "why"),
    [
        pytest.param(
            _changed(("relationships", 2, "target_key"), "person"),
            "graph: named in.person is int64, not text as letters.letter, the key of 'Letter' it names",
            id="endpoint-of-another-type",
        ),
        pytest.param(_changed(("nodes", 1, "name"), "title"), "graph: places.title missing", id="missing-column"),
        pytest.param(_changed(("nodes", 1, "label"), "person"), "graph: node type 'person' is declared twice", id="one-label-twice"),
        pytest.param(
            _changed(("relationships", 0, "target"), "Harbour"),
            "graph: relationship 'SAILED_TO' names the node type 'Harbour', which the graph does not declare",
            id="undeclared-node-type",
        ),
        pytest.param(
            _changed(("nodes", 2, "passage", "text"), "x"),
            "graph: letters.x, the text of 'Letter', is double, not text",
            id="a-column-that-holds-something-else",
        ),
        pytest.param({"nodes": GRAPH["nodes"][2:]}, "graph: every node type is a passage, so nothing of it is drawn", id="nothing-drawn"),
        pytest.param(_changed(("nodes", 0, "label"), "Person) RETURN 1 //"), "graph.nodes.0.label", id="a-label-that-is-no-word"),
    ],
)
def test_a_graph_its_tables_contradict_is_refused_by_name(harbour: Callable[..., TestClient], graph: dict[str, Any], why: str) -> None:
    facts = _facts(harbour(graph))

    assert (facts["stamped"], why in (facts["problem"] or "")) == (False, True), facts["problem"]


def test_a_row_naming_no_node_of_its_own_is_left_out_and_the_first_of_two_alike_is_kept(harbour: Callable[..., TestClient]) -> None:
    places = pa.table({"no": [1, 1, None], "called": ["Hamnen", "Again", "Nowhere"]})

    drawn = _rows(_ask(harbour(tables={"places": places}), "subgraph"))

    assert sorted(n["name"] for n in drawn["nodes"] if n["id"].startswith("Ort:")) == ["Hamnen"]


def test_the_schema_names_each_table_by_what_it_is_in_the_graph_and_how_they_connect(harbour: Callable[..., TestClient]) -> None:
    schema = harbour().get(f"/api/datasets/{DATASET}/schema").json()

    roles = {(t["name"], r["role"], r["name"]) for t in schema["tables"] for r in t["roles"] if r["role"] != "items"}
    assert roles == {
        ("people", "entities", "Person"),
        ("people", "relationships", "SERVES"),
        ("places", "entities", "Ort"),
        ("voyages", "relationships", "SAILED_TO"),
        ("letters", "passages", "Letter"),
        ("named in", "mentions", "NAMED_IN"),
    }
    assert {(c["table"], *c["columns"], c["references"], *c["referenced_columns"]) for c in schema["connections"] if c["link"] == "graph"} == {
        ("voyages", "who", "people", "no"),
        ("voyages", "to where", "places", "no"),
        ("named in", "person", "people", "no"),
        ("named in", "in", "letters", "letter"),
    }


def test_a_graph_that_joins_the_items_to_their_documents_draws_the_one_wire_there_is(harbour: Callable[..., TestClient]) -> None:
    of_volumes = pa.schema([pa.field("volume", pa.string()), blob_field("scan")])
    volumes = pa.table({"volume": ["v1", "v2"], "scan": blob_array([b"1", b"2"])}, schema=of_volumes)
    binds = {"type": "BINDS", "table": "letters", "source": "Volume", "target": "Letter", "source_key": "volume", "target_key": "letter"}
    graph = {"nodes": [{"label": "Volume", "table": "volumes", "key": "volume"}, GRAPH["nodes"][2]], "relationships": [binds, {**binds, "type": "HOLDS"}]}
    client = harbour(graph, tables={"volumes": volumes}, more={"document": {"table": "volumes", "media_blob": "scan"}})

    wires = client.get(f"/api/datasets/{DATASET}/schema").json()["connections"]

    assert [(c["table"], c["columns"], c["references"], c["link"]) for c in wires] == [("letters", ["volume"], "volumes", "document")]


def test_the_tables_own_names_offer_a_graph_a_person_is_asked_to_confirm(tmp_path: Path) -> None:
    authors = pa.table({"author_id": ["a"], "name": ["Ada"]})
    papers = pa.table({"paper_id": ["p"], "title": ["On ships"], "kind": ["LETTER"]})
    wrote = pa.table({"author_id": ["a"], "paper_id": ["p"]})
    for name, table in {"authors": authors, "papers": papers, "wrote": wrote}.items():
        write_table(tmp_path, ["wh", "harbour", name], table)
    with TestClient(create_viewer_app(ViewerSettings.model_validate(lakehouse_dir(tmp_path)))) as client:
        graph = client.get(f"/api/datasets/{DATASET}/descriptor/suggestion").json()["graph"]

    assert (graph["state"], graph["value"], len(graph["candidates"])) == ("asked", None, 1)
    offered = {k: [{n: v for n, v in one.items() if v is not None} for one in graph["candidates"][0][k]] for k in ("nodes", "relationships")}
    assert offered == {
        "nodes": [
            {"label": "Author", "table": "authors", "key": "author_id", "name": "name"},
            {"label": "Paper", "table": "papers", "key": "paper_id", "name": "title", "type": "kind"},
        ],
        "relationships": [{"type": "WROTE", "table": "wrote", "source": "Author", "target": "Paper", "source_key": "author_id", "target_key": "paper_id"}],
    }
