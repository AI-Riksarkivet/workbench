"""Knowledge-graph endpoints — lance-graph Cypher over the ``kg_*`` Lance tables.

The entities table comes from
the descriptor's ``graph`` capability (its value IS the entities table name);
the three sibling tables are derived by replacing its ``entities`` suffix with
``chunks`` / ``mentions`` / ``relationships`` (the KG adapter's naming
contract). A single :class:`lance_graph.CypherEngine` is built over pyarrow
snapshots of the four tables and cached PER APP (see :class:`_GraphCache`), keyed by
``(db path, entities-table version)`` — so a KG rebuild is picked up without a
server restart (the cache key changes), while repeat requests reuse the
engine and a cold build for one dataset never blocks a read of another. Every endpoint returns ``built: false`` when the capability is
undeclared or any table is absent.

``/cypher`` runs arbitrary read Cypher (the explorer's REPL); invalid queries
come back as a 200 with ``error`` set, not an HTTP failure. The ``q`` /
``entity_id`` inputs to the other routes are whitelisted before they are ever
inlined into a Cypher literal — entity ids are 16-char hex slugs.
"""

from __future__ import annotations

import logging
import re
import threading
import weakref
from collections import OrderedDict
from typing import TYPE_CHECKING, Annotated, Any, Final

import lance_graph as lg
import pyarrow as pa
import pyarrow.compute as pc
from fastapi import APIRouter, Query, Response
from pydantic import BaseModel, ConfigDict

from viewer.api.security import READS_DATASET, CallerDep
from viewer.schemas.graph import GraphStatusResponse
from workbench.arrow_answers import CLOSED_TEXT, arrow_answer, compute, constant, key_of, part, take_matching, with_metadata
from workbench.lancekit import capability_tables
from workbench.media.deps import DatasetParam, StateDep
from workbench.media.state import AppState, dataset_handle


if TYPE_CHECKING:
    from collections.abc import Callable

    from workbench.lancekit.descriptor import Declared
    from workbench.lancekit.registry import DatasetHandle

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/graph", tags=["graph"])

#: The graph capability's entities table always ends with this suffix; the
#: sibling tables replace it (``kg_entities`` → ``kg_chunks`` / ``kg_mentions``
#: / ``kg_relationships``) — the KG adapter's naming contract.
_ENTITIES_SUFFIX = capability_tables.GRAPH_ENTITIES_SUFFIX

# The kg_* tables' column names are the graph capability's writer-guaranteed contract (the LightRAG adapter always
# produces exactly these), NOT corpus schema: one definition, which the descriptor suggestion checks the tables by.
_ENTITY_ID_COL = capability_tables.ENTITY_ID
_ENTITY_NAME_COL = capability_tables.ENTITY_NAME
_ENTITY_TYPE_COL = capability_tables.ENTITY_TYPE
_ENTITY_MENTIONS_COL = capability_tables.ENTITY_MENTIONS
_CHUNK_ID_COL = capability_tables.CHUNK_ID
_CHUNK_DOC_COL = capability_tables.CHUNK_DOC
_MENTION_SOURCE_COL = capability_tables.MENTION_SOURCE
_MENTION_TARGET_COL = capability_tables.MENTION_TARGET
_REL_SOURCE_COL = capability_tables.RELATIONSHIP_SOURCE
_REL_TARGET_COL = capability_tables.RELATIONSHIP_TARGET
_REL_DESCRIPTION_COL = capability_tables.RELATIONSHIP_DESCRIPTION

#: entity_id is sha1(name)[:16] — 16 lowercase hex chars. Validated before any
#: Cypher interpolation so a crafted id can't break out of the single-quoted
#: literal (the same threat the doc_id whitelist guards elsewhere).
_ENTITY_ID = re.compile(r"^[0-9a-f]{16}$")

#: A Cypher-safe column identifier — descriptor-fed preset columns are matched
#: against this before they are inlined into a query.
_IDENTIFIER = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")

