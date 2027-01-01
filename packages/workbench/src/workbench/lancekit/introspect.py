"""Runtime table/schema/index discovery — the *discovered* half of the descriptor.

Everything here is mechanical fact read from an opened Lance table (LANCE_MEDIA_MERGE §4.2): vector columns are
FixedSizeList<float> (dim = pyarrow ``list_size``), blob columns carry the ``lance.blob.v2`` extension, and indexes come
from ``ds.describe_indices()``, with the language a full-text index tokenizes in and the metric a vector index ranks
by. A table's unenforced primary key is its fields' ``lance-schema:unenforced-primary-key`` metadata
(`lance_docs/lance/format/table/index.md` § Unenforced Primary Key). Which tables a dataset has is the catalog's answer
(ListTables), read by the registry. No corpus knowledge lives here.

A table's fragments, its deleted rows and how many rows each index covers are the manifest's own facts too, read with no
object fetched (:func:`_coverage`): each fragment records its physical rows and its deletion file's count
(`lance_docs/lance/format/table/index.md` § Fragments, § Deletion Files), and each index segment the fragments it covers
(``fragment_bitmap``, `lance_docs/lance/format/index/index.md` § Loading an index), which is how Lance itself tells
indexed rows from unindexed ones (`lance_docs/lance/guide/indexing.md` § Inspect Indexes and Index Coverage).
"""

from __future__ import annotations

import json
import re
from collections.abc import Mapping
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Final, Self

import lance
import pyarrow as pa
from pydantic import AwareDatetime, BaseModel, ConfigDict, ValidationError

from workbench import published_labels
from workbench.lancekit.blobs import is_blob_field


if TYPE_CHECKING:
    from lance.lance import IndexDescription


def is_text_type(data_type: pa.DataType) -> bool:
    """Whether a column of ``data_type`` holds text: ``string``, ``large_string`` or ``string_view``, or a dictionary of
    one, whose values are its names (a published label's class is one); a reader reads each as text."""
    values = data_type.value_type if pa.types.is_dictionary(data_type) else data_type
    return pa.types.is_string(values) or pa.types.is_large_string(values) or pa.types.is_string_view(values)


def committed_at(ds: lance.LanceDataset) -> datetime:
    """When the version ``ds`` is at was committed, in UTC, to the microsecond: a fact of the manifest already loaded
    (``get_version()``), so it asks the store nothing."""
    committed = ds.get_version()["timestamp"]
    if not isinstance(committed, datetime):
        raise TypeError(f"Lance answered a version's timestamp as {type(committed).__name__}, not a datetime")
    # Lance answers a naive datetime in the process's local time (pylance 15.0.0).
    return committed.astimezone(UTC)


#: What Lance names the number it ranks a row by, for words and for nearest vectors. A table with a column of its own under
#: the name cannot be ranked so: Lance refuses the read whatever it asks for, or answers its number in the column's place
#: (measured on pylance 15.0.0).
SCORE_COLUMN: Final = "_score"
DISTANCE_COLUMN: Final = "_distance"
#: A version of a table as it is written: its number, ``@`` and its commit time in UTC. The number's digits are no more
#: than int64's, so no longer number is ever converted (Python refuses one past 4300 digits with an error of its own).
VERSION_WRITTEN: Final = re.compile(r"([1-9][0-9]{0,18})@([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{6})?Z)")
#: The largest version a read may name: Lance's versions are unsigned 64-bit, and the catalog's door takes int64.
MOST_VERSION: Final = 2**63 - 1


class TableAt(BaseModel):
    """One version of one table: its number and its commit time.

    The number alone names no version of a TABLE: one dropped and made again under its name counts from 1 again, so its
    version 3 is another table's. Two manifests of the same number at one place differ in their commit time (measured on
    pylance 15.0.0, `workbench.lancekit.answers.TableRead`), which every manifest records, on every source; a lakehouse's
    uuid would tell its tables apart as well, but no other source gives one (`workbench.lancekit.registry.table_identity`).
    """

    model_config = ConfigDict(frozen=True)

    version: int
    committed_at: AwareDatetime

    @classmethod
    def of(cls, ds: lance.LanceDataset) -> Self:
        """The version ``ds`` is at."""
        return cls(version=int(ds.version), committed_at=committed_at(ds))

    @classmethod
    def parse(cls, written: str) -> Self:
        """The version ``written`` names (:attr:`written`).

        Raises:
            ValueError: It is not ``<version>@<commit time>``, the version from 1 to 2^63-1.
        """
        found = VERSION_WRITTEN.fullmatch(written)
        if found is None or int(found[1]) > MOST_VERSION:
            raise ValueError("a version is written <version>@<its commit time in UTC>, as the dataset's facts name it")
        return cls(version=int(found[1]), committed_at=datetime.fromisoformat(found[2]))

    @property
    def written(self) -> str:
        """As a read names it, and as its own JSON writes its commit time; `lance_atlas.Atlas.version`, which imports nothing
        of the workbench, writes the same."""
        return f"{self.version}@{self.committed_at.isoformat().removesuffix('+00:00')}Z"


