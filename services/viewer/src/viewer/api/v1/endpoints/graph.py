"""The doors of a dataset's graph: the node types and relationships its description declares
(`workbench.lancekit.descriptor.GraphBinding`), whatever its tables are called.

Every door answers from the one structure the pod keeps of the graph (`viewer.services.dataset_graph.kept_graph`), by its
nodes' numbers, so what a person sends is a value looked up among the keys, and no name a description gives is written into
a query. A graph built from less than every row says so on its status (``cut``). Every door returns ``built: false`` where
no graph is declared or a table of it is absent. A query of a person's own is asked where every query is
(`viewer.api.v1.endpoints.query`).
"""

from __future__ import annotations

import threading
import time
from typing import Annotated, Final

import numpy as np
import pyarrow as pa
from fastapi import APIRouter, Query, Request, Response
from pydantic import BaseModel, Field
from starlette.concurrency import run_in_threadpool

from viewer.api.dependencies import DerivedSlotsDep
from viewer.api.security import READS_DATASET, CallerDep
from viewer.schemas.graph import MOST_SHOWN, GraphStatusResponse, drawn_nodes, not_built
from viewer.services import graph_rows
from viewer.services.dataset_graph import kept_graph
from viewer.services.derived_views import DEADLINE_SECONDS, Abandoned, budget
from viewer.services.graph_paths import STEPS, Paths, PathsStoppedError, paths_table, shortest_paths
from workbench.arrow_answers import arrow_answer, arrow_body, part, with_metadata
from workbench.exceptions import NotFoundError, ServiceUnavailableError, UnprocessableError
from workbench.lancekit.answers import UNKEPT, IfNoneMatch, not_modified, tagged
from workbench.lancekit.read_at import AtParam
from workbench.lancekit.read_summary import asked, cut
from workbench.media.deps import DatasetParam, StateDep
from workbench.media.read_route import ReadRoute
from workbench.media.state import dataset_handle


router = APIRouter(prefix="/api/graph", tags=["graph"], route_class=ReadRoute)

#: How long a search for paths, and for a selection's rows, may run: the derived views' deadline, so every view of a dataset
#: waits as long.
QUERY_SECONDS: Final = DEADLINE_SECONDS

#: What an answer says when its queries stopped at :data:`QUERY_SECONDS`.
_STOPPED = "the graph's query stopped at its deadline of {seconds:g} s"

#: The longest id of a node a request names: a graph's keys may be names, and are its writer's.
MOST_ID: Final = 1_024
type EntityId = Annotated[str, Field(max_length=MOST_ID)]
#: No node.
_NONE: Final = np.zeros(0, dtype=np.int64)
#: The most neighbours one expansion of an entity adds.
EXPANSION: Final = 100
_MAX_LIMIT = 1000


@router.get("/status", dependencies=[READS_DATASET])
def get_status(caller: CallerDep, state: StateDep, slots: DerivedSlotsDep, dataset: DatasetParam = None, at: AtParam = None) -> GraphStatusResponse:
    """Row counts for the explorer header, or ``built: false`` if the KG is absent."""
    asked("the whole graph, counted")
    kept = kept_graph(state.answers, dataset_handle(state, dataset, caller, at=at), slots)
    if kept is None:
        return GraphStatusResponse(built=False)
    graph = kept.structure
    return GraphStatusResponse(built=True, entities=graph.size, relations=graph.ends.num_rows, mentions=graph.n_located, videos=graph.n_documents, cut=kept.cut)


@router.get("/search", dependencies=[READS_DATASET])
def search_entities(
    caller: CallerDep, q: str, state: StateDep, slots: DerivedSlotsDep, dataset: DatasetParam = None, at: AtParam = None, if_none_match: IfNoneMatch = None
) -> Response:
    """Entity-name substring matches (top 10 by mention count): one Arrow IPC stream of the entities' rows with their
    ``videos``, ``built`` in the metadata, tagged by the tables the graph was built over."""
    kept = kept_graph(state.answers, dataset_handle(state, dataset, caller, at=at), slots)
    if kept is None:
        return not_built()
    needle = q.strip().lower()
    asked(f"entities named like “{needle}”, the 10 most mentioned")
    key = kept.answering("search", needle)
    if (unchanged := not_modified(key, if_none_match)) is not None:
        return unchanged
    graph = kept.structure
    found = graph.named_like(needle, 10) if len(needle) >= 2 else graph.nodes(_NONE)
    return arrow_answer(with_metadata(_entities(found), built=True), headers=key.headers)