_DEFAULT_LIMIT = 200
_MAX_LIMIT = 1000

# Overview ranking preference — specific named entities (people/places/events)
# rank above orgs/works, which rank above abstract CONCEPT and OTHER. Within a
# tier, mention_count breaks the tie. Corpus content pending descriptor-ization
# (these are the LightRAG extraction's type labels, not schema names).
_OVERVIEW_TYPE_RANK: dict[str, int] = {
    "PERSON": 0,
    "GEO": 0,
    "EVENT": 0,
    "ORG": 1,
    "WORK": 2,
    "CONCEPT": 3,
    "OTHER": 4,
}

#: Trailing ``LIMIT <n>`` (the only place a LIMIT can legally sit in a single
#: read statement). Matched case-insensitively at end-of-query.
_TRAILING_LIMIT = re.compile(r"(?is)\blimit\s+(\d+)\s*$")


class GraphPresets(BaseModel):
    """Optional ``graph_presets`` extra field on the declared descriptor.

    Corpus content pending full descriptor-ization: today it carries only the
    kg-chunks column the clip cards show as their title (falls back to the doc
    key when unset).
    """

    clip_title_column: str | None = None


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


class _KgTables(BaseModel):
    """The four kg table names derived from the graph capability."""

    entities: str
    chunks: str
    mentions: str
    relationships: str


def _kg_tables(declared: Declared) -> _KgTables | None:
    target = declared.capabilities.get("graph")
    if target is None:
        return None
    entities = target.partition(".")[0]
    if not entities.endswith(_ENTITIES_SUFFIX):
        logger.warning("graph capability %r does not end with %r", entities, _ENTITIES_SUFFIX)
        return None
    prefix = entities[: -len(_ENTITIES_SUFFIX)]
    return _KgTables(
        entities=entities,
        chunks=f"{prefix}{capability_tables.GRAPH_CHUNKS_SUFFIX}",
        mentions=f"{prefix}{capability_tables.GRAPH_MENTIONS_SUFFIX}",
        relationships=f"{prefix}{capability_tables.GRAPH_RELATIONSHIPS_SUFFIX}",
    )


class _GraphResources(BaseModel):
    """Cached, request-shared graph handles and the tables derived once from them.

    Holds the live :class:`CypherEngine` (which keeps its four pyarrow tables alive), the entities with each one's
    count of documents (``nodes``: ``entity_id``, ``name``, ``entity_type``, ``mention_count`` as the entities table
    holds them, and ``videos``) and the relationships (``rels``: ``source``, ``target``, ``description``), so the
    non-Cypher routes (status, search, subgraph) are Arrow operations over tables in memory.
    """

    model_config = ConfigDict(arbitrary_types_allowed=True)

    engine: Any  # lance_graph.CypherEngine
    nodes: pa.Table
    rels: pa.Table
    n_mentions: int
    n_videos: int
    clip_title_column: str | None


#: Bound the KG engine cache — each built engine is ~hundreds of MB, so a
#: superseded version must not linger. Small: KGs rebuild rarely.
_CACHE_MAX = 2

#: Cache key: (dataset id, the versions of the four KG tables). A write to any of them changes the key, so a stale engine
#: is never served.
type _CacheKey = tuple[str, tuple[int, ...]]


