"""Knowledge-graph endpoints — lance-csr Cypher over the ``kg_*`` Lance tables.

The entities table comes from
the descriptor's ``graph`` capability (its value IS the entities table name);
the three sibling tables are derived by replacing its ``entities`` suffix with
``chunks`` / ``mentions`` / ``relationships`` (the KG adapter's naming
contract). A single :class:`lance_csr.CypherEngine` is built over pyarrow
snapshots of the four tables, read as every derived read is (`viewer.services.derived_views.read_spread`: at most
``STRUCTURE_ROWS`` rows of each, evenly spaced past it, the four within one deadline and one byte bound together,
:func:`read_bound`, in one of the viewer's derived build slots), and kept in the pod's answers (`workbench.lancekit.answers`), keyed by
the four tables as read — so a KG rebuild is picked up without a
server restart (the key changes), while repeat requests reuse the
engine and a cold build for one dataset never blocks a read of another. Every door answers from the kept engine: the
read's bound is derived from the most one kept answer may take, so a graph read at its bound fits it and is kept, and a
viewer that keeps no answers refuses the graph rather than building it for every door. A graph built from less than every row says so
on its status (``cut``); a mention naming a chunk the read left out joins none. Every endpoint returns ``built: false`` when the capability is
undeclared or any table is absent.

The engine is handed Arrow tables, never a URI or storage options: the tables are the caller's own opens, and an engine
that opened them itself would read as the pod, outside the caller's read (lance-csr refuses a dataset opened through a
namespace client for the same reason, `docs/lance.md` § Not supported). It builds no CSR (``use_csr`` off: our ids are
text, and a CSR needs integer endpoints, lance-csr `docs/csr.md`) and never writes one beside a source (``persist_csr``
off).

``/cypher`` runs arbitrary read Cypher (the explorer's REPL); an invalid query, a write and a query past
:data:`QUERY_SECONDS` come back as a 200 with ``error`` set and no rows, not an HTTP failure. The other routes put a
person's input into a query only as a bound ``$parameter``, never into its text, and each query they run is held to
the same deadline: an entity's parts the deadline left unanswered are answered empty, and the answer says it stopped.
"""

from __future__ import annotations

import logging
import re
import threading
import time
from typing import TYPE_CHECKING, Annotated, Any, Final

import numpy as np
import pyarrow as pa
import pyarrow.compute as pc
from fastapi import APIRouter, Query, Request, Response
from lance_csr import CypherEngine, GraphConfig
from pydantic import BaseModel, ConfigDict, Field
from starlette.concurrency import run_in_threadpool

from viewer.api.dependencies import DerivedSlotsDep
from viewer.api.security import READS_DATASET, CallerDep
from viewer.schemas.graph import GraphStatusResponse
from viewer.services.derived_views import DEADLINE_SECONDS, STRUCTURE_ROWS, Abandoned, Budget, ReadExtent, budget, read_spread
from viewer.services.graph_paths import STEPS, Paths, PathsStoppedError, paths_table, shortest_paths
from viewer.services.plain_rows import ROW_ID, SCAN_OPTIONS, quote_column
from workbench.arrow_answers import CLOSED_TEXT, arrow_answer, arrow_body, compute, constant, key_of, part, take_matching, with_metadata
from workbench.exceptions import NotFoundError, ServiceUnavailableError, UnprocessableError
from workbench.lancekit import capability_tables
from workbench.lancekit.answers import UNKEPT, AnswerKey, Answers, IfNoneMatch, held_bytes, keyed_reads, not_modified, request_digest, tagged
from workbench.lancekit.predicate import eq, or_
from workbench.lancekit.read_at import AtParam
from workbench.lancekit.read_summary import asked, cut, scan_batches
from workbench.media.deps import DatasetParam, StateDep
from workbench.media.state import AppState, dataset_handle


if TYPE_CHECKING:
    import lance

    from workbench.build_slots import BuildSlots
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
_REL_TYPE_COL = capability_tables.RELATIONSHIP_TYPE

#: entity_id is sha1(name)[:16] — 16 lowercase hex chars, the KG writer's contract; any other id names no entity.
_ENTITY_ID = re.compile(r"^[0-9a-f]{16}$")

#: How long one door's graph queries may run in all, the console's one query included: the engine's ``timeout``, which
#: it checks cooperatively, not as a hard limit (lance-csr `docs/api-reference.md` § Timeouts; measured on 0.20.0, a
#: cross join of two 2,000,000-row tables given 1 s stopped at 1.0 s). The derived views' deadline, so every view of a
#: dataset waits as long.
QUERY_SECONDS: Final = DEADLINE_SECONDS

