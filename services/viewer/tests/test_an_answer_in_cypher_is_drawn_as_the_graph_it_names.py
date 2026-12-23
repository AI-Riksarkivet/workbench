"""An answer whose columns are nodes, relationships or paths is drawn: the nodes it names, in the order its rows name them,
and the relationships between them, with the passages it names beside them for the panels to list.

Driven through the real viewer app over HTTP on the harbour's tables (`tests/harbour.py`), each statement run by the real
engine in the process the viewer starts for it.
"""

from __future__ import annotations

import json
import logging
from collections.abc import Callable
from pathlib import Path
from typing import Any

import pyarrow as pa
import pytest
from fastapi.testclient import TestClient

from tests.arrow_answer import meta, read_parts, read_table
from tests.harbour import DATASET, GRAPH, TABLES
from tests.media_catalog import lose_rows
from viewer.services import dataset_graph


#: The harbour's graph without its letters, whose keys alone are text: the engine answers whole paths and nodes of any type
#: over whole numbers only.
NUMBERED = {"nodes": GRAPH["nodes"][:2], "relationships": GRAPH["relationships"][:2]}


def _draw(client: TestClient, text: str, **more: Any) -> dict[str, pa.Table]:
    answer = client.post(f"/api/datasets/{DATASET}/query/graph", json={"language": "cypher", "text": text, **more})
    assert answer.status_code == 200, answer.text[:300]
    return read_parts(answer)


def _named(drawn: dict[str, pa.Table]) -> tuple[list[str], list[tuple[Any, ...]], list[str]]:
    """The ids of the nodes drawn, the relationships between them, and the ids of the passages named."""
    lines = [(e["source"], e["type"], e["target"], e["weight"]) for e in drawn["edges"].to_pylist()]
    return drawn["nodes"].column("id").to_pylist(), lines, drawn["passages"].column("id").to_pylist()


@pytest.mark.parametrize(
    ("graph", "text", "nodes", "edges", "passages", "every"),
    [
        pytest.param(
            GRAPH,
            "MATCH (p:Person)-[v:SAILED_TO]->(o:Ort) RETURN p, v, o ORDER BY p.no DESC",
            ["Person:2", "Ort:2", "Person:1", "Ort:1"],
            [("Person:1", "SAILED_TO", "Ort:1", 3.0), ("Person:2", "SAILED_TO", "Ort:2", 1.0)],
            [],
            False,
            id="nodes-and-only-the-relationships-named",
        ),
        pytest.param(
            GRAPH,
            "MATCH (p:Person) RETURN p ORDER BY p.no",
            ["Person:1", "Person:2", "Person:3"],
            [("Person:2", "SERVES", "Person:1", 1.0), ("Person:3", "SERVES", "Person:1", 1.0)],
            [],
            True,
            id="nodes-alone-with-every-relationship-among-them",
        ),
        pytest.param(
            GRAPH,
            "MATCH (a)-[v:sailed_to]->(b) RETURN v ORDER BY v.who DESC",
            ["Person:2", "Ort:2", "Person:1", "Ort:1"],
            [("Person:1", "SAILED_TO", "Ort:1", 3.0), ("Person:2", "SAILED_TO", "Ort:2", 1.0)],
            [],
            False,
            id="a-relationship-alone-with-its-two-ends",
        ),
        pytest.param(
            GRAPH,
            "MATCH (a:person)-[s:SERVES]-(b) WHERE a.no = 1 RETURN a, s, b ORDER BY b.no",
            ["Person:1", "Person:2", "Person:3"],
            [("Person:2", "SERVES", "Person:1", 1.0), ("Person:3", "SERVES", "Person:1", 1.0)],
            [],
            False,
            id="walked-either-way-and-drawn-the-way-it-is",
        ),
        pytest.param(
            GRAPH,
            "MATCH (p:Person)-[n:NAMED_IN]->(l:Letter) RETURN p, n, l ORDER BY p.no, l.letter",
            ["Person:1", "Person:2"],
            [("Person:2", "SERVES", "Person:1", 1.0)],
            ["Letter:a", "Letter:b"],
            True,
            id="passages-listed-and-not-drawn",
        ),
        pytest.param(
            NUMBERED,
            "MATCH path = (p:Person)-[:SERVES]->(b)-[:SAILED_TO]->(o) WHERE p.no = 3 RETURN path",
            ["Person:3", "Person:1", "Ort:1"],
            [("Person:1", "SAILED_TO", "Ort:1", 3.0), ("Person:3", "SERVES", "Person:1", 1.0)],
            [],
            False,
            id="a-path",
        ),
        pytest.param(
            NUMBERED,
            "MATCH (p:Person)-[r]->(x) WHERE p.no = 2 RETURN r ORDER BY type(r)",
            ["Person:2", "Ort:2", "Person:1"],
            [("Person:2", "SAILED_TO", "Ort:2", 1.0), ("Person:2", "SERVES", "Person:1", 1.0)],
            [],
            False,
            id="relationships-of-any-type",
        ),
        pytest.param(
            NUMBERED,
            "MATCH (p:Person)-[r]->(x) WHERE p.no = 3 RETURN p, collect(x) AS them",
            ["Person:3", "Person:1"],
            [("Person:3", "SERVES", "Person:1", 1.0)],
            [],
            True,
            id="a-list-of-nodes",
        ),
        pytest.param(GRAPH, "MATCH (p:Person) RETURN p.no AS number", [], [], [], False, id="properties-alone"),
        pytest.param(
            GRAPH, "MATCH (p:Person)-[v:SAILED_TO]->(o:Ort) WHERE p.no = 9 RETURN p, v, o", [], [], [], False, id="no-row-of-nodes-and-a-relationship"
        ),
    ],
)
def test_an_answer_is_drawn_as_the_nodes_and_relationships_it_names(
    harbour: Callable[..., TestClient], graph: dict[str, Any], text: str, nodes: list[str], edges: list[tuple[Any, ...]], passages: list[str], every: bool
) -> None:
    """``every`` says that every relationship among the nodes drawn is, none being named between any that are."""
    drawn = _draw(harbour(graph), text)

    assert _named(drawn) == (nodes, edges, passages)
    assert [meta(drawn["nodes"], said) for said in ("built", "named", "missing", "every")] == [True, len(nodes), 0, every]