def _entities(nodes: pa.Table) -> pa.Table:
    """Nodes as the search and a node's panel name them."""
    return nodes.rename_columns(["entity_id", "name", "entity_type", "mention_count", "videos"])


@router.get("/entity", dependencies=[READS_DATASET])
def get_entity(
    caller: CallerDep,
    entity_id: Annotated[str, Query(alias="id", max_length=MOST_ID)],
    state: StateDep,
    slots: DerivedSlotsDep,
    dataset: DatasetParam = None,
    at: AtParam = None,
    if_none_match: IfNoneMatch = None,
) -> Response:
    """A node's row, the passages it is found in (at most 40, by document and start), its neighbours (at most 30 each way)
    and the nodes that share a passage with it (at most 12, the most shared first): four Arrow parts, ``entity`` (no row for
    an id that names no one node, ``why`` on it saying so, and then no others), ``passages``, ``neighbors`` and ``cooccur``,
    ``built`` on the first and ``more`` on each of the others, how many it leaves out."""
    kept = kept_graph(state.answers, dataset_handle(state, dataset, caller, at=at), slots)
    if kept is None:
        return not_built("entity", "passages", "neighbors", "cooccur")
    asked(f"the entity {entity_id}, its passages and neighbours")
    key = kept.answering("entity", entity_id)
    if (unchanged := not_modified(key, if_none_match)) is not None:
        return unchanged
    graph = kept.structure
    found = graph.numbers([entity_id])
    if found[0] < 0:
        empty = [part(pa.table({}), name) for name in ("passages", "neighbors", "cooccur")]
        nobody = _entities(graph.nodes(_NONE)).drop_columns(["videos"])
        return arrow_answer(part(nobody, "entity", built=True, why=graph.why_unnamed(entity_id)), *empty, headers=key.headers)
    node = int(found[0])
    passages = graph.passages_of(found)
    said = graph.passages_as_said(passages, 40)
    neighbours, further = graph.related(node, 30)
    beside, others = graph.beside_in_passages(node, 12)
    parts = {
        "passages": (said.drop_columns(["number"]).rename_columns(["passage_id", "doc_id", "title", "start", "end", "text"]), len(passages) - said.num_rows),
        "neighbors": (neighbours.rename_columns(["entity_id", "name", "entity_type", "relation", "description", "direction"]), further),
        "cooccur": (beside.rename_columns(["entity_id", "name", "shared"]), others),
    }
    for name, (rows, more) in parts.items():
        if more > 0:
            cut(f"{name} of an entity", f"{rows.num_rows:,} of {rows.num_rows + more:,}")
    return arrow_answer(
        part(_entities(graph.nodes(found)).drop_columns(["videos"]), "entity", built=True),
        *(part(rows, name, more=more) for name, (rows, more) in parts.items()),
        headers=key.headers,
    )


def _short_of_all(why: str | None) -> dict[str, str]:
    """``cut`` in an answer's metadata, said only where something was left out."""
    return {} if why is None else {"cut": why}