class ColumnInfo(BaseModel):
    name: str
    arrow_type: str
    nullable: bool
    vector_dim: int | None = None
    is_blob: bool = False
    #: Whether the column holds text (:func:`is_text_type`), a dictionary of names among it.
    text: bool = False


class IndexInfo(BaseModel):
    name: str
    index_type: str
    #: How a vector index is built, by Lance's own name (``IVF_PQ``, ``IVF_HNSW_SQ``); ``None`` for every other, whose
    #: ``index_type`` says it.
    method: str | None = None
    columns: list[str]
    #: The language a full-text index tokenizes in, as the index states it.
    language: str | None = None
    #: Whether a full-text index keeps the place of each word, as the index states it. A phrase is found only by one that
    #: does (`lance_docs/lance/guide/full_text_search.md`), or in a table with no index, whose rows are read.
    positions: bool | None = None
    #: The distance a vector index ranks by (``cosine``, ``l2``, ``dot``), as the index states it.
    metric: str | None = None
    #: The table's live rows in the fragments the index covers, and in those it does not: rows appended since the index
    #: was built or last optimized, which a search reads unindexed (`lance_docs/lance/guide/indexing.md` § Maintain
    #: Indexes after Appends). Lance's ``num_indexed_rows`` and ``num_unindexed_rows``, read from the manifest (:func:`_coverage`).
    indexed_rows: int
    unindexed_rows: int


class Compaction(BaseModel):
    """When Lance's compaction rewrites a fragment of the table: by the table's own settings, else Lance's defaults
    (`lance_docs/lance/format/table/table_config.md`)."""

    #: The rows it fills a fragment to.
    target_rows: int = 1024 * 1024
    #: The share of a fragment's rows past which their deletion has it rewritten; ``None`` where it never does.
    deleted_share: float | None = 0.1

    @classmethod
    def of(cls, config: Mapping[str, str]) -> Self:
        """As the table's config states it, a value that is no number read as unsaid."""

        def stated(key: str, default: float) -> float:
            try:
                return float(config.get(key, default))
            except ValueError:
                return default

        share = stated("lance.compaction.materialize_deletions_threshold", 0.1)
        never = config.get("lance.compaction.materialize_deletions", "").lower() == "false" or share >= 1
        return cls(target_rows=int(stated("lance.compaction.target_rows_per_fragment", 1024 * 1024)), deleted_share=None if never else share)


class TableInfo(BaseModel):
    name: str
    row_count: int
    version: int
    #: When that version was committed (:func:`committed_at`), which with its number names it (:class:`TableAt`).
    committed_at: AwareDatetime
    columns: list[ColumnInfo]
    indexes: list[IndexInfo]
    #: The fragments the version holds, and the rows its deletion files delete, which ``row_count`` does not count.
    fragments: int
    deleted_rows: int
    compaction: Compaction = Compaction()
    #: Whether a row keeps its Lance row id when it is updated or its file compacted
    #: (`lance_docs/lance/format/table/row_id_lineage.md`). Where not, an id read at one version names no row of another.
    stable_row_ids: bool = False
    #: The columns of the table's unenforced primary key, in key order; empty for a table created with none.
    primary_key: list[str] = []
    #: A vector column's source column, as LanceDB's ``embedding_functions`` schema key names it: a hint a writer may
    #: have left, never a fact Lance states.
    embedding_sources: dict[str, str] = {}
    #: Whether its own schema says it is a table of published labels (`workbench.published_labels`).
    published_labels: bool = False

    @property
    def at(self) -> TableAt:
        """The version these facts are of."""
        return TableAt(version=self.version, committed_at=self.committed_at)

    def column(self, name: str) -> ColumnInfo | None:
        return next((c for c in self.columns if c.name == name), None)


def _column_info(field: pa.Field) -> ColumnInfo:
    dim: int | None = None
    if pa.types.is_fixed_size_list(field.type) and pa.types.is_floating(field.type.value_type):
        dim = field.type.list_size
    return ColumnInfo(
        name=field.name,
        arrow_type=str(field.type),
        nullable=field.nullable,
        vector_dim=dim,
        is_blob=is_blob_field(field),
        text=is_text_type(field.type),
    )


#: The kind of every vector index (:func:`_index_type`).
VECTOR_INDEX: Final = "Vector"
#: What the names of the indexes Lance keeps for itself begin with.
_LANCES_OWN: Final = "__lance_"
_PRIMARY_KEY = b"lance-schema:unenforced-primary-key"
_PRIMARY_KEY_POSITION = b"lance-schema:unenforced-primary-key:position"
_EMBEDDING_FUNCTIONS = b"embedding_functions"


def _primary_key(schema: pa.Schema) -> list[str]:
    """The key's fields: those with an explicit position first, by it, then the rest in schema order (the spec orders those
    by field id, which a top-level schema's order follows)."""
    marked = [(i, f) for i, f in enumerate(schema) if (f.metadata or {}).get(_PRIMARY_KEY, b"").decode().lower() in ("true", "1", "yes")]

    def order(entry: tuple[int, pa.Field]) -> tuple[int, int]:
        position = (entry[1].metadata or {}).get(_PRIMARY_KEY_POSITION, b"").decode()
        return (0, int(position)) if position.isdigit() else (1, entry[0])

    return [f.name for _, f in sorted(marked, key=order)]