def _alike(**joined: list[tuple[int, int]]) -> dict[str, pa.Table]:
    return {name: pa.table({"from": [one for one, _ in pairs], "to": [other for _, other in pairs]}) for name, pairs in joined.items()}


#: A word whose second letter is an a and the two dots over it, each a character of its own.
MARKED = "VA\u0308N_TILL"

#: People who know, hate and love each other, are friends and visit places and one another, in tables that name their ends
#: alike: by its two keys alone, a relationship of an answer may be of any of them.
ALIKE = {
    "nodes": GRAPH["nodes"][:2],
    "relationships": [
        {"type": kind, "table": table, "source": "Person", "target": target, "source_key": "from", "target_key": "to"}
        for kind, table, target in (
            ("KNOWS", "knows", "Person"),
            ("HATES", "hates", "Person"),
            ("LOVES", "loves", "Person"),
            (MARKED, "friends", "Person"),
            ("VISITS", "stays", "Ort"),
            ("VISITS", "calls", "Person"),
        )
    ],
}


@pytest.mark.parametrize(
    ("text", "nodes", "edges"),
    [
        pytest.param(
            "MATCH (a:Person)-[r:KNOWS|HATES]->(b) WHERE a.no = 1 RETURN r",
            ["Person:1", "Person:2", "Person:3"],
            [("Person:1", "KNOWS", "Person:2", 1.0), ("Person:1", "HATES", "Person:3", 1.0)],
            id="the-types-it-names",
        ),
        pytest.param(
            "MATCH (a:Person)-[r:VISITS]->(b:Ort) RETURN r", ["Person:1", "Ort:2"], [("Person:1", "VISITS", "Ort:2", 1.0)], id="the-pair-its-ends-leave"
        ),
        pytest.param("MATCH (a:Person)-[r:HATES]->(b) WITH r AS e RETURN e", ["Person:1", "Person:3"], [("Person:1", "HATES", "Person:3", 1.0)], id="renamed"),
        pytest.param(
            "MATCH (a:Person)-[r:LOVES]-(b) WITH a MATCH (a)-[r:KNOWS]->(c) WHERE a.no = 1 RETURN r",
            ["Person:1", "Person:2"],
            [("Person:1", "KNOWS", "Person:2", 1.0)],
            id="by-a-name-used-again",
        ),
        pytest.param(
            "MATCH (a:Person)-[r:LOVES]-(b), (a)-[s:KNOWS]->(c) WHERE a.no = 1 WITH r AS s, s AS r RETURN r",
            ["Person:1", "Person:2"],
            [("Person:1", "KNOWS", "Person:2", 1.0)],
            id="by-names-that-are-swapped",
        ),
        pytest.param(
            "MATCH (a:Person)-[r:KNOWS]->(b) WHERE a.no = 1 WITH r, b MATCH (b)-[r]-(c) RETURN r",
            ["Person:1", "Person:2"],
            [("Person:1", "KNOWS", "Person:2", 1.0)],
            id="the-way-it-is-first-walked",
        ),
        pytest.param(
            f"MATCH (a:Person)-[r:HATES|`{MARKED}`]->(b) WHERE a.no = 1 RETURN r",
            ["Person:1", "Person:2", "Person:3"],
            [("Person:1", "HATES", "Person:3", 1.0), ("Person:1", MARKED, "Person:2", 1.0)],
            id="a-type-whose-letters-carry-marks",
        ),
        pytest.param(
            "MATCH (a:Person)<-[r:KNOWS]-(b) WHERE a.no = 1 RETURN r",
            ["Person:2", "Person:1"],
            [("Person:2", "KNOWS", "Person:1", 1.0)],
            id="the-way-its-arrow-points",
        ),
        pytest.param(
            "MATCH (a:Person)-[r]->(b:Person) WHERE a.no = 1 AND type(r) = 'KNOWS' RETURN r",
            ["Person:1", "Person:2"],
            [("Person:1", "KNOWS", "Person:2", 1.0)],
            id="the-way-one-of-any-type-goes",
        ),
        pytest.param(
            "MATCH path = (a:Person)<-[:KNOWS]-(b) WHERE a.no = 1 RETURN path",
            ["Person:1", "Person:2"],
            [("Person:2", "KNOWS", "Person:1", 1.0)],
            id="the-way-each-goes-along-a-path",
        ),
        pytest.param(
            "MATCH (a:Person)-[r:KNOWS|VISITS]->(b) WHERE type(r) = 'KNOWS' AND a.no = 1 RETURN r",
            ["Person:1", "Person:2", "Ort:2"],
            [("Person:1", "KNOWS\nVISITS", "Person:2", 2.0), ("Person:1", "VISITS", "Ort:2", 1.0)],
            id="each-it-may-be-where-the-row-does-not-say",
        ),
    ],
)
def test_the_relationships_drawn_are_the_ones_the_rows_name_and_no_other(
    harbour: Callable[..., TestClient], text: str, nodes: list[str], edges: list[tuple[Any, ...]]
) -> None:
    tables = _alike(knows=[(1, 2), (2, 1), (2, 3)], hates=[(1, 3)], loves=[(1, 2), (1, 3)], friends=[(1, 2)], stays=[(1, 2)], calls=[(1, 2)])

    assert _named(_draw(harbour(ALIKE, tables=tables), text)) == (nodes, edges, [])