@router.get("/subgraph", dependencies=[READS_DATASET])
def get_subgraph(
    caller: CallerDep,
    state: StateDep,
    slots: DerivedSlotsDep,
    entity_id: Annotated[str | None, Query(max_length=MOST_ID)] = None,
    # DECLARED, not clamped: `max(1, min(limit, _MAX_LIMIT))` below is the real bound and the
    # schema never said so.
    limit: Annotated[int, Query(ge=1, le=_MAX_LIMIT)] = 150,
    dataset: DatasetParam = None,
    at: AtParam = None,
    if_none_match: IfNoneMatch = None,
) -> Response:
    """Nodes and edges for the force-layout view: two Arrow parts, ``nodes`` (``id``, ``name``, ``type``, ``mentions``,
    ``videos``) and ``edges`` (``source``, ``target``, ``description``, ``type``, ``weight``), ``built`` on the first. An
    edge is every relationship from one node to another (:meth:`GraphStructure.edges`): the first of what they say and of
    their kinds, and how many they are.

    No ``entity_id``: the overview, the ``limit`` nodes that relate most to each other (:meth:`GraphStructure.overview`)
    and every relationship among them. With one: that node and those it relates to; none for an id that names no node.
    """
    kept = kept_graph(state.answers, dataset_handle(state, dataset, caller, at=at), slots)
    if kept is None:
        return not_built("nodes", "edges")
    limit = max(1, min(limit, _MAX_LIMIT))
    asked(f"the {limit:,} entities that relate most to each other" if entity_id is None else f"the entity {entity_id} and its neighbours, at most {limit:,}")
    key = kept.answering("subgraph", entity_id, limit)
    if (unchanged := not_modified(key, if_none_match)) is not None:
        return unchanged
    graph = kept.structure
    if entity_id is None:
        chosen = graph.overview(limit)
    else:
        seed = graph.numbers([entity_id])
        chosen = graph.around(int(seed[0]), limit) if seed[0] >= 0 else _NONE
    return arrow_answer(part(drawn_nodes(graph.nodes(chosen)), "nodes", built=True), part(graph.edges(graph.among(chosen)), "edges"), headers=key.headers)


class NeighboursRequest(BaseModel):
    """An entity and those drawn beside it already."""

    entity_id: str = Field(max_length=MOST_ID)
    #: The entities drawn: none of them is answered again, and the new ones' relationships to them are.
    shown: list[EntityId] = Field(default_factory=list, max_length=MOST_SHOWN)
    limit: int = Field(default=EXPANSION, ge=1, le=EXPANSION)


@router.post("/neighbours", dependencies=[READS_DATASET])
def grow(caller: CallerDep, body: NeighboursRequest, state: StateDep, slots: DerivedSlotsDep, dataset: DatasetParam = None, at: AtParam = None) -> Response:
    """The neighbours of an entity that are not drawn yet, for a graph grown in place: two Arrow parts as the subgraph's,
    ``nodes`` (at most :data:`EXPANSION`, those with the most relationships to it first, then the most mentioned) and
    ``edges`` (every relationship of theirs with it, with each other and with an entity ``shown``), and ``more`` on the
    first, how many further neighbours are not answered. An unknown id has none."""
    kept = kept_graph(state.answers, dataset_handle(state, dataset, caller, at=at), slots)
    if kept is None:
        return not_built("nodes", "edges")
    asked(f"the neighbours of the entity {body.entity_id}, the {body.limit:,} it relates most to that are not drawn yet")
    graph = kept.structure
    held = graph.numbers([body.entity_id, *body.shown])
    fresh = graph.beside(int(held[0]), held) if held[0] >= 0 else _NONE
    added = fresh[: body.limit]
    if len(fresh) > len(added):
        cut("neighbours one expansion adds", f"{body.limit:,} of {len(fresh):,}")
    edges = graph.edges(graph.among(np.concatenate([added, held[held >= 0]]), touching=added))
    nodes = part(drawn_nodes(graph.nodes(added)), "nodes", built=True, more=len(fresh) - len(added))
    return arrow_answer(nodes, part(edges, "edges"), headers=dict(UNKEPT))


