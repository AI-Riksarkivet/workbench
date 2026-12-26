"""An app that draws a graph held in two Lance tables, with no workbench service.

    bun --cwd=frontend install && bun --cwd=frontend/examples/graph run build
    bash examples/graph/serve.sh /tmp/graph 8091   # writes a graph of about three hundred nodes, then runs this over it

`lance-csr` answers what is asked of the graph, in Cypher over the two tables; this app decides who may ask (here, anyone on
this machine) and speaks HTTP. Its page (`frontend/examples/graph`) draws the answers with `@workbench/graph` alone. It is a
sketch to read and to try the two with, in no image and no release (`README.md`).
"""

from __future__ import annotations

import argparse
from pathlib import Path
from typing import Annotated, Any, Final

import lance
import uvicorn
from fastapi import APIRouter, FastAPI, HTTPException
from fastapi.staticfiles import StaticFiles
from lance_csr import CypherEngine, GraphConfig
from pydantic import BaseModel, Field


#: What `bun run build` makes of the page.
PAGE: Final = Path(__file__).parents[2] / "frontend" / "examples" / "graph" / "dist"
#: How many nodes the page opens on, the best connected ones.
FIRST: Final = 60
#: The most steps a path takes, and the most paths answered.
STEPS: Final = 6
PATHS: Final = 25
#: The most nodes a page of `@workbench/graph` draws, and the most neighbours it asks for at once.
MOST_NODES: Final = 2_000
MOST_NEIGHBOURS: Final = 100
#: How long one question of the graph may take, in seconds.
TIMEOUT: Final = 10.0


#: A node's key: a 64-bit integer, as the tables hold it.
Key = Annotated[int, Field(ge=-(2**63), lt=2**63)]


class Near(BaseModel):
    """A node whose neighbours are asked for, and the nodes the page draws already."""

    id: Key
    shown: Annotated[list[Key], Field(max_length=MOST_NODES)]
    limit: Annotated[int, Field(gt=0, le=MOST_NEIGHBOURS)]


