"""The key a search's hits are kept under: the tables it reads at their versions, and the question.

Each table is opened as the caller to read its version, so a caller the catalog refuses is refused before any kept
answer is reached.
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
    """Every table whose next commit may change what this search answers, or ``None`` where they cannot all be named.

    ``None`` stands for a search the dataset does not declare, and for a declared table the dataset was not found to hold.
    """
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
    """``text`` with its runs of whitespace collapsed, for the key alone: the search is asked the caller's own text.

    Case is kept, since an embedder, a reranker and a case-sensitive index answer "Apple" and "apple" apart.
    """
    return " ".join(text.split())


def search_request(
    settings: MediaSettings, handle: DatasetHandle, spec: SearchSpec, filters: Mapping[str, str] | None, image_bytes: bytes | None
) -> dict[str, object]:
    """Every part of the question the hits depend on."""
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
        # A model replaced behind the same endpoint under the same name gives the same key, so older answers are still served.
        "models": [settings.embed_url, EMBED_MODEL, settings.rerank_url, RERANK_MODEL],
    }


def search_key(
    settings: MediaSettings, handle: DatasetHandle, spec: SearchSpec, filters: Mapping[str, str] | None, image_bytes: bytes | None
) -> AnswerKey | None:
    """The key of this search's hits, read as the caller, or ``None`` where they must not be kept.

    They are not kept where a filter depends on the moment it runs, where a table cannot be named
    (:func:`searched_tables`), and where the catalog could not be asked about one.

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