class _GraphCache:
    """One app's KG engines, bounded, with SINGLE-FLIGHT PER KEY.

    *Per app*, not per module: ``create_viewer_app`` can build several apps over different ``AppState``s — the
    composition seam the codebase deliberately has — and a module-global cache would make them contend for one
    ``_CACHE_MAX`` budget while nothing released the ~370 MB engines when an app was torn down.

    *Its lock never wraps the BUILD*: one lock around a ~20 s ``_build_resources`` would make a cold build for dataset
    A block every ``/api/graph/*`` request for dataset B — including the cheap ``GET /status`` — for that whole window,
    each waiter holding a threadpool thread. With 40 workers, a handful of cold graph requests would starve every sync
    route in the process.

    So: a short guard around the dict operations ONLY, plus one lock per cache key. Concurrent first
    requests for the SAME key still collapse into one build (the thundering-herd guarantee, and the reason a plain
    ``setdefault`` is not enough); a build for another key
    runs in parallel.
    """

    def __init__(self, max_entries: int = _CACHE_MAX) -> None:
        self._entries: OrderedDict[_CacheKey, _GraphResources] = OrderedDict()
        self._locks: dict[_CacheKey, threading.Lock] = {}
        # Held only for dict reads/writes — NEVER across a build. That is the whole fix.
        self._guard = threading.Lock()
        self._max = max_entries

    def get_or_build(self, key: _CacheKey, build: Callable[[], _GraphResources]) -> _GraphResources:
        with self._guard:
            cached = self._entries.get(key)
            if cached is not None:
                self._entries.move_to_end(key)
                return cached
            lock = self._locks.setdefault(key, threading.Lock())
        with lock:
            with self._guard:
                # The winner of the race built it while we waited on ITS key's lock.
                cached = self._entries.get(key)
                if cached is not None:
                    return cached
            try:
                built = build()
            except BaseException:
                # Drop the key lock on failure too, so a transient error does not leave `_locks`
                # holding an entry for a key that has no engine.
                with self._guard:
                    self._locks.pop(key, None)
                raise
            with self._guard:
                # Publish and retire the key lock UNDER ONE GUARD. Retiring it first would open a
                # window in which a newly arriving thread finds neither the entry nor the lock,
                # mints a second lock, and runs a second ~20 s build.
                self._entries[key] = built
                while len(self._entries) > self._max:
                    self._entries.popitem(last=False)
                self._locks.pop(key, None)
            return built


#: Per-app caches, keyed by ``id(state)`` with a finalizer that drops the entry when the app's
#: ``AppState`` is collected — which is what makes an engine die with the app that built it.
#: ``id()`` rather than a ``WeakKeyDictionary`` because ``AppState`` is a Pydantic model and
#: therefore unhashable; the finalizer gives the same lifetime guarantee. It is deliberately NOT a
#: field on ``AppState``: that model lives in ``workbench`` and is shared with the search service
#: and the annotator, and the knowledge graph is a viewer-only concern.
_CACHES: dict[int, _GraphCache] = {}
_CACHES_GUARD = threading.Lock()


def _cache_for(state: AppState) -> _GraphCache:
    """This app's engine cache, created on first use and released with the app."""
    with _CACHES_GUARD:
        cache = _CACHES.get(id(state))
        if cache is None:
            cache = _GraphCache()
            _CACHES[id(state)] = cache
            weakref.finalize(state, _drop_cache, id(state))
        return cache


def _drop_cache(state_id: int) -> None:
    with _CACHES_GUARD:
        _CACHES.pop(state_id, None)


def _clip_title_column(declared: Declared) -> str | None:
    raw = (declared.model_extra or {}).get("graph_presets")
    if raw is None:
        return None
    column = GraphPresets.model_validate(raw).clip_title_column
    if column is not None and _IDENTIFIER.fullmatch(column) is None:
        # Config, not user input — but it ends up inlined in Cypher, so a
        # malformed value is dropped rather than interpolated.
        logger.warning("ignoring non-identifier graph_presets.clip_title_column %r", column)
        return None
    return column