class Graph:
    """A graph of two tables: nodes (``id``, ``name``, ``type``) and edges (``source``, ``target``, ``type``, ``description``,
    ``weight``). It is read as the tables were when it was opened."""

    def __init__(self, folder: Path) -> None:
        config = GraphConfig.builder().node_table("Node", "id").rel_table("Edge", "Node", "Node", "source", "target").build()
        self._engine = CypherEngine(config, {"Node": lance.dataset(folder / "nodes.lance"), "Edge": lance.dataset(folder / "edges.lance")})
        self.nodes = self._engine.execute("MATCH (n:Node) RETURN count(*) AS nodes").column("nodes")[0].as_py()

    def _ask(self, query: str, values: dict[str, Any]) -> list[dict[str, Any]]:
        return self._engine.execute(query, values, timeout=TIMEOUT).to_pylist()

    def part(self, nodes: list[int], beside: list[int] | None = None) -> dict[str, Any]:
        """``nodes`` and the edges that join them to each other and to those ``beside`` them, as the columns `@workbench/graph` draws."""
        found = self._ask("MATCH (n:Node) WHERE n.id IN $ids RETURN n.id AS id, n.name AS name, n.type AS type", {"ids": nodes})
        edges = self._ask(
            "MATCH (a:Node)-[e:Edge]->(b:Node) WHERE a.id IN $all AND b.id IN $all AND (a.id IN $ids OR b.id IN $ids) "
            "RETURN a.id AS source, b.id AS target, e.type AS type, e.description AS description, e.weight AS weight",
            {"ids": nodes, "all": [*nodes, *(beside or [])]},
        )
        # A node is named by a text there.
        for node in found:
            node["id"] = str(node["id"])
        for edge in edges:
            edge["source"], edge["target"] = str(edge["source"]), str(edge["target"])
        return {
            "nodes": _columns(found, ("id", "name", "type")),
            "edges": _columns(edges, ("source", "target", "type", "description", "weight")),
        }

    def first(self) -> dict[str, Any]:
        best = self._ask("MATCH (n:Node)-[e:Edge]-(:Node) RETURN n.id AS id, count(*) AS edges ORDER BY edges DESC, id LIMIT " + str(FIRST), {})
        return self.part([row["id"] for row in best])

    def near(self, asked: Near) -> dict[str, Any]:
        """The neighbours of a node that are not drawn yet, those most relates it to first, and how many are left out."""
        near = self._ask(
            "MATCH (:Node {id: $id})-[e:Edge]-(n:Node) WHERE NOT n.id IN $shown RETURN n.id AS id, sum(e.weight) AS weight ORDER BY weight DESC, id",
            {"id": asked.id, "shown": [asked.id, *asked.shown]},
        )
        return {"part": self.part([row["id"] for row in near[: asked.limit]], [asked.id, *asked.shown]), "more": max(0, len(near) - asked.limit)}

    def paths(self, start: int, end: int) -> dict[str, Any]:
        """The shortest paths between two nodes, walked either way, those whose edges weigh the most first."""
        match = f"MATCH p = allShortestPaths((a:Node {{id: $start}})-[:Edge*..{STEPS}]-(b:Node {{id: $end}}))"
        found: dict[str, Any] = {"part": self.part([start, end]), "routes": [], "total": 0, "steps": None, "mostSteps": STEPS, "cut": None}
        ends = {"start": start, "end": end}
        try:
            # A path is a way through the nodes, once however many edges join two of them.
            total = self._ask(f"{match} RETURN count(DISTINCT [n IN nodes(p) | n.id]) AS paths", ends)[0]["paths"]
            if total == 0:
                return found
            routes = self._ask(
                f"{match} RETURN [n IN nodes(p) | n.id] AS route, sum(reduce(all = 0, e IN relationships(p) | all + e.weight)) AS weight "
                f"ORDER BY weight DESC LIMIT {PATHS}",
                ends,
            )
        except TimeoutError:
            return {**found, "cut": f"the search takes {TIMEOUT:.0f} s at most"}
        on = [row["route"] for row in routes]
        return {
            **found,
            "part": self.part(sorted({node for route in on for node in route})),
            "routes": [[str(node) for node in route] for route in on],
            "total": total,
            "steps": len(on[0]) - 1,
        }


def _columns(rows: list[dict[str, Any]], names: tuple[str, ...]) -> dict[str, Any]:
    return {"length": len(rows), **{name: [row[name] for row in rows] for name in names}}


def create_app(folder: Path) -> FastAPI:
    app = FastAPI(title="A graph of two Lance tables")
    doors = APIRouter(prefix="/graph")
    graph = Graph(folder)

    @doors.get("")
    def first() -> dict[str, Any]:
        return {"name": folder.name, "nodes": graph.nodes, "part": graph.first()}

    @doors.post("/near")
    def near(asked: Near) -> dict[str, Any]:
        return graph.near(asked)

    @doors.get("/paths")
    def paths(start: Key, end: Key) -> dict[str, Any]:
        if start == end:
            raise HTTPException(400, "a path joins two nodes")
        return graph.paths(start, end)

    app.include_router(doors)
    if PAGE.is_dir():
        app.mount("/", StaticFiles(directory=PAGE, html=True))
    return app


def main() -> None:
    parser = argparse.ArgumentParser(description="Serve a graph of two Lance tables on this machine.")
    parser.add_argument("folder", type=Path, help="the folder holding nodes.lance and edges.lance")
    parser.add_argument("--port", type=int, default=8091)
    parser.add_argument("--host", default="127.0.0.1", help="the address to listen on: any but this machine's own lets anyone who reaches it read the tables")
    given = parser.parse_args()
    uvicorn.run(create_app(given.folder), host=given.host, port=given.port)


if __name__ == "__main__":
    main()
