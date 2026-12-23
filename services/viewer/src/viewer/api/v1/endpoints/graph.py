"""The doors of a dataset's graph: the node types and relationships its description declares
(`workbench.lancekit.descriptor.GraphBinding`), whatever its tables are called.

Every door answers from one engine and structure (`viewer.services.dataset_graph`), kept in the pod's answers
(`workbench.lancekit.answers`) by the versions of the tables it was read from and what the description declares: a table
written since, or a graph described anew, is picked up at the next read, while repeat requests reuse it and a cold build
for one dataset never blocks a read of another. The read's bound is derived from the most one kept answer may take, so a
graph read at its bound fits it and is kept, and a viewer that keeps no answers refuses the graph rather than building it
for every door. A graph built from less than every row says so on its status (``cut``). Every door returns ``built: false``
where no graph is declared or a table of it is absent.

``/cypher`` runs arbitrary read Cypher (the explorer's console); an invalid query, a write and a query past
:data:`QUERY_SECONDS` come back as a 200 with ``error`` set and no rows, not an HTTP failure. No other door asks the engine:
each reads the graph's structure by its nodes' numbers, so what a person sends is a value looked up among the keys, and no
name a description gives is written into a query.
"""

from __future__ import annotations

import logging
import re
import threading
import time
from typing import TYPE_CHECKING, Annotated, Final

import numpy as np
import pyarrow as pa
from fastapi import APIRouter, Query, Request, Response
from lance_csr import CypherEngine
from pydantic import BaseModel, ConfigDict, Field
from starlette.concurrency import run_in_threadpool

from viewer.api.dependencies import DerivedSlotsDep
from viewer.api.security import READS_DATASET, CallerDep
from viewer.schemas.graph import GraphStatusResponse
from viewer.services import graph_rows
from viewer.services.dataset_graph import GraphStructure, engine_over, read_bound, read_tables, resident_bytes, structure_of
from viewer.services.derived_views import DEADLINE_SECONDS, Abandoned, budget
from viewer.services.graph_paths import STEPS, Paths, PathsStoppedError, paths_table, shortest_paths
from workbench.arrow_answers import arrow_answer, arrow_body, part, with_metadata
from workbench.exceptions import NotFoundError, ServiceUnavailableError, UnprocessableError
from workbench.lancekit.answers import UNKEPT, AnswerKey, IfNoneMatch, keyed_reads, not_modified, request_digest, tagged
from workbench.lancekit.read_at import AtParam
from workbench.lancekit.read_summary import asked, cut
from workbench.media.deps import DatasetParam, StateDep
from workbench.media.state import AppState, dataset_handle


if TYPE_CHECKING:
    from workbench.build_slots import BuildSlots
    from workbench.lancekit.registry import DatasetHandle

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/graph", tags=["graph"])

#: How long one door's graph queries may run in all, the console's one query included: the engine's ``timeout``, which
#: it checks cooperatively, not as a hard limit (lance-csr `docs/api-reference.md` § Timeouts; measured on 0.20.0, a
#: cross join of two 2,000,000-row tables given 1 s stopped at 1.0 s). The derived views' deadline, so every view of a
#: dataset waits as long.
QUERY_SECONDS: Final = DEADLINE_SECONDS

#: What an answer says when its queries stopped at :data:`QUERY_SECONDS`.
_STOPPED = "the graph's query stopped at its deadline of {seconds:g} s"

#: The longest id of a node a request names: a graph's keys may be names, and are its writer's.
MOST_ID: Final = 1_024
type EntityId = Annotated[str, Field(max_length=MOST_ID)]
#: No node.
_NONE: Final = np.zeros(0, dtype=np.int64)
#: The most neighbours one expansion of an entity adds, and the most entities a request names as drawn or selected.
EXPANSION: Final = 100
MOST_SHOWN: Final = 5_000
_DEFAULT_LIMIT = 200
_MAX_LIMIT = 1000

#: Trailing ``LIMIT <n>`` (the only place a LIMIT can legally sit in a single
#: read statement). Matched case-insensitively at end-of-query.
_TRAILING_LIMIT = re.compile(r"(?is)\blimit\s+(\d+)\s*$")


def _enforce_limit(query: str, cap: int) -> str:
    """Guarantee the query returns at most ``cap`` rows.

    Clamps a user-supplied trailing ``LIMIT n`` down to ``cap``, so neither ``LIMIT 999999`` nor a query merely
    containing the substring "limit" (in a string literal, say) escapes the cap and pulls the whole table. Appends
    ``LIMIT cap`` when no trailing LIMIT is present.
    """
    trailing = _TRAILING_LIMIT.search(query)
    if trailing is None:
        return f"{query} LIMIT {cap}"
    n = min(int(trailing.group(1)), cap)
    return _TRAILING_LIMIT.sub(f"LIMIT {n}", query)


