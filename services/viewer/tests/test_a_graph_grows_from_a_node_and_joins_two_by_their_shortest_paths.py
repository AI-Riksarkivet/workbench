"""A graph grows in place from one of its nodes, and the ways between two of its nodes are found, each within its bounds.

Driven through the real viewer app over HTTP, on one graph written twice: as a dataset's knowledge graph (over the demo
page corpus's own, `scripts/seed_demo_corpus.py`) and as an edge table nobody stamped, whose graph a person set up. Both
answer the same, by the same names. And the rows of the dataset a selection of entities is mentioned in, on the corpus's
own graph.
"""

from __future__ import annotations

import hashlib
import json
from collections.abc import Callable, Iterator
from typing import Any

import httpx
import lance_namespace
import lancedb
import pyarrow as pa
import pytest
from fastapi.testclient import TestClient

from scripts.seed_demo_corpus import pages_dataset, seed_dataset
from tests.arrow_answer import meta, read_parts, read_table
from tests.media_catalog import lake, lakehouse_dir, write_table
from viewer.api.v1.endpoints import graph as graph_doors
from viewer.core.config import ViewerSettings
from viewer.main import create_viewer_app
from viewer.services import derived_views, graph_paths, graph_rows


DATASET = lake("wh$pages")
PLAIN = lake("wh$links")
#: The edges, each from, to and what it is called, as a writer would leave them: the hub's 110 neighbours (one joined to it
#: three times, one twice), two ways round a diamond (the one through `c` related twice as much), a chain of seven steps and
#: thirty ways from `p` to `q`.
EDGES: list[tuple[str, str, str]] = [
    *[("hub", f"n{i:03}", "HOLDS") for i in range(1, 111)],
    ("n050", "hub", "HOLDS"),
    ("hub", "n050", "HOLDS"),
    ("n040", "hub", "HOLDS"),
    ("n050", "n110", "NEAR"),
    ("a", "b", "LEADS_TO"),
    ("d", "b", "LEADS_TO"),
    ("a", "c", "LEADS_TO"),
    ("c", "a", "LEADS_TO"),
    ("c", "d", "LEADS_TO"),
    *[(f"s{i}", f"s{i + 1}", "THEN") for i in range(7)],
    *[(end, f"m{i:02}", "VIA") for i in range(30) for end in ("p", "q")],
]
#: The entity the most passages mention, the first page's among them.
FIRST_MENTIONED = "MATCH (e:Entity)-[:MENTIONS]->(c:Chunk) WHERE c.text = 'what the page said before' RETURN e.entity_id AS id ORDER BY id LIMIT 1"
NAMES = sorted({name for source, target, _ in EDGES for name in (source, target)})


def _id(name: str) -> str:
    return hashlib.sha1(name.encode(), usedforsecurity=False).hexdigest()[:16]


@pytest.fixture(scope="module")
def viewer(tmp_path_factory: pytest.TempPathFactory) -> Iterator[TestClient]:
    root = tmp_path_factory.mktemp("catalog")
    corpus = pages_dataset()
    entities = pa.table(
        {"entity_id": [_id(n) for n in NAMES], "name": NAMES, "entity_type": ["PERSON"] * len(NAMES), "mention_count": [1] * len(NAMES)},
        schema=corpus.tables["kg_entities"].schema,
    )
    relationships = pa.table(
        {
            "source_entity_id": [_id(s) for s, _, _ in EDGES],
            "target_entity_id": [_id(t) for _, t, _ in EDGES],
            "relationship_type": [r for _, _, r in EDGES],
            "description": [""] * len(EDGES),
        }
    )
    properties = {"root": str(root)}
    client, connection = lance_namespace.connect("dir", properties), lancedb.connect_namespace("dir", properties)
    tables = {**corpus.tables, "kg_entities": entities, "kg_relationships": relationships}
    seed_dataset(client, connection, ["wh", "pages"], corpus.model_copy(update={"tables": tables}))
    seed_dataset(client, connection, ["wh", "own"], corpus)
    # The corpus read again since its graph was made: one of the passages the graph holds is no page's words any more.
    passages = corpus.tables["kg_chunks"]
    (first, *others), said = passages.column("text").to_pylist(), passages.schema.field("text")
    texts = pa.array(["what the page said before" if text == first else text for text in (first, *others)], said.type)
    stale = passages.set_column(passages.schema.get_field_index("text"), said, texts)
    seed_dataset(client, connection, ["wh", "stale"], corpus.model_copy(update={"tables": {**corpus.tables, "kg_chunks": stale}}))
    links = pa.table({"src": [s for s, _, _ in EDGES], "dst": [t for _, t, _ in EDGES], "rel": [r for _, _, r in EDGES]})
    write_table(root, ["wh", "links", "links"], links)
    with TestClient(create_viewer_app(ViewerSettings.model_validate(lakehouse_dir(root)))) as opened:
        yield opened