def test_a_large_answer_draws_its_first_nodes_and_says_how_many_it_names(harbour: Callable[..., TestClient]) -> None:
    people = pa.table({"no": list(range(1, 701)), "full name": ["x"] * 700, "it's": ["CAPTAIN"] * 700, "serves": [None, *range(1, 700)]})
    text = "MATCH (p:Person)-[s:SERVES]->(b) RETURN p, s ORDER BY p.no"

    answer = harbour(NUMBERED, tables={"people": people}).post(f"/api/datasets/{DATASET}/query/graph", json={"language": "cypher", "text": text})
    nodes, edges, _ = _named(drawn := read_parts(answer))

    assert (len(nodes), nodes[:3], meta(drawn["nodes"], "named")) == (500, ["Person:2", "Person:1", "Person:3"], 700)
    assert {end for source, _, target, _ in edges for end in (source, target)} <= set(nodes)
    assert json.loads(answer.headers["X-Read-Summary"]).get("cut") == [{"bound": "nodes an answer draws", "value": "500 of 700"}]


def test_no_more_passages_are_named_than_one_request_may_list(harbour: Callable[..., TestClient]) -> None:
    many = 5_001
    letters = pa.table({"volume": ["v"] * many, "letter": [f"l{n:04}" for n in range(many)], "text": ["…"] * many, "x": [0.0] * many, "y": [0.0] * many})
    client = harbour(tables={"letters": letters})

    passages = _draw(client, "MATCH (l:Letter) RETURN l ORDER BY l.letter")["passages"]
    listed = client.post("/api/graph/rows", params={"dataset": DATASET}, json={"entity_ids": passages.column("id").to_pylist()})

    assert (passages.num_rows, meta(passages, "more"), passages.column("id")[-1].as_py()) == (5_000, 1, "Letter:l4999")
    assert (listed.status_code, meta(read_table(listed), "passages")) == (200, 5_000)