class _GraphResources(BaseModel):
    """A dataset's graph as kept: the console's engine and the structure every other door reads."""

    model_config = ConfigDict(arbitrary_types_allowed=True)

    engine: CypherEngine
    graph: GraphStructure
    #: What the bounded read left out of the tables, as a person reads it, or ``None`` when every row was read.
    cut: str | None
    #: What it holds, counted against the pod's one answer budget.
    size: int


class _Engine(BaseModel):
    """The engine a request is answered from, and the key of the tables it was built over."""

    model_config = ConfigDict(arbitrary_types_allowed=True)

    res: _GraphResources
    key: AnswerKey

    def door(self, if_none_match: str | None, *request: object) -> tuple[AnswerKey, Response | None]:
        """The key of one door's answer from this engine, and the 304 where the browser holds it. What the build's read
        left out is part of it: a deadline makes the same tables' build depend on how fast they were read, so an answer
        from a build that read more is never taken for one the browser holds."""
        key = AnswerKey(dataset=self.key.dataset, reads=self.key.reads, request=request_digest(self.key.request, self.res.cut, *request))
        return key, not_modified(key, if_none_match)


def _resources(state: AppState, handle: DatasetHandle, slots: BuildSlots) -> _Engine | None:
    """The pod's graph engine and lookups for the caller's dataset, or ``None`` if the graph isn't built.

    Existence is asked of the catalog per request (not read off the descriptor's startup
    table snapshot) so a KG built after the app started is served without a
    restart.

    Every table the engine is built from is opened AS THE CALLER before anything kept is served (a refusal propagates),
    and the versions of all of them key it (`workbench.lancekit.answers`), so a write to any one builds it again. Kept in
    the pod's one answer budget and built once however many ask for it cold: a build for one dataset never blocks a read
    of another. A cold build takes one of the viewer's derived build slots for its read and its build; the callers that
    ask while it is built wait for it and take none.

    Raises:
        BuildsBusy: The engine is cold and every derived build slot is taken (503 with Retry-After).
        ServiceUnavailableError: The pod keeps no answers, so it would build the engine for every door.
    """
    binding = handle.declared.graph
    if binding is None or not all(handle.has_table(name) for name in binding.tables()):
        return None
    answers = state.answers
    if answers.max_bytes == 0:
        raise ServiceUnavailableError(
            "this viewer keeps no answers (WORKBENCH_ANSWER_BYTES is 0), and a dataset's graph is answered only from its kept "
            "engine: give the viewer an answer budget (the chart's media.viewer.answerBytes)"
        )
    limit = read_bound(answers)
    opened, key = keyed_reads(handle, binding.tables(), "graph-engine", limit)

    def build() -> _GraphResources:
        with slots.acquire():
            tables, left_out = read_tables(binding, opened, budget(), limit)
            graph = structure_of(binding, tables)
            built = _GraphResources(engine=engine_over(binding, tables), graph=graph, cut=left_out, size=resident_bytes(tables, graph))
        if built.size > answers.most_kept:
            logger.warning(
                "the graph of %s is counted %d bytes, past the %d one kept answer may take, so it is served unkept and built again at its next door",
                handle.id,
                built.size,
                answers.most_kept,
            )
        return built

    res = answers.get_or_build(key, build, lambda built: built.size)
    return _Engine(res=res, key=key)


def _not_built(*parts: str) -> Response:
    """The answer of a dataset whose graph is not built: each part empty, ``built: false`` on the first."""
    tables = [part(pa.table({}), name) for name in parts] if parts else [pa.table({})]
    tables[0] = with_metadata(tables[0], built=False)
    return arrow_answer(*tables)


@router.get("/status", dependencies=[READS_DATASET])
def get_status(caller: CallerDep, state: StateDep, slots: DerivedSlotsDep, dataset: DatasetParam = None, at: AtParam = None) -> GraphStatusResponse:
    """Row counts for the explorer header, or ``built: false`` if the KG is absent."""
    asked("the whole graph, counted")
    engine = _resources(state, dataset_handle(state, dataset, caller, at=at), slots)
    if engine is None:
        return GraphStatusResponse(built=False)
    res = engine.res
    return GraphStatusResponse(
        built=True,
        entities=res.graph.size,
        relations=res.graph.ends.num_rows,
        mentions=res.graph.n_located,
        videos=res.graph.n_documents,
        cut=res.cut,
    )