class Graph:
    """One of the two ways the graph is read, its nodes called by their names."""

    def __init__(self, viewer: TestClient, *, stamped: bool) -> None:
        self.viewer, self.stamped = viewer, stamped
        self.key: Callable[[str], str] = (lambda name: f"Entity:{_id(name)}") if stamped else lambda name: f"s:{name}"
        self.setup = {"shape": "edges", "source": "src", "target": "dst", "relation": "rel"}
        self.base = f"/api/datasets/{PLAIN}/tables/links/graph"

    def grown(self, name: str, *, shown: tuple[str, ...] = (), limit: int = 100) -> httpx.Response:
        held = {"shown": [self.key(n) for n in shown], "limit": limit}
        if self.stamped:
            return self.viewer.post("/api/graph/neighbours", params={"dataset": DATASET}, json={"entity_id": self.key(name), **held})
        return self.viewer.post(f"{self.base}/neighbours", json={**self.setup, "key": self.key(name), **held})

    def paths(self, start: str, end: str) -> httpx.Response:
        if self.stamped:
            return self.viewer.get("/api/graph/paths", params={"dataset": DATASET, "from": self.key(start), "to": self.key(end)})
        return self.viewer.get(f"{self.base}/paths", params={**self.setup, "start": self.key(start), "end": self.key(end)})


@pytest.fixture(params=[pytest.param(True, id="knowledge-graph"), pytest.param(False, id="set-up-graph")])
def graph(viewer: TestClient, request: pytest.FixtureRequest) -> Graph:
    return Graph(viewer, stamped=request.param)


def _parts(answer: httpx.Response) -> dict[str, pa.Table]:
    assert answer.status_code == 200, answer.text
    return read_parts(answer)


def _named(parts: dict[str, pa.Table]) -> list[str]:
    return parts["nodes"].column("name").to_pylist()


def _routes(parts: dict[str, pa.Table]) -> list[list[str]]:
    names = dict(zip(parts["nodes"].column("id").to_pylist(), _named(parts), strict=True))
    routes: dict[int, list[str]] = {}
    for row in parts["paths"].to_pylist():
        assert row["step"] == len(routes.setdefault(row["path"], []))
        routes[row["path"]].append(names[row["id"]])
    return list(routes.values())


def _found(parts: dict[str, pa.Table]) -> tuple[Any, ...]:
    return (*(meta(parts["nodes"], name) for name in ("steps", "total", "most_steps")), _cut(parts["nodes"]))


def _cut(answer: pa.Table) -> str | None:
    """Why the answer leaves something out, in the words it is written in; none where it says nothing."""
    said = (answer.schema.metadata or {}).get(b"cut")
    return None if said is None else said.decode()


def test_a_node_grows_by_its_heaviest_neighbours_not_drawn_yet_and_says_how_many_more_it_has(graph: Graph) -> None:
    first = _parts(graph.grown("hub"))
    rest = _parts(graph.grown("hub", shown=tuple(_named(first))))

    assert _named(first)[:2] == ["n050", "n040"]
    assert (len(_named(first)), meta(first["nodes"], "more")) == (100, 10)
    assert (len(_named(rest)), meta(rest["nodes"], "more")) == (10, 0)
    assert set(_named(first)) | set(_named(rest)) == {f"n{i:03}" for i in range(1, 111)}
    # The ones added are joined to their node, and to what was drawn before them: `n110` to `n050`.
    ends = {frozenset((e["source"], e["target"])) for e in rest["edges"].to_pylist()}
    assert ends == {frozenset((graph.key("hub"), graph.key(n))) for n in _named(rest)} | {frozenset((graph.key("n050"), graph.key("n110")))}


