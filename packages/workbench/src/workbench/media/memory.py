"""One memory budget per pod: what a media service may hold, divided from the pod's own memory limit.

The limit is the pod's (`WORKBENCH_MEMORY_LIMIT_BYTES`, which the chart renders from the container's
``resources.limits.memory`` through the downward API), so the budget follows the chart's values. It divides into:

- the process's own baseline (:data:`BASELINE_BYTES`), what a service holds before its first request;
- the answer store's one budget (``WORKBENCH_ANSWER_BYTES``, `workbench.lancekit.answers`);
- what a service reserves for its own heavy work (the viewer's derived builds and its sort slot), each a measured peak
  times how many may run at once, and for the sessions it reads in as itself (:data:`OWN_SESSION_BYTES` each);
- and the callers' Lance sessions' caches, which get what remains (:attr:`MemoryBudget.session_share`): one pool, divided
  evenly among the (caller, source) pairs the registry keeps now (`workbench.lancekit.sessions.SessionPool`), so one pair
  kept alone holds all of it and, with :data:`CALLER_SESSIONS` callers on each source, each pair a share, the ceilings
  never summing past it. The registry keeps no more than :data:`CALLER_SESSIONS` callers per source, so the share of the
  most pairs there may be is the least a pair gets.

The ceilings bound what the caches keep in their own weights, not all a session costs, so the room is what remains less
each pair's own memory (:data:`PAIR_BYTES`, reserved like the rest), divided by what a cache holds resident for each
byte of its weight (:data:`RESIDENT_PER_WEIGHT`). Measured 2026-12-07 on pylance 15.0.0 with the media image's
allocator settings: 128 sessions, each having opened a 400,000-row table with an inverted index and a 400-fragment
table, filled by full-text queries of distinct words (index cache) and a read of every fragment (metadata cache) to 90%
of both ceilings at 3.12 MiB a session, held 361 MiB of cache weights, 556 MiB by ``Session.size_bytes`` and 683 MiB
resident; the same 128 doing the same opens and 40 queries at ceilings of 0 held 58.5 MiB resident.

Settings whose parts do not fit the limit, or that leave any session of a full pod less than
:data:`MIN_SESSION_CACHE_BYTES`, are refused at load, naming the bound (a floor at load, not at every moment: see it).
"""

from __future__ import annotations

import ctypes
import sys
from typing import Final

import lance
from pydantic import BaseModel, ConfigDict


MiB: Final = 1024 * 1024

#: How many callers' sessions one process keeps per source, least recently read dropped first
#: (`workbench.lancekit.sessions.CallerSessions`).
CALLER_SESSIONS: Final = 64
#: The part of a kept (caller, source) pair's share its lancedb session is made at
#: (`workbench.lancekit.sessions.SessionPool.lancedb_of`), the least any session of the pool is given.
LANCEDB_PART: Final = 4
#: What a media process holds before its first request. Measured 2026-12-07 on the local stack: a fresh viewer held
#: 311 MB (issue #90's scale reading); search and the annotator start from the same media plane and were not measured
#: apart.
BASELINE_BYTES: Final = 320 * MiB
#: The floor the settings are checked against at load (:meth:`MemoryBudget.of`): the cache a caller's session is given when
#: every caller the registry may keep is reading, a lancedb session's quarter of its pair's share (:data:`LANCEDB_PART`),
#: half for its metadata cache and half for its index cache. It is not held at every moment: while a retired or dropped
#: pair's lancedb session drains (a connection made on it is still alive, `workbench.lancekit.sessions.SessionPool`), its
#: ceiling is taken from the room before the kept pairs divide it, so their shares may dip below it until it is collected.
#: Measured 2026-12-07 on pylance 15.0.0: a 10,000,000-row, 10-fragment table's metadata cache held 0.26 MB after an open,
#: a page and three full-text queries (`Session.cache_diagnostics`), so half a MiB keeps a table's manifest and file
#: footers between reads. It keeps no large index: that table's inverted index, 83 MB once read, had its large posting
#: entries read again for every query at every ceiling from 1.6 to 64 MiB, only its small entries kept (15 of them at
#: 0.5 MiB), and was read once at 80 MiB (`workbench.lancekit.sessions`); so what a full pod gives each session is a
#: floor for the metadata, and a large index is kept only while few callers read.
MIN_SESSION_CACHE_BYTES: Final = 1 * MiB
#: What each kept (caller, source) pair holds that no cache ceiling bounds: its sessions and the handles a read keeps open
#: on them, reserved for every pair a pod may keep. Measured 2026-12-07 on pylance 15.0.0 with the media image's allocator
#: settings (above): 128 pairs, each having opened the two tables and run 40 full-text queries at ceilings of 0, held
#: 58.5 MiB resident, 0.46 MiB each. Measure it again when pylance or the allocator settings change.
PAIR_BYTES: Final = MiB // 2
#: What a session's caches hold resident for each byte of their own weight (the ceilings are in weights). Measured
#: 2026-12-07 on pylance 15.0.0 with the media image's allocator settings (above), each session's index cache filled by
#: full-text queries of distinct words and its metadata cache by a read of every fragment of a 400-fragment table:
#: (683 - 58.5) / 361 = 1.73 with both caches 90% full at 3.12 MiB a session; 1.38 at 12.5 MiB with the metadata cache
#: 28% full; 1.46 at 50 MiB with both under 60% full. The room is divided by it, as the fraction 7/4. Measure it again
#: when pylance or the allocator settings change.
RESIDENT_PER_WEIGHT: Final = (7, 4)
#: What each session a service reads in as itself is given (the viewer's signed media cells, the annotator's publish and
#: export read-backs), half each to its metadata and its index cache: reserved apart from the callers' pool, since these
#: read a table's manifest and the rows it names, never a caller's index query, and are held for the process's life or
#: a run's. Many times the 0.26 MB of metadata one open of a 10,000,000-row table held (above).
OWN_SESSION_BYTES: Final = 16 * MiB
#: The memory limit a process assumes where nothing renders one (a test, the local stack): the chart's viewer and
#: annotator limit, 2048Mi; search assumes its own (`search.core.config`). Every pod the chart renders is given its own.
DEFAULT_LIMIT_BYTES: Final = 2048 * MiB


