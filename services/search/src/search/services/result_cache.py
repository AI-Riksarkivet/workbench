"""Version-keyed search result cache — the read-fast tier for the search path.

Mirrors the atlas ``points_cache``: memoize a query's full result on
``(dataset, SELECTED search + its table versions, query hash)``. Any write to a table the query reads
advances that table's Lance version, so the key changes and the stale entry
becomes unreachable — Firn's invalidation model, no manual busting. The cache
lives on :class:`~workbench.media.state.AppState` (per app instance, never
module-global) and is sized by search's ``cache_size`` and ``cache_bytes`` settings (``SEARCH_CACHE_SIZE``,
``SEARCH_CACHE_BYTES``; 0 disables each).

It sits at the ROUTER layer (which owns AppState), so :func:`run_search` stays
pure. The design — key = (dataset, selected-search version-signature, query-hash) — is the
portable part: it transfers verbatim to whatever owns serving later (e.g. the
lance-ns catalog), independent of this Python implementation.
"""

from __future__ import annotations

import hashlib
import json
import logging
from typing import TYPE_CHECKING

import pyarrow as pa

from workbench.exceptions import ServiceUnavailableError
from workbench.media.cache_bounds import evict_to_bounds


if TYPE_CHECKING:
    from collections.abc import Callable, Mapping
    from contextlib import AbstractContextManager

    from search.services.spec import SearchSpec
    from workbench.lancekit.registry import DatasetHandle

logger = logging.getLogger(__name__)

#: The cache key: (dataset id, table-version signature, query hash).
CacheKey = tuple[str, str, str]


def _search_tables(handle: DatasetHandle, table: str | None) -> list[str]:
    """Every table the SELECTED search could read — row table + fts table + vector-binding
    tables. A write to any of them must invalidate a cached result, so all of
    their versions go into the key.

    Resolved through ``search_named``: reading ``declared.search`` versioned the DEFAULT's
    tables whatever the caller selected, so two tables' searches collided on one entry and a write
    to the non-default table could never invalidate it. An unknown name degrades to ``[]`` — that is
    unreachable in practice, because ``resolve_target`` 400s the name before anything is stored."""
    search = handle.declared.search_named(table)
    if search is None:
        return []
    tables = {search.row_table}
    if search.fts is not None:
        tables.add(search.fts.table)
    for binding in search.vectors.values():
        tables.add(binding.table)
    return sorted(tables)


def version_signature(handle: DatasetHandle, table: str | None = None) -> str | None:
    """A ``name@table:version|...`` signature over every table the SELECTED search reads.

    The resolved search's NAME leads the signature because two searches may declare the same row
    table — versions alone cannot tell them apart. Resolving (rather than keying on the raw
    ``spec.table`` string) is also what collapses ``?table=<default's name>`` and an omitted
    selector onto one entry: they ask one question.

    Each version is read by opening the table AS THE CALLER (``handle`` is the caller's), which is also the read that
    entitles the caller to a cached result: the cache is shared by every caller of the app, so an entry is served only to
    a caller whose own open of every table it was built from succeeded in this request. A refusal (the catalog's or the
    store's) propagates to the caller rather than degrading to a key, and an outage answers ``None``: the request is run
    uncached, so no entry is served or stored on a key the catalog was not asked about. The open is the caller's
    reusable one (:meth:`DatasetHandle.dataset`), so the read is a manifest listing, far cheaper than the query it guards.
    """
    search = handle.declared.search_named(table)
    name = search.name if search is not None else "?"
    parts: list[str] = []
    for table_name in _search_tables(handle, table):
        try:
            ds = handle.dataset(table_name)
        except ServiceUnavailableError:
            logger.warning("search cache bypassed: the catalog could not be asked about %s", table_name)
            return None
        parts.append(f"{table_name}:{ds.version}")
    return f"{name}@{'|'.join(parts)}"