def test_an_expansion_is_held_to_a_hundred_nodes(graph: Graph) -> None:
    assert graph.grown("hub", limit=101).status_code == 422


def test_the_shortest_paths_between_two_nodes_are_each_way_through_their_nodes_the_most_related_first(graph: Graph) -> None:
    parts = _parts(graph.paths("a", "d"))

    # Walked against an edge as with it, and `a` to `c`, related twice, one step and not two paths.
    assert _routes(parts) == [["a", "c", "d"], ["a", "b", "d"]]
    assert _found(parts) == (2, 2, 6, None)
    assert {(e["source"], e["target"]) for e in parts["edges"].to_pylist()} >= {(graph.key("d"), graph.key("b")), (graph.key("c"), graph.key("d"))}


def test_two_nodes_six_steps_apart_are_joined_and_two_seven_apart_are_not(graph: Graph) -> None:
    six, seven, apart = (_parts(graph.paths("s0", end)) for end in ("s6", "s7", "a"))

    assert _routes(six) == [[f"s{i}" for i in range(7)]]
    for none in (seven, apart):
        assert (_routes(none), _found(none)) == ([], (None, 0, 6, None))


def test_twenty_five_paths_are_answered_and_every_one_counted(graph: Graph) -> None:
    parts = _parts(graph.paths("p", "q"))

    assert (len(_routes(parts)), _found(parts)) == (25, (2, 30, 6, None))
    assert graph.paths("p", "q").content == graph.paths("p", "q").content


def test_a_path_is_between_two_nodes(graph: Graph) -> None:
    assert graph.paths("a", "a").status_code == 422


def test_a_neighbour_related_twice_the_same_way_is_named_once(viewer: TestClient) -> None:
    entity = read_parts(viewer.get("/api/graph/entity", params={"dataset": DATASET, "id": f"Entity:{_id('n050')}"}))

    assert [(n["name"], n["direction"]) for n in entity["neighbors"].to_pylist()] == [("hub", "out"), ("n110", "out"), ("hub", "in")]


def test_an_id_that_names_no_entity_is_not_found(viewer: TestClient) -> None:
    absent = viewer.get("/api/graph/paths", params={"dataset": DATASET, "from": _id("a"), "to": "' OR true"})
    alone = _parts(viewer.post("/api/graph/neighbours", params={"dataset": DATASET}, json={"entity_id": "' OR true"}))

    assert absent.status_code == 404, absent.text
    assert "' OR true" in absent.json()["detail"]
    assert (alone["nodes"].num_rows, meta(alone["nodes"], "more")) == (0, 0)