def _build_resources(handle: DatasetHandle, names: _KgTables) -> _GraphResources:
    files = {
        "Entity": names.entities,
        "Chunk": names.chunks,
        "MENTIONS": names.mentions,
        "RELATIONSHIP": names.relationships,
    }
    tables = {label: handle.dataset(name).to_table() for label, name in files.items()}
    cfg = (
        lg.GraphConfigBuilder()
        .with_node_label("Entity", _ENTITY_ID_COL)
        .with_node_label("Chunk", _CHUNK_ID_COL)
        .with_relationship("MENTIONS", _MENTION_SOURCE_COL, _MENTION_TARGET_COL)
        .with_relationship("RELATIONSHIP", _REL_SOURCE_COL, _REL_TARGET_COL)
        .build()
    )
    engine = lg.CypherEngine(cfg, tables)

    chunks, mentions, relationships = tables["Chunk"], tables["MENTIONS"], tables["RELATIONSHIP"]
    # Each mention's document (the chunk it names), then how many distinct documents name each entity.
    docs = take_matching(mentions, key_of(mentions, [_MENTION_TARGET_COL]), chunks, key_of(chunks, [_CHUNK_ID_COL])).column(_CHUNK_DOC_COL)
    named = pa.table({"e": mentions.column(_MENTION_SOURCE_COL), "d": docs}).filter(compute("is_valid", docs))
    videos = named.group_by("e").aggregate([("d", "count_distinct")])
    entities = tables["Entity"].select([_ENTITY_ID_COL, _ENTITY_NAME_COL, _ENTITY_TYPE_COL, _ENTITY_MENTIONS_COL])
    counted = take_matching(entities, key_of(entities, [_ENTITY_ID_COL]), videos, key_of(videos, ["e"])).column("d_count_distinct")
    nodes = entities.append_column(pa.field("videos", pa.int64()), pc.fill_null(counted, 0).cast(pa.int64()))
    description = (
        relationships.column(_REL_DESCRIPTION_COL) if _REL_DESCRIPTION_COL in relationships.column_names else pa.nulls(relationships.num_rows, pa.string())
    )
    rels = pa.table(
        {"source": relationships.column(_REL_SOURCE_COL), "target": relationships.column(_REL_TARGET_COL), "description": pc.fill_null(description, "")}
    )
    return _GraphResources(
        engine=engine,
        nodes=nodes,
        rels=rels,
        n_mentions=mentions.num_rows,
        n_videos=len(compute("unique", chunks.column(_CHUNK_DOC_COL))),
        clip_title_column=_clip_title_column(handle.declared),
    )


def _resources(state: AppState, handle: DatasetHandle) -> _GraphResources | None:
    """This APP's cached graph engine + lookups, or ``None`` if the graph isn't built.

    Existence is asked of the catalog per request (not read off the descriptor's startup
    table snapshot) so a KG built after the app started is served without a
    restart.

    ``state`` is what the cache hangs from: the engines are one app's resources, released when that
    app is (see :class:`_GraphCache`), and a build for one dataset never blocks a read of another.
    """
    names = _kg_tables(handle.declared)
    if names is None:
        return None
    all_names = (names.entities, names.chunks, names.mentions, names.relationships)
    if not all(handle.has_table(n) for n in all_names):
        return None
    # Every table the engine is built from is opened AS THE CALLER before anything cached is served: the cache is shared
    # by every caller of the app, and an engine is served only to a caller whose own open of each of its tables succeeded
    # in this request (a refusal propagates). The versions of all four key it, so a write to any one rebuilds it.
    versions = tuple(int(handle.dataset(n).version) for n in all_names)
    # Single-flight + bounded: the ~20s/~370MB build must not run N times under a
    # cold-start thundering herd, and superseded versions must not accumulate.
    return _cache_for(state).get_or_build((handle.id, versions), lambda: _build_resources(handle, names))


def _entity(res: _GraphResources, entity_id: str) -> pa.Table:
    """The entity ``entity_id`` names, as its row of the entities (none for an unknown id)."""
    return res.nodes.filter(compute("equal", res.nodes.column(_ENTITY_ID_COL), pa.scalar(entity_id)))


def _not_built(*parts: str) -> Response:
    """The answer of a dataset whose graph is not built: each part empty, ``built: false`` on the first."""
    tables = [part(pa.table({}), name) for name in parts] if parts else [pa.table({})]
    tables[0] = with_metadata(tables[0], built=False)
    return arrow_answer(*tables)