def _normalized_query(text: str) -> str:
    """Fold the variations that change the KEY without changing the question.

    `cache.md` says to cache only "keys with bounded cardinality and high hit-rate", and a raw
    free-text `q` has neither: `"cat"`, `"cat "` and `"Cat"` were three keys for one question, so a
    caller varying whitespace or case never hit and every request paid a fresh GPU pass. That is what
    made this cache a free miss generator rather than a cache.

    ONLY THE KEY IS NORMALIZED — never what is searched. `spec.q` still carries the caller's own text
    to the FTS engine, where case and punctuation can matter to the analyzer. Folding here decides
    which requests SHARE an entry; folding there would answer a different question than the one asked.
    """
    return " ".join(text.split()).casefold()


def query_hash(spec: SearchSpec, filters: Mapping[str, str] | None, image_bytes: bytes | None) -> str:
    """A stable hash of EVERY result-affecting input. Miss one and a stale result
    is served, so the payload is exhaustive: the spec knobs, the sorted filters,
    and the uploaded image's own digest."""
    payload = {
        "mode": spec.mode,
        "q": _normalized_query(spec.q),
        "q_vec": _normalized_query(spec.q_vec),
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
    }
    blob = json.dumps(payload, sort_keys=True, default=str)
    return hashlib.sha256(blob.encode()).hexdigest()


def cache_key(
    handle: DatasetHandle,
    spec: SearchSpec,
    filters: Mapping[str, str] | None,
    image_bytes: bytes | None,
) -> CacheKey | None:
    """The entry this query is cached under, or ``None`` when the tables' versions could not be read (see
    :func:`version_signature`)."""
    signature = version_signature(handle, spec.table)
    if signature is None:
        return None
    return (handle.id, signature, query_hash(spec, filters, image_bytes))


def entry_bytes(result: pa.Table) -> int:
    """The entry's heap footprint: every byte of the Arrow buffers it holds (``nbytes`` counts only the rows a slice
    shows, while the slice keeps its whole read's buffers alive)."""
    return result.get_total_buffer_size()


def _compacted(result: pa.Table) -> pa.Table:
    """``result`` in buffers of its own: hits are a few rows kept of a larger read (a slice of it, sharing its buffers),
    and an entry must hold only what it answers. ``take`` copies the rows it is given into new buffers."""
    return result.take(pa.array(range(result.num_rows), pa.int64()))


def run_cached(
    cache: dict[CacheKey, tuple[pa.Table, int]],
    lock: AbstractContextManager[object],
    max_size: int,
    max_bytes: int,
    handle: DatasetHandle,
    spec: SearchSpec,
    filters: Mapping[str, str] | None,
    image_bytes: bytes | None,
    produce: Callable[[], pa.Table],
) -> pa.Table:
    """Return the cached hits for this query, else compute via ``produce`` and
    memoize. Bypassed entirely when ``max_size <= 0`` (cache disabled), so the
    version reads are only paid when the cache is on. Eviction is LRU under TWO
    bounds: entry count (the lookup bound) and total bytes (the memory bound —
    a hit row carries transcript text, so 256 entries was a count, not a cap;
    #141). ``max_bytes <= 0`` disables the byte bound only. An entry larger than
    the whole byte budget is returned uncached — the cache must never hold a
    single object that busts its own ceiling.

    The search routes run in the threadpool, so ``cache`` is shared by threads: every read, move and eviction of it is
    made holding ``lock`` (the app's ``search_cache_lock``), and the search itself, and the version reads that key it,
    run outside it."""
    if max_size <= 0:
        return produce()
    key = cache_key(handle, spec, filters, image_bytes)
    if key is None:
        return produce()
    with lock:
        hit = cache.pop(key, None)
        if hit is not None:
            cache[key] = hit  # move-to-end → LRU recency
            return hit[0]
    result = _compacted(produce())
    nbytes = entry_bytes(result)
    if 0 < max_bytes < nbytes:
        return result
    # THE SHARED EVICTION. This loop was written here and NOT carried to the twin cache on the same
    # AppState (`points_cache`), which kept a count-only bound and could hold 1.2 GB of Arrow payloads
    # in a one-replica pod. Copying it there would have left the same shape for a third cache, so it
    # is one function now and both callers inherit both bounds.
    with lock:
        cache.pop(key, None)  # another thread may have stored this answer meanwhile; it is stored once
        evict_to_bounds(cache, max_entries=max_size, max_bytes=max_bytes, incoming_bytes=nbytes)
        cache[key] = (result, nbytes)
    return result