@router.get("/paths", dependencies=[READS_DATASET])
async def paths_between(
    request: Request,
    caller: CallerDep,
    state: StateDep,
    slots: DerivedSlotsDep,
    start: Annotated[str, Query(alias="from", max_length=MOST_ID)],
    end: Annotated[str, Query(alias="to", max_length=MOST_ID)],
    dataset: DatasetParam = None,
    at: AtParam = None,
    if_none_match: IfNoneMatch = None,
) -> Response:
    """The shortest paths between two entities, their relationships walked either way (`viewer.services.graph_paths`): three
    Arrow parts, ``nodes`` and ``edges`` (the entities on them and every relationship among those, as the subgraph's) and
    ``paths`` (``path``, ``step``, ``id``); on the first, how many ``steps`` each takes (null where none joins the two
    within ``most_steps``), how many there are in all (``total``) and why the search stopped short (``cut``).

    Found in one of the viewer's derived build slots, kept and tagged by the tables read; a search its deadline stopped is
    answered and not kept, and one nobody waits for stops at its next step. 404 for an id that names no entity; 422 for one
    entity given twice.
    """
    if start == end:
        raise UnprocessableError("a path is between two entities; from and to name the same one")
    kept = await run_in_threadpool(lambda: kept_graph(state.answers, dataset_handle(state, dataset, caller, at=at), slots))
    if kept is None:
        return not_built("nodes", "edges", "paths")
    asked(f"the shortest paths from the entity {start} to {end}, at most {STEPS} steps")
    key = kept.answering("paths", start, end)
    if (unchanged := not_modified(key, if_none_match)) is not None:
        return unchanged
    graph = kept.structure

    def answer(found: Paths, stopped: str | None = None) -> bytes:
        on_them = np.array(sorted({n for route in found.routes for n in route}), dtype=np.int64)
        return arrow_body(
            part(drawn_nodes(graph.nodes(on_them)), "nodes", built=True, steps=found.steps, total=found.total, most_steps=STEPS, **_short_of_all(stopped)),
            part(graph.edges(graph.among(on_them)), "edges"),
            part(paths_table(found, lambda numbers: graph.nodes(np.array(numbers, dtype=np.int64)).column("id").combine_chunks()), "paths"),
        )

    def build(stop: threading.Event) -> bytes:
        ends = graph.numbers([start, end])
        for entity_id, number in zip((start, end), ends, strict=True):
            if number < 0:
                raise NotFoundError(f"the graph holds no entity {entity_id!r}")
        if ends[0] == ends[1]:
            raise UnprocessableError("a path is between two entities; from and to name the same one")
        source, target = (graph.ends.column(name).to_numpy() for name in ("source", "target"))
        return answer(shortest_paths(source, target, graph.size, int(ends[0]), int(ends[1]), budget(stop)))

    try:
        body = await state.answers.get_or_build_async(key, build, len, gone=request.is_disconnected, start=lambda: slots.acquire().release)
    except PathsStoppedError:
        cut("deadline of a graph query", f"{QUERY_SECONDS:g} s")
        return tagged(answer(Paths(), _STOPPED.format(seconds=QUERY_SECONDS)), None)
    except Abandoned as exc:
        raise ServiceUnavailableError("these paths were being searched for a caller who left; ask again", headers={"Retry-After": "1"}) from exc
    return tagged(body, key)


class RowsRequest(BaseModel):
    """The nodes a selection of the graph holds, and the passages an answer names."""

    entity_ids: list[EntityId] = Field(min_length=1, max_length=MOST_SHOWN)


@router.post("/rows", dependencies=[READS_DATASET])
def rows_of(caller: CallerDep, body: RowsRequest, state: StateDep, slots: DerivedSlotsDep, dataset: DatasetParam = None, at: AtParam = None) -> Response:
    """The dataset's own rows a selection of nodes is found in, or that the passages it names are
    (`viewer.services.graph_rows`), by their ``_rowid``, for the panels to list, light and send: one Arrow IPC stream, by
    document and in the order the passages run, ``passages`` (how many there are) and ``cut`` (why not every one was looked
    for) in the metadata."""
    until = time.monotonic() + QUERY_SECONDS
    handle = dataset_handle(state, dataset, caller, at=at)
    kept = kept_graph(state.answers, handle, slots)
    empty = pa.table({"_rowid": pa.array([], pa.int64())})
    if kept is None:
        return arrow_answer(with_metadata(empty, built=False), headers=dict(UNKEPT))
    search = handle.declared.search
    if search is None:
        why = "the dataset declares no rows a passage could be found in"
        return arrow_answer(with_metadata(empty, built=True, passages=0, cut=why), headers=dict(UNKEPT))
    asked(f"the rows that mention {f'the entity {body.entity_ids[0]}' if len(body.entity_ids) == 1 else f'any of {len(body.entity_ids):,} entities'}")
    graph = kept.structure
    nodes, passages = graph.numbers(body.entity_ids), graph.passage_numbers(body.entity_ids)
    found = graph_rows.rows_of(
        graph,
        nodes[nodes >= 0],
        passages[passages >= 0],
        handle.declared,
        handle.dataset(search.row_table),
        passed=lambda: time.monotonic() >= until,
        seconds=QUERY_SECONDS,
    )
    rows = pa.table({"_rowid": pa.array(found.rowids, pa.int64())})
    return arrow_answer(with_metadata(rows, built=True, passages=found.passages, **_short_of_all(found.left_out)), headers=dict(UNKEPT))