#: What a kept engine holds resident for each byte of the buffers its tables reference (:func:`held_bytes`), as a
#: fraction. Measured 2026-12-20 on pylance 15.0.0, pyarrow 25.0.0 and lance-csr 0.20.0 (aarch64, the media image's
#: allocator settings), each build after a first one, the process's resident memory with the engine kept less with it
#: dropped: four tables of 400,000 entities, 600,000 relationships, 1,500,000 mentions and 400,000 chunks read to the
#: 96 MiB bound held 86.4 MiB of buffers and +100.7 MiB resident (1.17) in three runs; 1,000,000 entities with long names
#: and 1,000,000 relationships with long descriptions, 95.8 MiB of buffers and +97 to +113 MiB (1.01 to 1.18). The engine
#: itself added nothing measurable over its tables; what its queries leave resident stays after it is dropped, so it is
#: the process's, not the engine's.
RESIDENT_PER_HELD: Final = (5, 4)
#: The part of the most one kept answer may take (`workbench.lancekit.answers.Answers.most_kept`) the four tables' read
#: may hold, as a fraction. A read holds its bound (`viewer.services.derived_views.read_spread`) and counts each row's id,
#: which the engine drops, and the engine's own buffers beyond the read are each entity's count of documents, 8 bytes a
#: row: measured 2026-12-20 on the demo corpus's synthetic graph at budgets from 64 KiB to 4 MiB, what the engine
#: references was at most 1.008 of what its read counted (1.00 at 96 MiB), so at :data:`RESIDENT_PER_HELD` a graph read
#: to three quarters was counted at most 0.945 of the most kept.
READ_OF_KEPT: Final = (3, 4)

#: What an answer says when its queries stopped at :data:`QUERY_SECONDS`.
_STOPPED = "the graph's query stopped at its deadline of {seconds:g} s"

#: A Cypher-safe column identifier — descriptor-fed preset columns are matched
#: against this before they are inlined into a query (a parameter binds a value, never a property name).
_IDENTIFIER = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")

#: The most neighbours one expansion of an entity adds, and the most entities a request names as drawn or selected.
EXPANSION: Final = 100
MOST_SHOWN: Final = 5_000
#: The most clips a selection's rows are looked for by: as many rows as the atlas's door answers of one selection.
MOST_CLIPS: Final = 1_000
#: How far apart, in seconds, a clip's start and a row's may lie and be one moment: what a float32 column rounds.
_SAME_MOMENT: Final = 0.01
_DEFAULT_LIMIT = 200
_MAX_LIMIT = 1000

