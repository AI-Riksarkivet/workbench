"""One memory budget per pod: what a media service may hold, divided from the pod's own memory limit.

The limit is the pod's (`WORKBENCH_MEMORY_LIMIT_BYTES`, which the chart renders from the container's
``resources.limits.memory`` through the downward API), so the budget follows the chart's values. It divides into:

- the process's own baseline (:data:`BASELINE_BYTES`), what a service holds before its first request;
- the answer store's one budget (``WORKBENCH_ANSWER_BYTES``, `workbench.lancekit.answers`);
- what a service reserves for its own heavy work (the viewer's derived builds and its sort slot), each a measured peak
  times how many may run at once;
- and the Lance sessions' caches, which get what remains: each session's index and metadata cache ceilings are that
  share divided by the number of sessions the process keeps (:data:`CALLER_SESSIONS` per source, a ``lance`` and a
  ``lancedb`` session each, and the service's own). The registry drops a caller's handles with their sessions, so the
  sessions it keeps alive are never more than that count, however many callers come; a request already reading on a
  dropped pair holds it until it answers.

Settings whose parts do not fit the limit, or that leave a session less than :data:`MIN_SESSION_CACHE_BYTES`, are
refused at load, naming the bound.
"""

from __future__ import annotations

import ctypes
import sys
from typing import Final

import lance
from pydantic import BaseModel, ConfigDict


MiB: Final = 1024 * 1024

#: How many callers' sessions one process keeps per source, least recently used dropped first
#: (`workbench.lancekit.registry.CallerSessions`).
CALLER_SESSIONS: Final = 64
#: The sessions each kept caller holds on a source: one ``lance.Session`` and one ``lancedb.Session``.
SESSIONS_PER_CALLER: Final = 2
#: What a media process holds before its first request. Measured 2026-12-07 on the local stack: a fresh viewer held
#: 311 MB (issue #90's scale reading); search and the annotator start from the same media plane and were not measured
#: apart.
BASELINE_BYTES: Final = 320 * MiB
#: The least cache one session may be given, half for its metadata cache and half for its index cache. Measured
#: 2026-12-07 on pylance 15.0.0: a 10,000,000-row, 10-fragment table's metadata cache held 0.26 MB after an open, a page
#: and three full-text queries (`Session.cache_diagnostics`), so half a MiB keeps a table's manifest and file footers
#: between reads. An index larger than a session's index cache (that table's inverted index: 80 MB) is read for the
#: query that needs it and not kept.
MIN_SESSION_CACHE_BYTES: Final = 1 * MiB
#: The memory limit a process assumes where nothing renders one (a test, the local stack): the chart's viewer and
#: annotator limit, 1536Mi. Every pod the chart renders is given its own.
DEFAULT_LIMIT_BYTES: Final = 1536 * MiB


class MemoryBudget(BaseModel):
    """The pod's limit, the parts reserved from it, and the cache ceilings each kept session is given from the rest."""

    model_config = ConfigDict(frozen=True)

    limit: int
    #: What is reserved before the sessions, by name: the baseline, the answers, and each service's own heavy work.
    reserved: dict[str, int]
    #: How many sessions the process keeps at most.
    sessions: int

    @property
    def session_share(self) -> int:
        """What every session's caches together may hold: the limit less everything reserved."""
        return self.limit - sum(self.reserved.values())

    @property
    def per_session(self) -> int:
        return self.session_share // self.sessions

    @property
    def metadata_cache_bytes(self) -> int:
        return self.per_session // 2

    @property
    def index_cache_bytes(self) -> int:
        return self.per_session - self.metadata_cache_bytes

    def session(self) -> lance.Session:
        """A new ``lance.Session`` with one session's ceilings: for an identity's own reads the budget counts
        (`workbench.media.config.MediaSettings.own_session_count`)."""
        return lance.Session(index_cache_size_bytes=self.index_cache_bytes, metadata_cache_size_bytes=self.metadata_cache_bytes)

    @classmethod
    def of(cls, limit: int, reserved: dict[str, int], sessions: int) -> MemoryBudget:
        """The budget of ``limit`` with ``reserved`` taken first and the rest shared by ``sessions``.

        Raises:
            ValueError: The reserved parts leave less than :data:`MIN_SESSION_CACHE_BYTES` for each session, naming the
                limit, every part and the session count.
        """
        budget = cls(limit=limit, reserved=reserved, sessions=sessions)
        if budget.session_share < sessions * MIN_SESSION_CACHE_BYTES:
            parts = ", ".join(f"{name} {size // MiB} MiB" for name, size in reserved.items())
            raise ValueError(
                f"WORKBENCH_MEMORY_LIMIT_BYTES ({limit // MiB} MiB) does not hold {parts} and {sessions} Lance sessions of at least "
                f"{MIN_SESSION_CACHE_BYTES // MiB} MiB of cache each: raise the pod's memory limit or lower what it reserves"
            )
        return budget


#: glibc, whose ``malloc_trim`` returns the free memory at the top of every arena to the system; ``None`` off Linux.
_LIBC: Final = ctypes.CDLL("libc.so.6") if sys.platform == "linux" else None


def release_memory() -> None:
    """Give the memory a heavy read freed back to the system (glibc's ``malloc_trim(0)``), where the media image's
    allocator settings (`.docker/media.dockerfile`) leave it trimmable; nothing off Linux."""
    if _LIBC is not None:
        _LIBC.malloc_trim(0)


__all__ = [
    "BASELINE_BYTES",
    "CALLER_SESSIONS",
    "DEFAULT_LIMIT_BYTES",
    "MIN_SESSION_CACHE_BYTES",
    "SESSIONS_PER_CALLER",
    "MemoryBudget",
    "MiB",
    "release_memory",
]