def test_a_search_for_paths_past_its_deadline_says_it_stopped_and_is_not_kept(viewer: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    asked = {"dataset": DATASET, "from": _id("s1"), "to": _id("s3")}
    viewer.get("/api/graph/status", params={"dataset": DATASET})
    with monkeypatch.context() as slow:
        # The search's own clock, past the deadline by the time the engine is asked.
        slow.setattr(graph_paths, "clock", lambda: derived_views.clock() + graph_doors.QUERY_SECONDS)
        stopped = viewer.get("/api/graph/paths", params=asked)
    again = _parts(viewer.get("/api/graph/paths", params=asked))

    parts = _parts(stopped)
    assert (_routes(parts), _cut(parts["nodes"])) == ([], "the graph's query stopped at its deadline of 15 s")
    assert stopped.headers["cache-control"] == "no-store"
    assert _routes(again) == [["s1", "s2", "s3"]]


def test_the_rows_of_several_nodes_are_those_naming_any_of_them(viewer: TestClient) -> None:
    asked = {"shape": "edges", "source": "src", "target": "dst", "relation": "rel", "key": ["s:b", "s:c"]}
    rows = read_table(viewer.get(f"/api/datasets/{PLAIN}/tables/links/graph/rows", params=asked)).to_pylist()

    assert [(r["src"], r["dst"]) for r in rows] == [("a", "b"), ("d", "b"), ("a", "c"), ("c", "a"), ("c", "d")]


def test_the_rows_a_selection_of_entities_is_mentioned_in_are_the_datasets_own_each_once(viewer: TestClient) -> None:
    own = lake("wh$own")
    found = {m["name"]: m["entity_id"] for q in ("protokoll", "hamnen") for m in _matches(viewer, own, q)}
    answer = read_table(viewer.post("/api/graph/rows", params={"dataset": own}, json={"entity_ids": list(found.values())}))
    rows = read_table(viewer.post("/api/atlas/chunks", params={"dataset": own}, json={"rowids": answer.column("_rowid").to_pylist()})).to_pylist()

    assert set(found) == {"Protokoll", "Hamnen"}
    # Every page either is mentioned on, one that mentions both once.
    passages = {(p["doc_id"], p["text"]) for entity in found.values() for p in _passages(viewer, own, entity)}
    assert {(r["doc_id"], r["text"]) for r in rows} == passages
    assert (len(rows), meta(answer, "passages"), _cut(answer)) == (len(passages), len(passages), None)


def test_a_passage_no_row_says_is_said_to_be_missing(viewer: TestClient) -> None:
    stale = lake("wh$stale")
    first = read_table(viewer.post(f"/api/datasets/{stale}/query", json={"language": "cypher", "text": FIRST_MENTIONED})).column("id")[0].as_py()
    answer = read_table(viewer.post("/api/graph/rows", params={"dataset": stale}, json={"entity_ids": [first]}))

    passages = int(meta(answer, "passages"))
    assert answer.num_rows == passages - 1
    assert _cut(answer) == f"no row of the dataset holds the words of 1 of the {passages} passages"


def test_a_step_says_what_it_asked_of_which_tables_and_the_bound_that_cut_it(graph: Graph, viewer: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    grown, joined = _said(graph.grown("hub", limit=10)), _said(graph.paths("p", "q"))

    tables = {f"{DATASET}$kg_{name}" for name in ("entities", "chunks", "mentions", "relationships")} if graph.stamped else {f"{PLAIN}$links"}
    assert ({t["table"] for t in grown["tables"]}, {t["table"] for t in joined["tables"]}) == (tables, tables)
    hub, p, q = (_id(n) if graph.stamped else n for n in ("hub", "p", "q"))
    assert (hub in grown["asked"], p in joined["asked"] and q in joined["asked"]) == (True, True)
    assert grown["cut"] == [{"bound": "neighbours one expansion adds", "value": "10 of 110"}]
    assert joined["cut"] == [{"bound": "paths an answer lists", "value": "25 of 30"}]


def test_a_passage_is_the_row_that_starts_when_it_does_or_holds_the_words_it_was_cut_from() -> None:
    said, cut = "Tack.", "x" * graph_rows._Said.CUT_CHARS
    passages = list(enumerate([{"doc_id": 1, "text": said, "start": 11.219093}, {"doc_id": 1, "text": cut, "start": 30.0}]))
    timed, still = graph_rows._Said(passages, timed=True), graph_rows._Said(passages, timed=False)

    # Said twice in one recording, it is the time it was said at; longer there than the graph kept, it is still the one.
    assert (timed.said_by("1", said, 11.219094), timed.said_by("1", said, 90.0), timed.said_by(1, f"{cut} and more", 30.0)) == ([0], [], [1])
    # With no time to tell by, the whole words, or a long passage's as the start of them; of its own document alone.
    assert (still.said_by(1, said, None), still.said_by(1, "Tack. Då går vi.", None), still.said_by(1, f"{cut} and more", None)) == ([0], [], [1])
    assert still.said_by(2, said, None) == []


def _said(answer: httpx.Response) -> dict[str, Any]:
    return json.loads(answer.headers["x-read-summary"])


def _matches(viewer: TestClient, dataset: str, q: str) -> list[dict[str, Any]]:
    return read_table(viewer.get("/api/graph/search", params={"dataset": dataset, "q": q})).to_pylist()


def _passages(viewer: TestClient, dataset: str, entity: str) -> list[dict[str, Any]]:
    return read_parts(viewer.get("/api/graph/entity", params={"dataset": dataset, "id": entity}))["passages"].to_pylist()
