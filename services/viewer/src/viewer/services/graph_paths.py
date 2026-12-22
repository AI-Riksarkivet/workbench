"""The shortest paths between two nodes of a graph, bounded: at most :data:`STEPS` steps, :data:`PATHS` paths and the
caller's deadline, over the edges' ends alone, so the knowledge graph and a graph set up on any table ask one question.

lance-csr answers it (``allShortestPaths``, its `docs/cypher.md` § shortestPath): one relationship type, integer node keys,
an optional maximum length, both ends given as ``$parameters``. Our keys are text, which it refuses for a path (0.20.0:
"shortestPath over the non-integer key ... needs integer node keys"), so the nodes are numbered and an engine is made over
the numbers for the one ask: each pair of related nodes once, whichever way and however often its edges run, since a path
is a way through the nodes and not through each parallel edge.

What bounds it is the search's own shape: it stops at the depth the two first meet at, and visits a node once. Measured
2026-12-22 on lance-csr 0.20.0 (aarch64), both ends at random: 3,000 nodes and 5,000 pairs, 7 to 16 ms; 400,000 and
600,000, 34 to 178 ms; 200,000 and 1,000,000 with hubs, 49 to 86 ms; 2,000 and 700,000, 43 to 201 ms; the engine's build
over them 0.1 to 0.7 s and at most +57 MiB. A count of the paths took no longer and holds none of them, so it is asked
first and always said, however many there are; the paths themselves are read :data:`RANKED` at most.
"""

from __future__ import annotations

from collections.abc import Callable
from itertools import pairwise
from typing import Final

import numpy as np
import pyarrow as pa
from lance_csr import CypherEngine, GraphConfig
from pydantic import BaseModel

from viewer.services.derived_views import Budget, clock
from workbench.lancekit.read_summary import cut


#: The most steps a path takes, and the most paths answered.
STEPS: Final = 6
PATHS: Final = 25
#: How many paths are read to choose those answered from: past it the choice is among the first the search finds.
RANKED: Final = 2_000

_MATCH: Final = f"MATCH p=allShortestPaths((a:Node {{n: $start}})-[:Link*..{STEPS}]-(b:Node {{n: $end}}))"


class Paths(BaseModel):
    """The shortest paths between two nodes, by the nodes' numbers."""

    #: How many steps each takes; ``None`` where none joins the two within :data:`STEPS`.
    steps: int | None = None
    #: How many there are, of which ``routes`` are the :data:`PATHS` whose pairs relate the most.
    total: int = 0
    routes: list[list[int]] = []


class PathsStoppedError(Exception):
    """The search passed the caller's deadline."""


def shortest_paths(source: np.ndarray, target: np.ndarray, nodes: int, start: int, end: int, within: Budget) -> Paths:
    """The shortest paths from ``start`` to ``end`` over the edges ``source[i]`` to ``target[i]``, walked either way, among
    ``nodes`` nodes numbered from 0. An edge with an end below 0 (one naming no node) and one from a node to itself are no
    step. The paths come by how many edges their pairs hold together, the most first, then by the nodes' numbers.

    Raises:
        PathsStoppedError: ``within`` passed first.
        Abandoned: Every caller went away (asked between the steps below; the engine stops for a deadline alone).
    """
    joins = (source >= 0) & (target >= 0) & (source != target)
    low, high = np.minimum(source[joins], target[joins]).astype(np.int64), np.maximum(source[joins], target[joins]).astype(np.int64)
    pairs, edges = np.unique(low * nodes + high, return_counts=True)
    within.check()
    engine = CypherEngine(
        GraphConfig.builder().node_table("Node", "n").rel_table("Link", "Node", "Node", "a", "b").build(),
        {
            "Node": pa.table({"n": pa.array(np.arange(nodes, dtype=np.int32))}),
            "Link": pa.table({"a": pa.array((pairs // nodes).astype(np.int32)), "b": pa.array((pairs % nodes).astype(np.int32))}),
        },
    )
    ends = {"start": start, "end": end}

    def ask(answer: str) -> pa.Table:
        within.check()
        try:
            return engine.execute(f"{_MATCH} {answer}", ends, timeout=max(0.0, within.deadline - clock()))
        except TimeoutError as exc:
            raise PathsStoppedError from exc

    total = int(ask("RETURN count(*) AS paths").column("paths")[0].as_py())
    if total == 0:
        return Paths()
    found = ask(f"RETURN [x IN nodes(p) | x.n] AS route LIMIT {RANKED}").column("route").to_pylist()

    def weight(route: list[int]) -> int:
        steps = np.array([min(a, b) * nodes + max(a, b) for a, b in pairwise(route)], dtype=np.int64)
        return int(edges[np.searchsorted(pairs, steps)].sum())

    ranked = sorted(found, key=lambda route: (-weight(route), route))[:PATHS]
    if total > PATHS:
        cut("paths an answer lists", f"{PATHS} of {total:,}")
    return Paths(steps=len(ranked[0]) - 1, total=total, routes=ranked)


def paths_table(paths: Paths, name: Callable[[list[int]], pa.Array]) -> pa.Table:
    """``paths`` as a table: a row per node of each, ``path`` and ``step`` from 0 and the node's ``id`` as ``name`` has it."""
    flat = [n for route in paths.routes for n in route]
    return pa.table(
        {
            "path": pa.array([i for i, route in enumerate(paths.routes) for _ in route], pa.int32()),
            "step": pa.array([j for route in paths.routes for j in range(len(route))], pa.int32()),
            "id": name(flat),
        }
    )


__all__ = ["PATHS", "STEPS", "Paths", "PathsStoppedError", "paths_table", "shortest_paths"]