class CypherRequest(BaseModel):
    """Body for the Cypher REPL endpoint."""

    query: str
    limit: int = _DEFAULT_LIMIT


@router.post("/cypher", dependencies=[READS_DATASET])
def run_cypher(caller: CallerDep, body: CypherRequest, state: StateDep, slots: DerivedSlotsDep, dataset: DatasetParam = None, at: AtParam = None) -> Response:
    """Run arbitrary read Cypher: one Arrow IPC stream, the engine's answer as it is, ``built`` and ``error`` in the
    metadata; an invalid query, a write and a query past :data:`QUERY_SECONDS` answer no columns with their ``error``
    (HTTP 200)."""
    engine = _resources(state, dataset_handle(state, dataset, caller, at=at), slots)
    if engine is None:
        return _not_built()
    res = engine.res
    raw = body.query.strip()
    asked(f"Cypher: {raw}")
    statements = [s for s in raw.split(";") if s.strip()]
    error: str | None = None
    if not raw:
        error = "Empty query."
    elif len(statements) > 1:
        error = "Only a single statement is allowed."
    if error is not None:
        return arrow_answer(with_metadata(pa.table({}), built=True, error=error))
    most = max(1, min(body.limit, _MAX_LIMIT))
    query = _enforce_limit(statements[0].strip(), most)
    try:
        result = res.engine.execute(query, timeout=QUERY_SECONDS)
    except TimeoutError:
        cut("deadline of a graph query", f"{QUERY_SECONDS:g} s")
        return arrow_answer(with_metadata(pa.table({}), built=True, error=_STOPPED.format(seconds=QUERY_SECONDS)))
    # What lance-csr raises for the query it was given (`docs/api-reference.md` § Exceptions): an invalid query, a
    # feature that parses but is not supported (a write among them), and a failure while it ran.
    except (ValueError, NotImplementedError, RuntimeError) as exc:
        return arrow_answer(with_metadata(pa.table({}), built=True, error=f"{type(exc).__name__}: {exc}"))
    if result.num_rows >= most:
        cut("rows a graph query answers", f"{most:,}")
    return arrow_answer(with_metadata(result, built=True))


@router.get("/search", dependencies=[READS_DATASET])
def search_entities(
    caller: CallerDep, q: str, state: StateDep, slots: DerivedSlotsDep, dataset: DatasetParam = None, at: AtParam = None, if_none_match: IfNoneMatch = None
) -> Response:
    """Entity-name substring matches (top 10 by mention count): one Arrow IPC stream of the entities' rows with their
    ``videos``, ``built`` in the metadata, tagged by the tables the engine was built over. ``q`` never hits Cypher."""
    engine = _resources(state, dataset_handle(state, dataset, caller, at=at), slots)
    if engine is None:
        return _not_built()
    needle = q.strip().lower()
    asked(f"entities named like “{needle}”, the 10 most mentioned")
    key, unchanged = engine.door(if_none_match, "search", needle)
    if unchanged is not None:
        return unchanged
    graph = engine.res.graph
    found = graph.named_like(needle, 10) if len(needle) >= 2 else graph.nodes(_NONE)
    return arrow_answer(with_metadata(_entities(found), built=True), headers=key.headers)


def _entities(nodes: pa.Table) -> pa.Table:
    """Nodes as the search and a node's panel name them."""
    return nodes.rename_columns(["entity_id", "name", "entity_type", "mention_count", "videos"])


def _graph_nodes(nodes: pa.Table) -> pa.Table:
    """Nodes as every graph answer names them."""
    return nodes.rename_columns(["id", "name", "type", "mentions", "videos"])


