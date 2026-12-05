"""What a search's hits are keyed by in the pod's kept answers (`workbench.lancekit.answers`).

A search's hits are a function of the tables it reads at their versions (the selected search's row table, its full-text
table and its vector tables, and the document and caption tables its hits are completed from) and of the question: the
search's knobs, its filters, an uploaded image, and the model endpoints its query is embedded and reranked by. Each table
is opened as the caller to read its version, which is the request's own authorization: a caller the catalog refuses gets
that refusal before any kept answer is reached (`workbench.lancekit.answers.keyed_reads`).
"""

from __future__ import annotations

import hashlib
from typing import TYPE_CHECKING

from search.services.encoders.embedding import EMBED_MODEL
from search.services.encoders.reranker import RERANK_MODEL
from workbench.exceptions import ServiceUnavailableError
from workbench.lancekit.answers import AnswerKey, keyed_reads, moment_free
from workbench.lancekit.document_fields import document_only_fields


if TYPE_CHECKING:
    from collections.abc import Mapping

    from search.services.spec import SearchSpec
    from workbench.lancekit.registry import DatasetHandle
    from workbench.media.config import MediaSettings


def searched_tables(handle: DatasetHandle, table: str | None) -> list[str] | None:
    """Every table the selected search reads or completes its hits from (`search.services.target.resolve_target`): a
    commit to any of them changes what it answers. ``None`` where they cannot all be named: an unknown search
    (`resolve_target` refuses it), or a table the declaration names that the dataset was not found to hold when it was
    opened. An answer whose tables are not all identified is not kept: its key could not tell what it read."""
    declared = handle.declared
    search = declared.search_named(table)
    if search is None:
        return None
    tables = [search.row_table, *([search.fts.table] if search.fts is not None else []), *(b.table for b in search.vectors.values())]
    if declared.document is not None and document_only_fields(declared, handle.descriptor.tables, search.row_table):
        tables.append(declared.document.table)
    captions = declared.capabilities.get("captions")
    if captions:
        tables.append(captions.partition(".")[0])
    named = set(tables)
    return sorted(named) if named <= set(handle.descriptor.tables) else None


def normalized_query(text: str) -> str:
    """The question with runs of whitespace collapsed: ``"cat"`` and ``" cat "`` are one key. Case is kept: an
    embedder, a reranker and a case-sensitive full-text index each answer ``"Apple"`` and ``"apple"`` apart. Only the key
    is collapsed; the engine is asked the caller's own text."""
    return " ".join(text.split())


def search_request(
    settings: MediaSettings, handle: DatasetHandle, spec: SearchSpec, filters: Mapping[str, str] | None, image_bytes: bytes | None
) -> dict[str, object]:
    """Every part of a search's question its hits depend on."""
    search = handle.declared.search_named(spec.table)
    return {
        "search": search.name if search is not None else None,
        "mode": spec.mode,
        "q": normalized_query(spec.q),
        "q_vec": normalized_query(spec.q_vec),
        "n": spec.n,
        "where": spec.where,
        "rerank": spec.rerank,
        "rerank_n": spec.rerank_n,
        "weight": spec.weight,
        "fuzziness": spec.fuzziness,
        "phrase": spec.phrase,
        "prefilter": spec.prefilter,
        "filters": dict(sorted((filters or {}).items())),
        "image": hashlib.sha256(image_bytes).hexdigest() if image_bytes else None,
        # The model each endpoint serves, as the clients name it: a model configured otherwise is another key. A model
        # swapped behind the same endpoint under the same name is not seen here.
        "models": [settings.embed_url, EMBED_MODEL, settings.rerank_url, RERANK_MODEL],
    }


def search_key(
    settings: MediaSettings, handle: DatasetHandle, spec: SearchSpec, filters: Mapping[str, str] | None, image_bytes: bytes | None
) -> AnswerKey | None:
    """The key the hits of this search are kept and tagged under, read as the caller; ``None`` where a filter depends on
    the moment it runs, where its tables cannot all be named (:func:`searched_tables`), or where the catalog could not be
    asked about a table: each is run, and kept nowhere.

    Raises:
        DomainError: The catalog or the source refuses the caller a table the search reads.
    """
    tables = searched_tables(handle, spec.table)
    if not tables:
        return None
    try:
        _, key = keyed_reads(handle, tables, "search", search_request(settings, handle, spec, filters, image_bytes))
    except ServiceUnavailableError:
        return None
    return moment_free(key, spec.where, *(filters or {}).values())