#: The entity types an overview starts from last: generic abstractions, which an extraction relates to nearly everything
#: (the LightRAG extraction's type labels, not schema names). Between entities linked alike, the named ones come first.
_GENERIC_TYPES: Final = ("CONCEPT", "OTHER")
#: The fewest entities one round of an overview's growth adds (:func:`_overview`): the first ones around its start.
_OVERVIEW_ROUND: Final = 8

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
    holds them, and ``videos``) and the relationships (``rels``: ``source``, ``target``, and ``description`` and ``type``
    where the relationships hold them), so the non-Cypher routes (status, search, subgraph) are Arrow operations over tables in
    memory.
    """

    model_config = ConfigDict(arbitrary_types_allowed=True)

    engine: CypherEngine
    nodes: pa.Table
    rels: pa.Table
    n_mentions: int
    n_videos: int
    clip_title_column: str | None
    #: What the bounded read left out of the four tables, as a person reads it, or ``None`` when every row was read.
    cut: str | None
    #: What it holds, counted against the pod's one answer budget (`workbench.lancekit.answers`): every buffer the four
    #: tables as read and the two derived from them reference, each once (the engine keeps the four alive without copying
    #: them, and the two share their columns), at :data:`RESIDENT_PER_HELD` (`docs/design/data-path.md` §6).
    size: int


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


#: The graph's four tables by the label the engine knows each by, and the word a person reads it as, in the order they
#: are read and so spend the one byte budget: what the graph draws (entities, then their relationships) before what an
#: entity's panel lists (its mentions, then the chunks, whose text is most of the bytes).
_LABELS: Final = (("Entity", "entities"), ("RELATIONSHIP", "relationships"), ("MENTIONS", "mentions"), ("Chunk", "chunks"))


def read_bound(answers: Answers) -> int:
    """The most bytes of values the four tables' read holds together: :data:`READ_OF_KEPT` of the most one kept answer
    may take, so a graph read to it is kept (and never past the derived reads' own ``READ_BYTES``)."""
    part, whole = READ_OF_KEPT
    return answers.most_kept * part // whole


def _read_tables(names: _KgTables, opened: dict[str, lance.LanceDataset], within: Budget, limit: int) -> tuple[dict[str, pa.Table], str | None]:
    """The four tables, each read whole or as an even sample of at most :data:`STRUCTURE_ROWS` rows, every column of
    each (the console reads any property), the four within ``within`` and ``limit`` bytes of values together; and what
    the reads left out, or ``None``.

    Raises:
        ServiceUnavailableError: The deadline passed before a single row of any table was read.
        ValidationError: A table, at the version read, lacks a column the graph is drawn from.
    """
    files = {"Entity": names.entities, "Chunk": names.chunks, "MENTIONS": names.mentions, "RELATIONSHIP": names.relationships}
    tables: dict[str, pa.Table] = {}
    extents: dict[str, ReadExtent] = {}
    held = 0
    for label, word in _LABELS:
        ds = opened[files[label]]
        capability_tables.require_columns(files[label], int(ds.version), ds.schema.names, capability_tables.GRAPH_TABLES[word])
        read, extents[word] = read_spread(ds, {f.name: quote_column(f.name) for f in ds.schema}, STRUCTURE_ROWS, within=within, held=held, limit=limit)
        held += read.nbytes
        tables[label] = read.drop_columns([ROW_ID])
    return tables, _left_out(extents)


def _left_out(extents: dict[str, ReadExtent]) -> str | None:
    """What the reads in ``extents`` left out, as a person reads it: each table read in part, then why."""
    short = {word: extent for word, extent in extents.items() if extent.sampled}
    if not short:
        return None
    tables = ", ".join(f"{word} {extent.read:,} of {extent.total:,} rows" for word, extent in short.items())
    why = dict.fromkeys(extent.cut or f"a table is read as an even sample of at most {STRUCTURE_ROWS:,} rows" for extent in short.values())
    return f"{tables} read; {'; '.join(why)}"


def _build_resources(handle: DatasetHandle, names: _KgTables, opened: dict[str, lance.LanceDataset], within: Budget, limit: int) -> _GraphResources:
    tables, cut = _read_tables(names, opened, within, limit)
    cfg = (
        GraphConfig.builder()
        .node_table("Entity", _ENTITY_ID_COL)
        .node_table("Chunk", _CHUNK_ID_COL)
        .rel_table("MENTIONS", "Entity", "Chunk", _MENTION_SOURCE_COL, _MENTION_TARGET_COL)
        .rel_table("RELATIONSHIP", "Entity", "Entity", _REL_SOURCE_COL, _REL_TARGET_COL)
        .build()
    )
    engine = CypherEngine(cfg, tables)

    chunks, mentions, relationships = tables["Chunk"], tables["MENTIONS"], tables["RELATIONSHIP"]
    # Each mention's document (the chunk it names), then how many distinct documents name each entity.
    # Only the document column is taken, so a mention copies its chunk's document and never its text.
    found = take_matching(mentions, key_of(mentions, [_MENTION_TARGET_COL]), chunks.select([_CHUNK_DOC_COL]), key_of(chunks, [_CHUNK_ID_COL]))
    docs = found.column(_CHUNK_DOC_COL)
    named = pa.table({"e": mentions.column(_MENTION_SOURCE_COL), "d": docs}).filter(compute("is_valid", docs))
    videos = named.group_by("e").aggregate([("d", "count_distinct")])
    entities = tables["Entity"].select([_ENTITY_ID_COL, _ENTITY_NAME_COL, _ENTITY_TYPE_COL, _ENTITY_MENTIONS_COL])
    counted = take_matching(entities, key_of(entities, [_ENTITY_ID_COL]), videos, key_of(videos, ["e"])).column("d_count_distinct")
    nodes = entities.append_column(pa.field("videos", pa.int64()), pc.fill_null(counted, 0).cast(pa.int64()))
    # The relationships' own columns, never a copy: a missing description is filled on the few edges a door answers.
    rels = pa.table(
        {
            "source": relationships.column(_REL_SOURCE_COL),
            "target": relationships.column(_REL_TARGET_COL),
            **{
                name: relationships.column(column)
                for name, column in (("description", _REL_DESCRIPTION_COL), ("type", _REL_TYPE_COL))
                if column in relationships.column_names
            },
        }
    )
    resident, held = RESIDENT_PER_HELD
    return _GraphResources(
        engine=engine,
        nodes=nodes,
        rels=rels,
        n_mentions=mentions.num_rows,
        n_videos=len(compute("unique", chunks.column(_CHUNK_DOC_COL))),
        clip_title_column=_clip_title_column(handle.declared),
        cut=cut,
        size=held_bytes(*tables.values(), nodes, rels) * resident // held,
    )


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
    and the versions of all four key it (`workbench.lancekit.answers`), so a write to any one builds it again. Kept in
    the pod's one answer budget and built once however many ask for it cold: a build for one dataset never blocks a read
    of another. A cold build takes one of the viewer's derived build slots for its read and its build; the callers that
    ask while it is built wait for it and take none.

    Raises:
        BuildsBusy: The engine is cold and every derived build slot is taken (503 with Retry-After).
        ServiceUnavailableError: The pod keeps no answers, so it would build the engine for every door.
    """
    names = _kg_tables(handle.declared)
    if names is None:
        return None
    all_names = (names.entities, names.chunks, names.mentions, names.relationships)
    if not all(handle.has_table(n) for n in all_names):
        return None
    answers = state.answers
    if answers.max_bytes == 0:
        raise ServiceUnavailableError(
            "this viewer keeps no answers (WORKBENCH_ANSWER_BYTES is 0), and a knowledge graph is answered only from its kept "
            "engine: give the viewer an answer budget (the chart's media.viewer.answerBytes)"
        )
    limit = read_bound(answers)
    opened, key = keyed_reads(handle, all_names, "graph-engine", limit)

    def build() -> _GraphResources:
        with slots.acquire():
            built = _build_resources(handle, names, opened, budget(), limit)
        if built.size > answers.most_kept:
            logger.warning(
                "the knowledge graph of %s is counted %d bytes, past the %d one kept answer may take, so it is served unkept and built again at its next door",
                handle.id,
                built.size,
                answers.most_kept,
            )
        return built

    res = answers.get_or_build(key, build, lambda built: built.size)
    return _Engine(res=res, key=key)


def _entity(res: _GraphResources, entity_id: str) -> pa.Table:
    """The entity ``entity_id`` names, as its row of the entities (none for an unknown id)."""
    return res.nodes.filter(compute("equal", res.nodes.column(_ENTITY_ID_COL), pa.scalar(entity_id)))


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
        entities=res.nodes.num_rows,
        relations=res.rels.num_rows,
        mentions=res.n_mentions,
        videos=res.n_videos,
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
    nodes = engine.res.nodes
    if len(needle) < 2:
        return arrow_answer(with_metadata(nodes.slice(0, 0), built=True), headers=key.headers)
    found = nodes.filter(compute("match_substring", compute("utf8_lower", nodes.column(_ENTITY_NAME_COL)), options=pc.MatchSubstringOptions(needle)))
    ranked = found.sort_by([(_ENTITY_MENTIONS_COL, "descending")]).slice(0, 10)
    return arrow_answer(with_metadata(ranked, built=True), headers=key.headers)


class _Deadline(BaseModel):
    """One door's deadline for all its graph queries, :data:`QUERY_SECONDS` from when it started."""

    at: float

    @classmethod
    def starting(cls) -> _Deadline:
        return cls(at=time.monotonic() + QUERY_SECONDS)

    def left(self) -> float:
        """The seconds the next query may run; ``0`` once the deadline passed, which the engine answers at once."""
        return max(0.0, self.at - time.monotonic())


def _clips(res: _GraphResources, entity_id: str, within: _Deadline) -> pa.Table:
    """The chunks that mention the entity, as the engine answers them over the chunks table, named ``chunk_id``,
    ``doc_id``, ``start``, ``end``, ``text`` and ``title`` (the preset title column, else the doc id), by document and
    start.

    Raises:
        TimeoutError: The query ran past ``within``.
    """
    title_part = f", c.{res.clip_title_column}" if res.clip_title_column else ""
    found = res.engine.execute(
        f"MATCH (e:Entity {{entity_id: $id}})-[:MENTIONS]->(c:Chunk) RETURN c.chunk_id, c.doc_id, c.start_s, c.end_s, c.text{title_part} "
        "ORDER BY c.doc_id, c.start_s, c.chunk_id LIMIT 40",
        {"id": entity_id},
        timeout=within.left(),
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


def _neighbors(res: _GraphResources, entity_id: str, within: _Deadline) -> pa.Table:
    """The entity's relationship neighbours, out and in, as the engine answers them, each once a ``direction`` however many
    relationships join the two that way, with what those say.

    Raises:
        TimeoutError: A query ran past ``within``.
    """
    found: list[pa.Table] = []
    for direction, pattern in (
        ("out", "(a:Entity {entity_id: $id})-[r:RELATIONSHIP]->(b:Entity)"),
        ("in", "(b:Entity)-[r:RELATIONSHIP]->(a:Entity {entity_id: $id})"),
    ):
        rows = res.engine.execute(
            f"MATCH {pattern} RETURN b.entity_id, b.name, b.entity_type, collect(DISTINCT r.description) AS said ORDER BY b.name, b.entity_id LIMIT 30",
            {"id": entity_id},
            timeout=within.left(),
        )
        named = pa.table(
            {
                "entity_id": rows.column("b.entity_id"),
                "name": rows.column("b.name"),
                "entity_type": pc.fill_null(rows.column("b.entity_type"), "OTHER"),
                "description": pc.fill_null(compute("binary_join", rows.column("said"), "; "), ""),
            }
        )
        found.append(constant(named, "direction", direction).cast(_NEIGHBORS))
    return pa.concat_tables(found)


def _cooccur(res: _GraphResources, entity_id: str, within: _Deadline) -> pa.Table:
    """The entities that share a chunk with the entity, the most shared first.

    Raises:
        TimeoutError: The query ran past ``within``.
    """
    return res.engine.execute(
        "MATCH (a:Entity {entity_id: $id})-[:MENTIONS]->(c:Chunk)<-[:MENTIONS]-(b:Entity) "
        "WHERE b.entity_id <> $id "
        "RETURN b.entity_id, b.name, count(c.chunk_id) AS shared "
        "ORDER BY shared DESC, b.entity_id LIMIT 12",
        {"id": entity_id},
        timeout=within.left(),
    ).rename_columns(["entity_id", "name", "shared"])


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

#: An entity's parts the engine answers, in the order they are asked: each one's name and how it is read.
_ENTITY_PARTS: Final = (("clips", _clips), ("neighbors", _neighbors), ("cooccur", _cooccur))


@router.get("/entity/{entity_id}", dependencies=[READS_DATASET])
def get_entity(
    caller: CallerDep,
    entity_id: str,
    state: StateDep,
    slots: DerivedSlotsDep,
    dataset: DatasetParam = None,
    at: AtParam = None,
    if_none_match: IfNoneMatch = None,
) -> Response:
    """An entity's row, its clips, its relationship neighbours and its co-occurrences: four Arrow parts, ``entity`` (no
    row for an unknown or malformed id, and then no others), ``clips``, ``neighbors`` and ``cooccur``, ``built`` on the
    first.

    Clips, neighbours and co-occurrences are answered through the live :class:`CypherEngine`, in that order, within
    one :data:`QUERY_SECONDS`: a part the deadline stopped, and every part after it, is answered with no rows, and the
    ``entity`` part says so in its ``cut``, as a derived view says what it cut. Such an answer is not tagged, so the
    browser asks again rather than keep it. The Cypher preset strings are corpus content pending descriptor-ization
    (they name the KG writer contract's columns, no corpus schema).
    """
    engine = _resources(state, dataset_handle(state, dataset, caller, at=at), slots)
    if engine is None:
        return _not_built("entity", "clips", "neighbors", "cooccur")
    asked(f"the entity {entity_id}, its clips and neighbours")
    key, unchanged = engine.door(if_none_match, "entity", entity_id)
    if unchanged is not None:
        return unchanged
    res = engine.res
    entity = _entity(res, entity_id) if _ENTITY_ID.match(entity_id) else res.nodes.slice(0, 0)
    if entity.num_rows == 0:
        empty = [part(pa.table({}), name) for name, _ in _ENTITY_PARTS]
        return arrow_answer(part(entity.drop_columns(["videos"]), "entity", built=True), *empty, headers=key.headers)
    within = _Deadline.starting()
    answered: list[pa.Table] = []
    for name, read in _ENTITY_PARTS:
        try:
            answered.append(part(read(res, entity_id, within), name))
        except TimeoutError:
            break
    if len(answered) == len(_ENTITY_PARTS):
        return arrow_answer(part(entity.drop_columns(["videos"]), "entity", built=True), *answered, headers=key.headers)
    unanswered = [part(pa.table({}), name) for name, _ in _ENTITY_PARTS[len(answered) :]]
    cut("deadline of a graph query", f"{QUERY_SECONDS:g} s")
    head = part(entity.drop_columns(["videos"]), "entity", built=True, cut=_STOPPED.format(seconds=QUERY_SECONDS))
    return arrow_answer(head, *answered, *unanswered, headers=dict(UNKEPT))


def _overview(nodes: pa.Table, rels: pa.Table, limit: int) -> pa.Table:
    """The ``limit`` entities an overview draws, those that relate to each other: grown from the entity with the most
    relationships, each round (which at most doubles what is chosen) taking the entities with the most relationships to
    those chosen so far, then the most in all, then the most mentioned, so every one added is joined to one before it.
    Where nothing left relates to what is chosen, the growth starts again from the best related of the rest; the
    entities that relate to nothing fill only what the bound then leaves, the most mentioned first."""
    ids = nodes.column(_ENTITY_ID_COL)
    lookup = pc.SetLookupOptions(value_set=ids.combine_chunks())
    source, target = (pc.fill_null(compute("index_in", rels.column(end), options=lookup), -1).to_numpy() for end in ("source", "target"))
    joins = (source >= 0) & (target >= 0) & (source != target)
    source, target = source[joins], target[joins]
    total = nodes.num_rows
    degree = np.bincount(np.concatenate([source, target]), minlength=total)
    mentions = pc.fill_null(nodes.column(_ENTITY_MENTIONS_COL), 0).to_numpy()
    kinds = pc.fill_null(nodes.column(_ENTITY_TYPE_COL), _GENERIC_TYPES[-1])
    generic = compute("is_in", kinds, options=pc.SetLookupOptions(value_set=pa.array(_GENERIC_TYPES, kinds.type))).to_numpy()

    taken = np.zeros(total, dtype=bool)
    order: list[np.ndarray] = []
    room = min(limit, total)
    while room > 0:
        links = np.bincount(target[taken[source]], minlength=total) + np.bincount(source[taken[target]], minlength=total)
        links[taken] = 0
        if links.any():
            open_to, size = np.flatnonzero(links), max(_OVERVIEW_ROUND, int(taken.sum()))
        else:
            open_to = np.flatnonzero(~taken & (degree > 0))
            # Nothing is chosen yet, or what is chosen relates to nothing left: a quarter of the room starts afresh, the
            # rest is theirs to fill.
            size = max(1, room // 4) if taken.any() else 1
        if open_to.size == 0:
            open_to, size = np.flatnonzero(~taken), room
        ranked = open_to[np.lexsort((-mentions[open_to], -degree[open_to], generic[open_to], -links[open_to]))][: min(size, room)]
        taken[ranked] = True
        order.append(ranked)
        room -= ranked.size
    return nodes.take(pa.array(np.concatenate(order) if order else np.zeros(0, dtype=np.int64)))


def _in(column: pa.ChunkedArray, ids: pa.Array) -> pa.ChunkedArray:
    """Whether each value of ``column`` is one of ``ids``."""
    return compute("is_in", column, options=pc.SetLookupOptions(value_set=ids))


def _short_of_all(why: str | None) -> dict[str, str]:
    """``cut`` in an answer's metadata, said only where something was left out."""
    return {} if why is None else {"cut": why}


def _edges_among(rels: pa.Table, kept: pa.Array, *, touching: pa.Array | None = None) -> pa.Table:
    """The edges between the entities ``kept`` names (with an end in ``touching``, where given), as every graph answer has
    them: ``source``, ``target``, ``description``, ``type`` and ``weight``, a pair of entities once, by the first
    relationship between them in the table's order, with how many it stands for."""
    among = rels.filter(compute("and", _in(rels.column("source"), kept), _in(rels.column("target"), kept)))
    if touching is not None:
        among = among.filter(compute("or", _in(among.column("source"), touching), _in(among.column("target"), touching)))
    # Dedupe undirected: collapse both per-mention repeats AND a reversed pair, so an edge never renders twice in the
    # force layout; the first in the relationships' order is kept.
    src, tgt = among.column("source"), among.column("target")
    first = compute("less_equal", src, tgt)
    pair = compute("binary_join_element_wise", compute("if_else", first, src, tgt), compute("if_else", first, tgt, src), "\x1f")
    indexed = pa.table({"pair": pair, "i": pa.array(range(among.num_rows), pa.int64())})
    pairs = indexed.group_by("pair", use_threads=False).aggregate([("i", "min"), ("i", "count")]).sort_by("i_min")
    picked = among.take(pairs.column("i_min")) if among.num_rows else among

    def words(name: str) -> pa.Array | pa.ChunkedArray:
        """The edges' text in ``name``, empty where the relationships hold none."""
        return pc.fill_null(picked.column(name).cast(pa.string()), "") if name in picked.column_names else pa.array([""] * picked.num_rows, pa.string())

    return pa.table(
        {
            "source": picked.column("source"),
            "target": picked.column("target"),
            "description": words("description"),
            "type": words("type"),
            "weight": pairs.column("i_count").cast(pa.float64()),
        }
    )


def _graph_nodes(entities: pa.Table) -> pa.Table:
    """Entities as every graph answer names its nodes."""
    return entities.rename_columns(["id", "name", "type", "mentions", "videos"])


@router.get("/subgraph", dependencies=[READS_DATASET])
def get_subgraph(
    caller: CallerDep,
    state: StateDep,
    slots: DerivedSlotsDep,
    entity_id: str | None = None,
    # DECLARED, not clamped: `max(1, min(limit, _MAX_LIMIT))` below is the real bound and the
    # schema never said so.
    limit: Annotated[int, Query(ge=1, le=_MAX_LIMIT)] = 150,
    dataset: DatasetParam = None,
    at: AtParam = None,
    if_none_match: IfNoneMatch = None,
) -> Response:
    """Nodes and edges for the force-layout view: two Arrow parts, ``nodes`` (``id``, ``name``, ``type``, ``mentions``,
    ``videos``, the entities table's types) and ``edges`` (``source``, ``target``, ``description``, ``type``, ``weight``),
    ``built`` on the first. An edge is a pair of entities: the first relationship between them in the table's order, its
    type (empty where the table holds none) and how many relationships it stands for.

    No ``entity_id`` → overview (the ``limit`` entities that relate most to each other, :func:`_overview`, and every
    relationship among them). With one → that entity plus its 1-hop relationship
    neighbourhood.
    """
    engine = _resources(state, dataset_handle(state, dataset, caller, at=at), slots)
    if engine is None:
        return _not_built("nodes", "edges")
    limit = max(1, min(limit, _MAX_LIMIT))
    asked(f"the {limit:,} entities that relate most to each other" if entity_id is None else f"the entity {entity_id} and its neighbours, at most {limit:,}")
    key, unchanged = engine.door(if_none_match, "subgraph", entity_id, limit)
    if unchanged is not None:
        return unchanged
    res = engine.res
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
        chosen = _overview(nodes, rels, limit)

    edges = _edges_among(rels, chosen.column(_ENTITY_ID_COL).combine_chunks())
    return arrow_answer(part(_graph_nodes(chosen), "nodes", built=True), part(edges, "edges"), headers=key.headers)


class NeighboursRequest(BaseModel):
    """An entity and those drawn beside it already."""

    entity_id: str = Field(max_length=64)
    #: The entities drawn: none of them is answered again, and the new ones' relationships to them are.
    shown: list[str] = Field(default_factory=list, max_length=MOST_SHOWN)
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
    nodes, rels = engine.res.nodes, engine.res.rels
    ids = nodes.column(_ENTITY_ID_COL)
    seed = pa.scalar(body.entity_id)
    ends = pa.concat_tables(
        [pa.table({"id": rels.column(other).filter(compute("equal", rels.column(end), seed))}) for end, other in (("source", "target"), ("target", "source"))]
    )
    held = pa.array([body.entity_id, *body.shown], pa.string())
    fresh = ends.filter(compute("invert", _in(ends.column("id"), held))).group_by("id").aggregate([("id", "count")])
    joined = take_matching(nodes, key_of(nodes, [_ENTITY_ID_COL]), fresh, key_of(fresh, ["id"])).column("id_count")
    near = nodes.append_column("links", joined).filter(compute("is_valid", joined))
    ranked = near.sort_by([("links", "descending"), (_ENTITY_MENTIONS_COL, "descending"), (_ENTITY_ID_COL, "ascending")])
    chosen = ranked.slice(0, body.limit).drop_columns(["links"])
    if near.num_rows > chosen.num_rows:
        cut("neighbours one expansion adds", f"{body.limit:,} of {near.num_rows:,}")
    added = chosen.column(_ENTITY_ID_COL).combine_chunks()
    kept = compute("unique", pa.concat_arrays([added.cast(pa.string()), held])).cast(ids.type)
    edges = _edges_among(rels, kept, touching=added)
    return arrow_answer(part(_graph_nodes(chosen), "nodes", built=True, more=near.num_rows - chosen.num_rows), part(edges, "edges"), headers=dict(UNKEPT))


@router.get("/paths", dependencies=[READS_DATASET])
async def paths_between(
    request: Request,
    caller: CallerDep,
    state: StateDep,
    slots: DerivedSlotsDep,
    start: Annotated[str, Query(alias="from", max_length=64)],
    end: Annotated[str, Query(alias="to", max_length=64)],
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
    res = engine.res

    def answer(found: Paths, stopped: str | None = None) -> bytes:
        entities = res.nodes.take(pa.array(sorted({n for route in found.routes for n in route}), pa.int64()))
        ids = res.nodes.column(_ENTITY_ID_COL)
        return arrow_body(
            part(_graph_nodes(entities), "nodes", built=True, steps=found.steps, total=found.total, most_steps=STEPS, **_short_of_all(stopped)),
            part(_edges_among(res.rels, entities.column(_ENTITY_ID_COL).combine_chunks()), "edges"),
            part(paths_table(found, lambda numbers: ids.take(pa.array(numbers, pa.int64())).combine_chunks()), "paths"),
        )

    def build(stop: threading.Event) -> bytes:
        within = budget(stop)
        ids = pc.SetLookupOptions(value_set=res.nodes.column(_ENTITY_ID_COL).combine_chunks())

        def numbered(values: pa.ChunkedArray | pa.Array) -> np.ndarray:
            return pc.fill_null(compute("index_in", values, options=ids), -1).to_numpy(zero_copy_only=False).astype(np.int64)

        ends = numbered(pa.array([start, end], res.nodes.schema.field(_ENTITY_ID_COL).type))
        for entity_id, number in zip((start, end), ends, strict=True):
            if number < 0:
                raise NotFoundError(f"the graph holds no entity {entity_id!r}")
        found = shortest_paths(numbered(res.rels.column("source")), numbered(res.rels.column("target")), res.nodes.num_rows, int(ends[0]), int(ends[1]), within)
        return answer(found)

    try:
        body = await state.answers.get_or_build_async(key, build, len, gone=request.is_disconnected, start=lambda: slots.acquire().release)
    except PathsStoppedError:
        cut("deadline of a graph query", f"{QUERY_SECONDS:g} s")
        return tagged(answer(Paths(), _STOPPED.format(seconds=QUERY_SECONDS)), None)
    except Abandoned as exc:
        raise ServiceUnavailableError("these paths were being searched for a caller who left; ask again", headers={"Retry-After": "1"}) from exc
    return tagged(body, key)


class _Clips:
    """The graph's clips a selection is looked for by, and which of them a row of the dataset is.

    A clip is the row of its document whose words it holds, whole or as the start of them: a graph's writer may keep only
    the first few hundred characters. In a timed dataset it is the one that also starts when the clip does, so two rows
    that say the same are told apart; elsewhere a clip shorter than :data:`CUT_CHARS` is no cut one, and must say it all.
    """

    #: The shortest text taken for the start of a longer one where no time tells which.
    CUT_CHARS: Final = 100

    def __init__(self, clips: list[dict[str, Any]], *, timed: bool) -> None:
        self.documents = list(dict.fromkeys(clip["doc"] for clip in clips))
        self._timed = timed
        self._of: dict[str, list[tuple[int, str, float]]] = {}
        for place, clip in enumerate(clips):
            self._of.setdefault(str(clip["doc"]), []).append((place, clip["text"] or "", clip["start"] or 0.0))

    def said_by(self, doc: object, text: str, start: float | None) -> list[int]:
        """The places of the clips the row of ``doc`` saying ``text`` (at ``start``) is."""
        return [
            place
            for place, words, at in self._of.get(str(doc), ())
            if (self._timed and start is not None and abs(at - start) < _SAME_MOMENT and text.startswith(words))
            or (not self._timed and (words == text or (len(words) >= self.CUT_CHARS and text.startswith(words))))
        ]


class RowsRequest(BaseModel):
    """The entities a selection of the graph holds."""

    entity_ids: list[str] = Field(min_length=1, max_length=MOST_SHOWN)


@router.post("/rows", dependencies=[READS_DATASET])
def rows_of(caller: CallerDep, body: RowsRequest, state: StateDep, slots: DerivedSlotsDep, dataset: DatasetParam = None, at: AtParam = None) -> Response:
    """The dataset's own rows a selection of entities is mentioned in, by their ``_rowid``, for the panels to list, light and
    send: one Arrow IPC stream, by document and in the order the clips run, ``clips`` (how many clips mention them) and
    ``cut`` (why not every one was looked for) in the metadata.

    A clip of the graph names its document and holds its words, and no key of the row it was made from, so a clip is the
    row of its document that says the same (:class:`_Clips`). At most :data:`MOST_CLIPS` clips are looked for, and the
    documents' rows are read until :data:`QUERY_SECONDS`.
    """
    handle = dataset_handle(state, dataset, caller, at=at)
    engine = _resources(state, handle, slots)
    empty = pa.table({"_rowid": pa.array([], pa.int64())})
    if engine is None:
        return arrow_answer(with_metadata(empty, built=False), headers=dict(UNKEPT))
    declared = handle.declared
    words = declared.display.body
    if declared.search is None or words is None:
        why = "the dataset names no text of its rows a clip could be found by"
        return arrow_answer(with_metadata(empty, built=True, clips=0, cut=why), headers=dict(UNKEPT))
    asked(f"the rows that mention {f'the entity {body.entity_ids[0]}' if len(body.entity_ids) == 1 else f'any of {len(body.entity_ids):,} entities'}")
    within = _Deadline.starting()
    match = "MATCH (e:Entity)-[:MENTIONS]->(c:Chunk) WHERE e.entity_id IN $ids"
    named: dict[str, Any] = {"ids": body.entity_ids}
    try:
        total = int(engine.res.engine.execute(f"{match} RETURN count(DISTINCT c.chunk_id) AS n", named, timeout=within.left()).column("n")[0].as_py())
        clips = engine.res.engine.execute(
            f"{match} RETURN DISTINCT c.chunk_id AS chunk, c.doc_id AS doc, c.start_s AS start, c.text AS text ORDER BY doc, start, chunk LIMIT {MOST_CLIPS}",
            named,
            timeout=within.left(),
        )
    except TimeoutError:
        cut("deadline of a graph query", f"{QUERY_SECONDS:g} s")
        return arrow_answer(with_metadata(empty, built=True, clips=0, cut=_STOPPED.format(seconds=QUERY_SECONDS)), headers=dict(UNKEPT))
    left_out = None
    if total > clips.num_rows:
        left_out = f"the first {MOST_CLIPS:,} of {total:,} clips are looked for"
        cut("clips a selection is looked for by", f"{MOST_CLIPS:,} of {total:,}")
    ds, key = handle.dataset(declared.search.row_table), declared.identity.doc_key
    time_column = declared.time.start if declared.time is not None and declared.time.start in ds.schema.names else None
    wanted = _Clips(clips.to_pylist(), timed=time_column is not None)
    #: Each row that is one of the clips, by where the first of those stands.
    found: dict[int, int] = {}
    matched: set[int] = set()
    columns = [key, words, *([time_column] if time_column is not None else [])]
    in_them = or_(*(eq(key, doc) for doc in wanted.documents)) if clips.num_rows else None
    for batch in scan_batches(ds, columns=columns, filter=in_them, with_row_id=True, **SCAN_OPTIONS) if in_them is not None else ():
        starts = batch.column(time_column).to_pylist() if time_column is not None else [None] * batch.num_rows
        for rowid, doc, text, start in zip(*(batch.column(name).to_pylist() for name in ("_rowid", key, words)), starts, strict=True):
            if places := wanted.said_by(doc, text or "", start):
                found[rowid] = places[0]
                matched.update(places)
        if within.left() == 0:
            left_out = f"the documents' rows were read until {QUERY_SECONDS:g} s"
            cut("deadline of a graph query", f"{QUERY_SECONDS:g} s")
            break
    if left_out is None and (unsaid := clips.num_rows - len(matched)):
        left_out = f"no row of the dataset holds the words of {unsaid:,} of the {clips.num_rows:,} clips"
    rows = pa.table({"_rowid": pa.array(sorted(found, key=lambda rowid: (found[rowid], rowid)), pa.int64())})
    return arrow_answer(with_metadata(rows, built=True, clips=total, **_short_of_all(left_out)), headers=dict(UNKEPT))