class _Deadline(BaseModel):
    """One door's deadline for all its graph queries, :data:`QUERY_SECONDS` from when it started."""

    at: float

    @classmethod
    def starting(cls) -> _Deadline:
        return cls(at=time.monotonic() + QUERY_SECONDS)

    def left(self) -> float:
        """The seconds the next query may run; ``0`` once the deadline passed, which the engine answers at once."""
        return max(0.0, self.at - time.monotonic())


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
    engine = _resources(state, dataset_handle(state, dataset, caller, at=at), slots)
    if engine is None:
        return _not_built("entity", "passages", "neighbors", "cooccur")
    asked(f"the entity {entity_id}, its passages and neighbours")
    key, unchanged = engine.door(if_none_match, "entity", entity_id)
    if unchanged is not None:
        return unchanged
    graph = engine.res.graph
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
    engine = _resources(state, dataset_handle(state, dataset, caller, at=at), slots)
    if engine is None:
        return _not_built("nodes", "edges")
    limit = max(1, min(limit, _MAX_LIMIT))
    asked(f"the {limit:,} entities that relate most to each other" if entity_id is None else f"the entity {entity_id} and its neighbours, at most {limit:,}")
    key, unchanged = engine.door(if_none_match, "subgraph", entity_id, limit)
    if unchanged is not None:
        return unchanged
    graph = engine.res.graph
    if entity_id is None:
        chosen = graph.overview(limit)
    else:
        seed = graph.numbers([entity_id])
        chosen = graph.around(int(seed[0]), limit) if seed[0] >= 0 else _NONE
    return arrow_answer(part(_graph_nodes(graph.nodes(chosen)), "nodes", built=True), part(graph.edges(chosen), "edges"), headers=key.headers)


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
    engine = _resources(state, dataset_handle(state, dataset, caller, at=at), slots)
    if engine is None:
        return _not_built("nodes", "edges")
    asked(f"the neighbours of the entity {body.entity_id}, the {body.limit:,} it relates most to that are not drawn yet")
    graph = engine.res.graph
    held = graph.numbers([body.entity_id, *body.shown])
    fresh = graph.beside(int(held[0]), held) if held[0] >= 0 else _NONE
    added = fresh[: body.limit]
    if len(fresh) > len(added):
        cut("neighbours one expansion adds", f"{body.limit:,} of {len(fresh):,}")
    edges = graph.edges(np.concatenate([added, held[held >= 0]]), touching=added)
    nodes = part(_graph_nodes(graph.nodes(added)), "nodes", built=True, more=len(fresh) - len(added))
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
    engine = await run_in_threadpool(lambda: _resources(state, dataset_handle(state, dataset, caller, at=at), slots))
    if engine is None:
        return _not_built("nodes", "edges", "paths")
    asked(f"the shortest paths from the entity {start} to {end}, at most {STEPS} steps")
    key, unchanged = engine.door(if_none_match, "paths", start, end)
    if unchanged is not None:
        return unchanged
    graph = engine.res.graph

    def answer(found: Paths, stopped: str | None = None) -> bytes:
        on_them = np.array(sorted({n for route in found.routes for n in route}), dtype=np.int64)
        return arrow_body(
            part(_graph_nodes(graph.nodes(on_them)), "nodes", built=True, steps=found.steps, total=found.total, most_steps=STEPS, **_short_of_all(stopped)),
            part(graph.edges(on_them), "edges"),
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
    """The entities a selection of the graph holds."""

    entity_ids: list[EntityId] = Field(min_length=1, max_length=MOST_SHOWN)


@router.post("/rows", dependencies=[READS_DATASET])
def rows_of(caller: CallerDep, body: RowsRequest, state: StateDep, slots: DerivedSlotsDep, dataset: DatasetParam = None, at: AtParam = None) -> Response:
    """The dataset's own rows a selection of entities is found in (`viewer.services.graph_rows`), by their ``_rowid``, for
    the panels to list, light and send: one Arrow IPC stream, by document and in the order the passages run,
    ``passages`` (how many they have) and ``cut`` (why not every one was looked for) in the metadata."""
    until = time.monotonic() + QUERY_SECONDS
    handle = dataset_handle(state, dataset, caller, at=at)
    engine = _resources(state, handle, slots)
    empty = pa.table({"_rowid": pa.array([], pa.int64())})
    if engine is None:
        return arrow_answer(with_metadata(empty, built=False), headers=dict(UNKEPT))
    search = handle.declared.search
    if search is None:
        why = "the dataset declares no rows a passage could be found in"
        return arrow_answer(with_metadata(empty, built=True, passages=0, cut=why), headers=dict(UNKEPT))
    asked(f"the rows that mention {f'the entity {body.entity_ids[0]}' if len(body.entity_ids) == 1 else f'any of {len(body.entity_ids):,} entities'}")
    graph = engine.res.graph
    nodes = graph.numbers(body.entity_ids)
    found = graph_rows.rows_of(
        graph,
        nodes[nodes >= 0],
        handle.declared,
        handle.dataset(search.row_table),
        passed=lambda: time.monotonic() >= until,
        seconds=QUERY_SECONDS,
    )
    rows = pa.table({"_rowid": pa.array(found.rowids, pa.int64())})
    return arrow_answer(with_metadata(rows, built=True, passages=found.passages, **_short_of_all(found.left_out)), headers=dict(UNKEPT))