class MemoryBudget(BaseModel):
    """The pod's limit, the parts reserved from it, and the room the callers' sessions share from the rest."""

    model_config = ConfigDict(frozen=True)

    limit: int
    #: What is reserved before the callers' sessions, by name: the baseline, the answers, each service's own heavy work,
    #: and its own sessions.
    reserved: dict[str, int]
    #: How many (caller, source) pairs the registry may keep at once.
    pairs: int
    #: Whether a pair makes a lancedb session beside its lance one (a :data:`LANCEDB_PART` of its share).
    lancedb: bool

    @property
    def session_share(self) -> int:
        """What every caller's session's caches together may hold, in their weights: the limit less everything reserved,
        the pairs' own memory included, divided by what a byte of weight holds resident (:data:`RESIDENT_PER_WEIGHT`)."""
        resident, weight = RESIDENT_PER_WEIGHT
        return max(0, self.limit - sum(self.reserved.values())) * weight // resident

    @property
    def least_session(self) -> int:
        """The least cache any one session is given while every pair the registry may keep is kept
        (`workbench.lancekit.sessions.SessionPool`)."""
        share = self.session_share // max(1, self.pairs)
        return share // LANCEDB_PART if self.lancedb else share

    @staticmethod
    def own_session() -> lance.Session:
        """A new ``lance.Session`` for an identity's own reads, with :data:`OWN_SESSION_BYTES` of cache, which the
        budget reserves for each (`workbench.media.config.MediaSettings.own_session_count`)."""
        metadata = OWN_SESSION_BYTES // 2
        return lance.Session(index_cache_size_bytes=OWN_SESSION_BYTES - metadata, metadata_cache_size_bytes=metadata)

    @classmethod
    def of(cls, limit: int, reserved: dict[str, int], pairs: int, *, lancedb: bool) -> MemoryBudget:
        """The budget of ``limit`` with ``reserved`` taken first, and each of up to ``pairs`` (caller, source) pairs' own
        memory (:data:`PAIR_BYTES`), and the rest shared by their sessions' caches.

        Raises:
            ValueError: The reserved parts leave the least session of a full pod (a pair's share, or where ``lancedb`` its
                lancedb session's :data:`LANCEDB_PART` of it) less than :data:`MIN_SESSION_CACHE_BYTES`, naming the
                limit, every part and the pair count.
        """
        budget = cls(limit=limit, reserved={**reserved, "callers' sessions' own": pairs * PAIR_BYTES}, pairs=pairs, lancedb=lancedb)
        if budget.least_session < MIN_SESSION_CACHE_BYTES:
            parts = ", ".join(f"{name} {size // MiB} MiB" for name, size in budget.reserved.items())
            least = f"each pair's lancedb session (a {LANCEDB_PART}th of its share)" if lancedb else "each pair's session"
            raise ValueError(
                f"WORKBENCH_MEMORY_LIMIT_BYTES ({limit // MiB} MiB) does not hold {parts} and {pairs} callers' sessions on its "
                f"sources, {least} given at least {MIN_SESSION_CACHE_BYTES // MiB} MiB of cache: raise the pod's memory limit "
                f"or lower what it reserves"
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
    "LANCEDB_PART",
    "MIN_SESSION_CACHE_BYTES",
    "OWN_SESSION_BYTES",
    "PAIR_BYTES",
    "RESIDENT_PER_WEIGHT",
    "MemoryBudget",
    "MiB",
    "release_memory",
]