@router.get("/status", dependencies=[READS_DATASET])
def get_status(caller: CallerDep, state: StateDep, dataset: DatasetParam = None) -> GraphStatusResponse:
    """Row counts for the explorer header, or ``built: false`` if the KG is absent."""
    res = _resources(state, dataset_handle(state, dataset, caller))
    if res is None:
        return GraphStatusResponse(built=False)
    return GraphStatusResponse(
        built=True,
        entities=res.nodes.num_rows,
        relations=res.rels.num_rows,
        mentions=res.n_mentions,
        videos=res.n_videos,
    )


class CypherRequest(BaseModel):
    """Body for the Cypher REPL endpoint."""

    query: str
    limit: int = _DEFAULT_LIMIT


@router.post("/cypher", dependencies=[READS_DATASET])
def run_cypher(caller: CallerDep, body: CypherRequest, state: StateDep, dataset: DatasetParam = None) -> Response:
    """Run arbitrary read Cypher: one Arrow IPC stream, the engine's answer as it is, ``built`` and ``error`` in the
    metadata; an invalid query answers no columns with its ``error`` (HTTP 200)."""
    res = _resources(state, dataset_handle(state, dataset, caller))
    if res is None:
        return _not_built()
    raw = body.query.strip()
    statements = [s for s in raw.split(";") if s.strip()]
    error: str | None = None
    if not raw:
        error = "Empty query."
    elif len(statements) > 1:
        error = "Only a single statement is allowed."
    if error is not None:
        return arrow_answer(with_metadata(pa.table({}), built=True, error=error))
    query = _enforce_limit(statements[0].strip(), max(1, min(body.limit, _MAX_LIMIT)))
    try:
        result = res.engine.execute(query)
    except Exception as exc:
        return arrow_answer(with_metadata(pa.table({}), built=True, error=f"{type(exc).__name__}: {exc}"))
    return arrow_answer(with_metadata(result, built=True))


@router.get("/search", dependencies=[READS_DATASET])
def search_entities(caller: CallerDep, q: str, state: StateDep, dataset: DatasetParam = None) -> Response:
    """Entity-name substring matches (top 10 by mention count): one Arrow IPC stream of the entities' rows with their
    ``videos``, ``built`` in the metadata. ``q`` never hits Cypher."""
    res = _resources(state, dataset_handle(state, dataset, caller))
    if res is None:
        return _not_built()
    needle = q.strip().lower()
    nodes = res.nodes
    if len(needle) < 2:
        return arrow_answer(with_metadata(nodes.slice(0, 0), built=True))
    found = nodes.filter(compute("match_substring", compute("utf8_lower", nodes.column(_ENTITY_NAME_COL)), options=pc.MatchSubstringOptions(needle)))
    ranked = found.sort_by([(_ENTITY_MENTIONS_COL, "descending")]).slice(0, 10)
    return arrow_answer(with_metadata(ranked, built=True))


def _clips(res: _GraphResources, entity_id: str) -> pa.Table:
    """The chunks that mention the entity, as the engine answers them over the chunks table, named ``chunk_id``,
    ``doc_id``, ``start``, ``end``, ``text`` and ``title`` (the preset title column, else the doc id), by document and
    start."""
    title_part = f", c.{res.clip_title_column}" if res.clip_title_column else ""
    found = res.engine.execute(
        f"MATCH (e:Entity {{entity_id:'{entity_id}'}})-[:MENTIONS]->(c:Chunk) RETURN c.chunk_id, c.doc_id, c.start_s, c.end_s, c.text{title_part} LIMIT 40"
    )
    doc = found.column("c.doc_id")
    title = (
        compute("coalesce", found.column(f"c.{res.clip_title_column}").cast(pa.string()), doc.cast(pa.string()))
        if res.clip_title_column
        else doc.cast(pa.string())
    )
    clips = pa.table(
        {
            "chunk_id": found.column("c.chunk_id"),
            "doc_id": doc,
            "title": title,
            "start": found.column("c.start_s"),
            "end": found.column("c.end_s"),
            "text": pc.fill_null(found.column("c.text"), ""),
        }
    )
    return clips.sort_by([("doc_id", "ascending"), ("start", "ascending")])


