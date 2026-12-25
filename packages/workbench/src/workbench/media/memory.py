"""One memory budget per pod: what a media service may hold, divided from the pod's own memory limit.

The limit is the pod's (`WORKBENCH_MEMORY_LIMIT_BYTES`, which the chart renders from the container's
``resources.limits.memory`` through the downward API), so the budget follows the chart's values. It divides into:

- the process's own baseline (:data:`BASELINE_BYTES`), what a service holds before its first request;
- the answer store's one budget (``WORKBENCH_ANSWER_BYTES``, `workbench.lancekit.answers`);
- what a service reserves for its own heavy work (the viewer's derived builds and its sort slot), each a measured peak
  times how many may run at once, and for the sessions it reads in as itself (:data:`OWN_SESSION_BYTES` each);
- and the Lance sessions' caches, one session for each source the process reads, shared by everyone who reads it (ADR 0051),
  which divide what remains evenly (:attr:`MemoryBudget.session_bytes`).

A ceiling bounds what a cache keeps in its own weights, not all it costs, so the room is divided by what a cache holds
resident for each byte of its weight (:data:`RESIDENT_PER_WEIGHT`). Settings whose parts do not fit the limit, or that leave
a source's session less than :data:`LEAST_SESSION_BYTES`, are refused at load, naming the bound.
"""

from __future__ import annotations

import ctypes
import sys
from typing import Final

import lance
from pydantic import BaseModel, ConfigDict


MiB: Final = 1024 * 1024

#: What a media process holds before its first request. Measured 2026-12-07 on the local stack: a fresh viewer held
#: 311 MB (issue #90's scale reading); search and the annotator start from the same media plane and were not measured
#: apart.
BASELINE_BYTES: Final = 320 * MiB
#: The least cache a source's session is given.
LEAST_SESSION_BYTES: Final = 32 * MiB
#: What the datasets a process holds open for its callers may weigh in all, the longest unread let go first
#: (`workbench.lancekit.registry.DatasetRegistry`): 150 of seven tables, 330 of three, on an object store.
HELD_DATASETS_BYTES: Final = 256 * MiB
#: What one of them weighs: itself, each table it holds open, and each column it knows the facts of. Measured 2026-12-25 on
#: pylance 15.0.0 with the media image's allocator settings: an open on an S3 store, which has a store client of its own,
#: 0.184 MiB (100 and 300 held); a dataset of one such table of 31 columns 0.33 MiB (100 to 300 held); and one of seven
#: tables 0.235, 0.397 and 0.803 MiB at 11, 31 and 81 columns a table in a directory, whose opens weigh next to nothing.
HELD_DATASET_BYTES: Final = 96 * 1024
HELD_OPEN_BYTES: Final = 192 * 1024
HELD_COLUMN_BYTES: Final = 1280
#: What a session's caches hold resident for each byte of their own weight (the ceilings are in weights). Measured
#: 2026-12-07 on pylance 15.0.0 with the media image's allocator settings (above), each session's index cache filled by
#: full-text queries of distinct words and its metadata cache by a read of every fragment of a 400-fragment table:
#: (683 - 58.5) / 361 = 1.73 with both caches 90% full at 3.12 MiB a session; 1.38 at 12.5 MiB with the metadata cache
#: 28% full; 1.46 at 50 MiB with both under 60% full. And 2026-12-25 for two sources' sessions of 1,500,000 rows in 600
#: fragments each, under full-text queries of 10,000 words: 1.33 at 24 MiB a session, its index cache full, and 1.68 and
#: 1.69 at 100 and 170 MiB, which held all that was read. The room is divided by it, as the fraction 7/4. Measure it again
#: when pylance or the allocator settings change.
RESIDENT_PER_WEIGHT: Final = (7, 4)
#: What a session of the annotator's own is given, for one run of a publish or an export, which writes another store or on
#: another credential than any caller's read: half each to its metadata and its index cache.
OWN_SESSION_BYTES: Final = 16 * MiB
#: The memory limit a process assumes where nothing renders one (a test, the local stack): the chart's viewer and
#: annotator limit, 2048Mi; search assumes its own (`search.core.config`). Every pod the chart renders is given its own.
DEFAULT_LIMIT_BYTES: Final = 2048 * MiB


class MemoryBudget(BaseModel):
    """The pod's limit, the parts reserved from it, and the sources whose sessions share the rest."""

    model_config = ConfigDict(frozen=True)

    limit: int
    #: What is reserved before the sessions, by name: the baseline, the answers, the datasets held open, and each service's
    #: own heavy work.
    reserved: dict[str, int]
    #: How many sources the process reads.
    sources: int

    @property
    def session_bytes(self) -> int:
        """What one source's session may hold in its caches, in their weights."""
        resident, weight = RESIDENT_PER_WEIGHT
        return max(0, self.limit - sum(self.reserved.values())) * weight // resident // self.sources

    def source_session(self) -> lance.Session:
        """A new session for one source, half of its room each for its metadata and its index cache."""
        return _session(self.session_bytes)

    @staticmethod
    def own_session() -> lance.Session:
        """A new session for one run of the annotator's own, with the :data:`OWN_SESSION_BYTES` of cache the budget reserves
        for each (`annotator.core.config.AnnotatorSettings.reserved_memory`)."""
        return _session(OWN_SESSION_BYTES)

    @classmethod
    def of(cls, limit: int, reserved: dict[str, int], sources: int) -> MemoryBudget:
        """The budget of ``limit`` with ``reserved`` taken first and the rest divided among the sessions of ``sources``.

        Raises:
            ValueError: The reserved parts leave a source's session less than :data:`LEAST_SESSION_BYTES`, naming the limit,
                every part and how many sources there are.
        """
        budget = cls(limit=limit, reserved=reserved, sources=sources)
        if budget.session_bytes < LEAST_SESSION_BYTES:
            parts = ", ".join(f"{name} {size // MiB} MiB" for name, size in budget.reserved.items())
            raise ValueError(
                f"WORKBENCH_MEMORY_LIMIT_BYTES ({limit // MiB} MiB) does not hold {parts} and at least "
                f"{LEAST_SESSION_BYTES // MiB} MiB of Lance cache for each of {sources} sources: raise the pod's memory limit "
                f"or lower what it reserves"
            )
        return budget


def _session(room: int) -> lance.Session:
    metadata = room // 2
    return lance.Session(index_cache_size_bytes=room - metadata, metadata_cache_size_bytes=metadata)


#: glibc, whose ``malloc_trim`` returns the free memory at the top of every arena to the system; ``None`` off Linux.
_LIBC: Final = ctypes.CDLL("libc.so.6") if sys.platform == "linux" else None


def release_memory() -> None:
    """Give the memory a heavy read freed back to the system (glibc's ``malloc_trim(0)``), where the media image's
    allocator settings (`.docker/media.dockerfile`) leave it trimmable; nothing off Linux."""
    if _LIBC is not None:
        _LIBC.malloc_trim(0)


__all__ = [
    "BASELINE_BYTES",
    "DEFAULT_LIMIT_BYTES",
    "HELD_COLUMN_BYTES",
    "HELD_DATASETS_BYTES",
    "HELD_DATASET_BYTES",
    "HELD_OPEN_BYTES",
    "LEAST_SESSION_BYTES",
    "OWN_SESSION_BYTES",
    "RESIDENT_PER_WEIGHT",
    "MemoryBudget",
    "MiB",
    "release_memory",
]