def test_nodes_past_the_part_of_the_graph_that_was_read_are_counted(harbour: Callable[..., TestClient], monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(dataset_graph, "STRUCTURE_ROWS", 2)

    drawn = _draw(harbour(), "MATCH (p:Person) RETURN p")["nodes"]

    assert (drawn.num_rows, meta(drawn, "named"), meta(drawn, "missing")) == (2, 3, 1)
    assert meta(drawn, "cut").startswith("people 2 of 3 rows")


@pytest.mark.parametrize(
    ("text", "named", "missing"),
    [
        pytest.param("MATCH (a:Person)-[r]->(b:Person) WHERE type(r) = 'KNOWS' RETURN r ORDER BY a.no", 4, 2, id="relationships-of-any-type"),
        pytest.param("MATCH path = (a:Person)-[:KNOWS]->(b) RETURN path ORDER BY a.no", 4, 2, id="paths"),
        pytest.param("MATCH (a:Person)-[r:KNOWS|VISITS]->(b) RETURN r", 4, 2, id="ends-of-several-types"),
    ],
)
def test_of_a_graph_read_in_part_no_other_relationship_is_drawn_and_every_node_is_counted(
    harbour: Callable[..., TestClient], monkeypatch: pytest.MonkeyPatch, text: str, named: int, missing: int
) -> None:
    """The first and the third of four people are read, whom a relationship the answer does not name joins."""
    monkeypatch.setattr(dataset_graph, "STRUCTURE_ROWS", 2)
    people = pa.table({"no": [1, 2, 3, 4], "full name": ["Ada", "Bo", "Cid", "Dag"], "it's": ["SAILOR"] * 4, "serves": [None] * 4})
    tables = _alike(knows=[(1, 2), (3, 4)], hates=[(3, 1)], loves=[(3, 1)], friends=[(3, 1)], stays=[(9, 9)], calls=[(9, 9)])

    nodes = (drawn := _draw(harbour(ALIKE, tables={"people": people, **tables}), text))["nodes"]

    assert _named(drawn) == (["Person:1", "Person:3"], [], [])
    assert (meta(nodes, "named"), meta(nodes, "missing")) == (named, missing)


def test_a_drawing_is_of_the_answer_its_table_shows(harbour: Callable[..., TestClient]) -> None:
    client, text = harbour(), "MATCH (p:Person) RETURN p"
    shown = meta(read_table(client.post(f"/api/datasets/{DATASET}/query", json={"language": "cypher", "text": text})), "page")["answer"]

    another = client.post(f"/api/datasets/{DATASET}/query/graph", json={"language": "cypher", "text": text, "answer": "0" * 32})

    assert meta(_draw(client, text, answer=shown)["nodes"], "answer") == shown
    assert (another.status_code, another.json()["type"]) == (409, "about:blank#query-answer-changed")
    assert "before a collect too" in another.json()["detail"]


def test_a_drawing_that_fails_as_it_reads_the_graph_is_on_the_audit_trail(
    harbour: Callable[..., TestClient], tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    client = harbour()
    lose_rows(tmp_path, "letters")

    with caplog.at_level(logging.INFO), pytest.raises(OSError, match="Not found"):
        _draw(client, "MATCH (p:Person) RETURN p")

    trail = [vars(record) for record in caplog.records if record.name == "workbench.audit"]
    assert [(r["audit.outcome"], r["audit.ended"]) for r in trail if r["audit.action"] == "dataset.query"] == [("failure", "OSError")]


def test_the_passages_an_answer_names_list_the_rows_they_are(harbour: Callable[..., TestClient]) -> None:
    client = harbour()
    held = TABLES["letters"].column("letter").to_pylist()

    def listed(ids: list[str]) -> list[str]:
        rows = read_table(client.post("/api/graph/rows", params={"dataset": DATASET}, json={"entity_ids": ids}))
        return [held[rowid] for rowid in rows.column("_rowid").to_pylist()]

    assert (listed(["Letter:c"]), listed(["Person:2", "Letter:a"]), listed(["b"])) == (["c"], ["a", "b"], [])