def _neighbors(res: _GraphResources, entity_id: str) -> pa.Table:
    """The entity's relationship neighbours, out and in, as the engine answers them, each with its ``direction``."""
    found: list[pa.Table] = []
    for direction, pattern in (
        ("out", f"(a:Entity {{entity_id:'{entity_id}'}})-[r:RELATIONSHIP]->(b:Entity)"),
        ("in", f"(b:Entity)-[r:RELATIONSHIP]->(a:Entity {{entity_id:'{entity_id}'}})"),
    ):
        rows = res.engine.execute(f"MATCH {pattern} RETURN b.entity_id, b.name, b.entity_type, r.description LIMIT 30")
        named = pa.table(
            {
                "entity_id": rows.column("b.entity_id"),
                "name": rows.column("b.name"),
                "entity_type": pc.fill_null(rows.column("b.entity_type"), "OTHER"),
                "description": pc.fill_null(rows.column("r.description"), ""),
            }
        )
        found.append(constant(named, "direction", direction).cast(_NEIGHBORS))
    return pa.concat_tables(found)


#: The neighbours' columns as the panel reads them; ``direction`` a closed set.
_NEIGHBORS: Final = pa.schema(
    [
        pa.field("entity_id", pa.string()),
        pa.field("name", pa.string()),
        pa.field("entity_type", pa.string()),
        pa.field("description", pa.string()),
        pa.field("direction", CLOSED_TEXT),
    ]
)


@router.get("/entity/{entity_id}", dependencies=[READS_DATASET])
def get_entity(caller: CallerDep, entity_id: str, state: StateDep, dataset: DatasetParam = None) -> Response:
    """An entity's row, its clips, its relationship neighbours and its co-occurrences: four Arrow parts, ``entity`` (no
    row for an unknown or malformed id, and then no others), ``clips``, ``neighbors`` and ``cooccur``, ``built`` on the
    first.

    Clips, neighbours and co-occurrences are answered through the live :class:`CypherEngine` (the prod Cypher path). The
    Cypher preset strings below are corpus content pending descriptor-ization (they name the KG writer contract's
    columns, no corpus schema).
    """
    res = _resources(state, dataset_handle(state, dataset, caller))
    if res is None:
        return _not_built("entity", "clips", "neighbors", "cooccur")
    entity = _entity(res, entity_id) if _ENTITY_ID.match(entity_id) else res.nodes.slice(0, 0)
    if entity.num_rows == 0:
        empty = [part(pa.table({}), name) for name in ("clips", "neighbors", "cooccur")]
        return arrow_answer(part(entity.drop_columns(["videos"]), "entity", built=True), *empty)
    cooccur = res.engine.execute(
        f"MATCH (a:Entity {{entity_id:'{entity_id}'}})-[:MENTIONS]->(c:Chunk)"
        "<-[:MENTIONS]-(b:Entity) "
        f"WHERE b.entity_id <> '{entity_id}' "
        "RETURN b.entity_id, b.name, count(c.chunk_id) AS shared "
        "ORDER BY shared DESC LIMIT 12",
    ).rename_columns(["entity_id", "name", "shared"])
    return arrow_answer(
        part(entity.drop_columns(["videos"]), "entity", built=True),
        part(_clips(res, entity_id), "clips"),
        part(_neighbors(res, entity_id), "neighbors"),
        part(cooccur, "cooccur"),
    )