class _EmbeddingFunction(BaseModel):
    """One entry of LanceDB's ``embedding_functions`` key, as far as it is read: which column a vector column embeds."""

    source_column: str
    vector_column: str


def _embedding_sources(schema: pa.Schema) -> dict[str, str]:
    """Each vector column's source column from LanceDB's key; a key no reader here can parse is read as no hint."""
    raw = (schema.metadata or {}).get(_EMBEDDING_FUNCTIONS)
    if not raw:
        return {}
    try:
        entries = json.loads(raw)
        found = [_EmbeddingFunction.model_validate(entry) for entry in entries] if isinstance(entries, list) else []
    except (ValueError, ValidationError):
        return {}
    names = set(schema.names)
    return {e.vector_column: e.source_column for e in found if {e.vector_column, e.source_column} <= names}


def _index_info(ix: IndexDescription, live: dict[int, int]) -> IndexInfo:
    details = ix.details if isinstance(ix.details, dict) else {}
    language, positions, metric = (details.get(key) for key in ("language", "with_position", "metric_type"))
    indexed, unindexed = _coverage(ix, live)
    return IndexInfo(
        name=ix.name,
        index_type=(kind := _index_type(ix.type_url)),
        method=ix.index_type if kind == VECTOR_INDEX else None,
        columns=list(ix.field_names),
        language=language if isinstance(language, str) else None,
        positions=positions if isinstance(positions, bool) else None,
        metric=metric.lower() if isinstance(metric, str) else None,
        indexed_rows=indexed,
        unindexed_rows=unindexed,
    )


def _fragments(ds: lance.LanceDataset) -> tuple[dict[int, int], int]:
    """Each fragment's live rows, by its id, and the rows deleted in all: a fragment's physical rows less those its
    deletion file deletes, both counts the manifest records (`lance_docs/lance/format/table/index.md` § Fragments: "the total row count including deleted rows
    in its physical rows field"; § Deletion Files), so no data or deletion file is read. Measured 2026-12-21 on pylance
    15.0.0 (``io_stats_incremental``): 0 reads at any size, 3.0 ms for 1,000 fragments, 30 ms for 10,000 and 176 ms for
    50,000, beside 55 ms for the open of that last one."""
    metadata = [f.metadata for f in ds.get_fragments()]
    return {m.id: m.physical_rows - m.num_deletions for m in metadata}, sum(m.num_deletions for m in metadata)


def _coverage(ix: IndexDescription, live: dict[int, int]) -> tuple[int, int]:
    """The live rows of the fragments ``ix``'s segments cover (their ``fragment_bitmap``), and of those they do not.

    Lance's ``stats.index_stats`` answers the same two numbers and also reads every segment's index files for the
    details it adds (a B-tree's pages, a full-text index's token counts, a vector index's partitions): measured
    2026-12-21 on pylance 15.0.0, 2 to 7 reads and up to 277 KB an index, 14 reads and 305 KB for a table's four; and it
    fails where an index file cannot be read. Counted here from the manifest alone, it matched ``index_stats`` in every
    case measured that day: rows appended after the index, rows deleted inside and outside the indexed fragments, a delta
    segment ``optimize_indices`` added, a fragment wholly deleted, and a table compacted since."""
    covered: set[int] = set()
    for segment in ix.segments:
        covered.update(segment.fragment_ids)
    indexed = sum(rows for fragment, rows in live.items() if fragment in covered)
    return indexed, sum(live.values()) - indexed


def _index_type(type_url: str) -> str:
    """Index kind from the proto type_url tail (`/lance.table.BTreeIndexDetails` → `BTree`).

    Vector indexes collapse to the generic `Vector`: the type URL does not name the algorithm (:attr:`IndexInfo.method`).
    """
    return type_url.rsplit(".", 1)[-1].removesuffix("IndexDetails") or "?"


def dataset_info(ds: lance.LanceDataset, name: str) -> TableInfo:
    """Introspect one already-opened Lance table, however it was opened (a URI, or a namespace on a vended credential)."""
    schema = ds.schema
    live, deleted = _fragments(ds)
    return TableInfo(
        name=name,
        row_count=ds.count_rows(),
        version=ds.version,
        committed_at=committed_at(ds),
        fragments=len(live),
        deleted_rows=deleted,
        columns=[_column_info(f) for f in schema],
        compaction=Compaction.of(ds.config()),
        stable_row_ids=ds.has_stable_row_ids,
        # Lance keeps indexes of its own beside the table's (`__lance_frag_reuse`, which a compaction leaves for the
        # others to be brought up to date by): bookkeeping nobody built and no read is answered from.
        indexes=[_index_info(ix, live) for ix in ds.describe_indices() if not ix.name.startswith(_LANCES_OWN)],
        primary_key=_primary_key(schema),
        embedding_sources=_embedding_sources(schema),
        published_labels=published_labels.about(schema.metadata) is not None,
    )