@router.get("/subgraph", dependencies=[READS_DATASET])
def get_subgraph(
    caller: CallerDep,
    state: StateDep,
    entity_id: str | None = None,
    # DECLARED, not clamped: `max(1, min(limit, _MAX_LIMIT))` below is the real bound and the
    # schema never said so.
    limit: Annotated[int, Query(ge=1, le=_MAX_LIMIT)] = 150,
    dataset: DatasetParam = None,
) -> Response:
    """Nodes and edges for the force-layout view: two Arrow parts, ``nodes`` (``id``, ``name``, ``type``, ``mentions``,
    ``videos``, the entities table's types) and ``edges`` (``source``, ``target``, ``description``), ``built`` on the
    first.

    No ``entity_id`` → overview (top ``limit`` entities by mention count + every
    relationship among them). With one → that entity plus its 1-hop relationship
    neighbourhood.
    """
    res = _resources(state, dataset_handle(state, dataset, caller))
    if res is None:
        return _not_built("nodes", "edges")
    limit = max(1, min(limit, _MAX_LIMIT))
    nodes, rels = res.nodes, res.rels
    ids = nodes.column(_ENTITY_ID_COL)

    if entity_id is not None:
        if not _ENTITY_ID.match(entity_id) or _entity(res, entity_id).num_rows == 0:
            chosen = nodes.slice(0, 0)
        else:
            seed = pa.scalar(entity_id)
            touching = compute("or", compute("equal", rels.column("source"), seed), compute("equal", rels.column("target"), seed))
            near = pa.concat_arrays(
                [pa.array([entity_id], ids.type), *rels.filter(touching).column("source").chunks, *rels.filter(touching).column("target").chunks]
            ).unique()
            around = nodes.filter(compute("is_in", ids, options=pc.SetLookupOptions(value_set=near)))
            # The entity itself first, then its neighbours by mention count.
            ranked = around.append_column("_other", compute("not_equal", around.column(_ENTITY_ID_COL), seed))
            chosen = ranked.sort_by([("_other", "ascending"), (_ENTITY_MENTIONS_COL, "descending")]).slice(0, limit).drop_columns(["_other"])
    else:
        # Default overview: surface NAMED entities first, not the generic
        # abstractions that dominate by raw mention count. Rank by a coarse
        # type preference, then mention_count within each tier — so the first
        # thing a user sees is people/places/events/orgs, not CONCEPT/OTHER.
        tiers = pa.array(list(_OVERVIEW_TYPE_RANK.values()), pa.int32())
        at = compute(
            "index_in",
            pc.fill_null(nodes.column(_ENTITY_TYPE_COL), "OTHER"),
            options=pc.SetLookupOptions(value_set=pa.array(list(_OVERVIEW_TYPE_RANK), pa.string())),
        )
        tier = pc.fill_null(tiers.take(at), 9)
        ranked = nodes.append_column("_tier", tier)
        chosen = ranked.sort_by([("_tier", "ascending"), (_ENTITY_MENTIONS_COL, "descending")]).slice(0, limit).drop_columns(["_tier"])

    kept = chosen.column(_ENTITY_ID_COL).combine_chunks()
    among = rels.filter(
        compute(
            "and",
            compute("is_in", rels.column("source"), options=pc.SetLookupOptions(value_set=kept)),
            compute("is_in", rels.column("target"), options=pc.SetLookupOptions(value_set=kept)),
        )
    )
    # Dedupe undirected: collapse both per-mention repeats AND a reversed pair, so an edge never renders twice in the
    # force layout; the first in the relationships' order is kept.
    src, tgt = among.column("source"), among.column("target")
    first = compute("less_equal", src, tgt)
    pair = compute("binary_join_element_wise", compute("if_else", first, src, tgt), compute("if_else", first, tgt, src), "\x1f")
    indexed = pa.table({"pair": pair, "i": pa.array(range(among.num_rows), pa.int64())})
    keep = indexed.group_by("pair", use_threads=False).aggregate([("i", "min")]).column("i_min")
    edges = among.take(keep.take(compute("sort_indices", keep))) if among.num_rows else among
    graph_nodes = chosen.rename_columns(["id", "name", "type", "mentions", "videos"])
    return arrow_answer(part(graph_nodes, "nodes", built=True), part(edges, "edges"))
