"""The Lance sessions a process keeps for its callers, and the one pool of cache room they share.

PER CALLER, NEVER PER PROCESS. A session's object-store registry reuses a live store for the same location whatever
credential the next open was vended: measured 2026-11-14 on pylance 13.0.0 and lancedb 0.40.0, against a store that admits
one access key, a second caller opening a table on a session where the first caller's open of it was still alive read the
table signed with the first caller's key, and on a session of its own was refused on its own key. So every open a caller
makes on a source shares that caller's own sessions (:class:`CallerSessions`), never another caller's.

ROOM BY THE CALLERS KEPT, NOT BY THE MOST THERE MAY BE. The pod's memory budget leaves its callers' sessions one pool of
cache room (`workbench.media.memory.MemoryBudget.session_share`), and :class:`SessionPool` divides it evenly among the
(caller, source) pairs the registry keeps now: one pair kept alone holds the whole room, 64 a 64th each. A large index is
kept only in a cache that holds it whole: measured 2026-12-07 on pylance 15.0.0, 30 full-text queries over a
10,000,000-row table, whose inverted index holds 83 MB in the cache once read, loaded 153 entries at every index ceiling
from 1.6 to 64 MiB (40 ms a query: the large posting entries were read again for every query, and only small entries
stayed, 15 of them at 0.5 MiB) and 124, the first query's, at 80 MiB and above (4 ms); a lancedb session's index cache, through which
lancedb's own full-text query reads, measured the same (38 ms at 1 MiB, 4 ms at 256 MiB). A ceiling divided by every
session a pod may ever keep (1.56 MiB a session on the chart's viewer) keeps no such index, so the room is divided by the
pairs kept now, as they come and go.

WHAT IS BOUNDED. The ceilings the pool gives, summed over every session that can still hold anything, never pass the
room: a kept pair's lance and lancedb sessions, and every lancedb session retired or dropped while a connection made on
it is alive (:class:`_Lease`, charged to the room until then). A ceiling is in the cache's own weights
(`lance_docs/lance/guide/performance.md:296-298`: cache-policy weights with key accounting, not the deep size nor the process's resident memory), so
it bounds what the caches keep, not what a session costs beside them.

A ``lance.Session`` is resized where it stands (``set_index_cache_capacity``, ``set_metadata_cache_capacity``), which
evicts at once what the new ceiling does not hold (`lance_docs/lance/guide/performance.md:191-194`; measured on pylance
15.0.0: an 80 MB index cache set to 1 MiB held 0 bytes on the next diagnostics, a session at 0 still answers, keeping
nothing, and 1,600 full-text answers read on 8 threads while another thread resized their session 37 million times were
all right). A ``lancedb.Session`` cannot be resized (lancedb 0.42.1 offers its constructor, ``size_bytes`` and
``approx_num_items``), so a pair's is made only at its first lancedb open (search, and the annotator's similar items; the
viewer never makes one), at a quarter of the pair's share then, the lance session keeping the rest; and it is retired,
made again at the next lancedb open, once the share falls below twice it (callers came) or rises past sixteen times it
(callers left). A retired or dropped one stays charged to the room while any connection made on it is alive: the
registry lets go of its handles' (`workbench.lancekit.registry.DatasetHandle.release_lancedb`), and a read under way on
one may go on filling it up to its ceiling, which the room still counts, until the read lets go of its table; when its
last connection is collected the charge returns to the pairs kept.
"""

from __future__ import annotations

import threading
import weakref
from collections import deque

import lance
import lancedb

from workbench.media.memory import LANCEDB_PART


class _Lease:
    """One lancedb session, what it was made to hold (index and metadata together), and how many connections made on it
    are alive; charged to the room from its making until it is retired or dropped and its last connection is gone."""

    def __init__(self, ceiling: int) -> None:
        metadata = ceiling // 2
        self.session = lancedb.Session(index_cache_size_bytes=ceiling - metadata, metadata_cache_size_bytes=metadata)
        self.ceiling = ceiling
        self.connections = 0
        self.retired = False


class LancedbGrant:
    """A lancedb session handed out for one connection, counted against its lease from the moment it is handed out, so a
    retirement before the connection exists still finds it held (:meth:`CallerSessions.connected`)."""

    def __init__(self, session: lancedb.Session, generation: int, lease: _Lease | None) -> None:
        self.session = session
        self.generation = generation
        self.lease = lease


class CallerSessions:
    """One caller's sessions on one source: its ``lance.Session``, resized as the pool's room changes, and its
    ``lancedb.Session``, made on its first lancedb open (:meth:`lancedb_session`)."""

    def __init__(self, pool: SessionPool) -> None:
        self._pool = pool
        #: Sized by :meth:`SessionPool.admit`; nothing is kept before it.
        self.lance = lance.Session(index_cache_size_bytes=0, metadata_cache_size_bytes=0)
        #: What the lance session was last given, index and metadata together.
        self.lance_ceiling = 0
        self._lease: _Lease | None = None
        #: Which lancedb session is current: a connection or a table made on an earlier one is let go, never reused.
        self.generation = 0

    @property
    def lancedb_ceiling(self) -> int:
        """What the current lancedb session was made to hold; 0 while there is none."""
        return 0 if self._lease is None else self._lease.ceiling

    def lancedb_session(self) -> LancedbGrant:
        """The caller's lancedb session for one new connection, made at a quarter of the caller's share where there is
        none, and counted against it until :meth:`connected`'s connection is collected or :meth:`unused` says none was
        made."""
        return self._pool.lancedb_of(self)

    def connected(self, grant: LancedbGrant, connection: object) -> None:
        """Hold ``grant``'s lancedb session charged until ``connection``, made on it, is collected."""
        if grant.lease is not None:
            self._pool.hold_until_collected(grant.lease, connection)

    def unused(self, grant: LancedbGrant) -> None:
        """No connection was made on ``grant``: let its count go."""
        if grant.lease is not None:
            self._pool.let_go(grant.lease)


class SessionPool:
    """The cache room every kept caller's sessions share, divided evenly among the pairs kept now.

    Thread-safe: every change of who is kept, every resize, every lancedb session made and every lease let go happens
    under one lock, which never waits on another lock; the sessions that shrink are resized before those that grow, so
    at no point do the charged ceilings sum past the room. A connection's collection only queues its lease
    (:meth:`CallerSessions.connected`), which the next call under the lock settles, so a collection never takes the lock.
    """

    def __init__(self, room: int, *, lancedb: bool) -> None:
        if not isinstance(room, int):
            raise TypeError(f"room must be an int of bytes, not {type(room).__name__}")
        self._room = room
        #: Whether a pair's lancedb session is given a part of its share; where not (a service that never opens through
        #: lancedb, `workbench.media.config.MediaSettings.reads_through_lancedb`), one asked for holds nothing.
        self._lancedb = lancedb
        self._lock = threading.Lock()
        self._kept: list[CallerSessions] = []
        #: Retired or dropped lancedb sessions a connection made on them still holds: charged until it is collected.
        self._draining: list[_Lease] = []
        #: Leases one of whose connections was collected, settled under the lock (``deque.append`` takes no lock).
        self._let_go: deque[_Lease] = deque()
        #: Every ceiling the pool has given that something can still hold, kept as each one changes, and the most it was.
        self._charged = 0
        self._high_water = 0

    def charged(self) -> tuple[int, int]:
        """What the pool has charged now (the lance sessions' ceilings, every pair's lancedb session's and those
        draining), and the most it ever charged, counted at every single resize: neither ever passes the room."""
        with self._lock:
            return self._charged, self._high_water

    def _charge(self, delta: int) -> None:
        self._charged += delta
        self._high_water = max(self._high_water, self._charged)

    def _resize(self, sessions: CallerSessions, room: int) -> None:
        """Give ``sessions``' lance session ``room`` bytes of cache, half each to its metadata and its index cache; a
        growth is charged before the session grows, a shrink after it has shrunk."""
        delta = room - sessions.lance_ceiling
        if delta > 0:
            self._charge(delta)
        metadata = room // 2
        sessions.lance.set_index_cache_capacity(room - metadata)
        sessions.lance.set_metadata_cache_capacity(metadata)
        sessions.lance_ceiling = room
        if delta < 0:
            self._charge(delta)

    def admit(self) -> tuple[CallerSessions, list[CallerSessions]]:
        """A new caller's sessions, kept and given their share, every kept caller's resized to theirs; with the callers
        whose lancedb session was retired, whose handles are to let it go."""
        with self._lock:
            self._settle()
            sessions = CallerSessions(self)
            self._kept.append(sessions)
            return sessions, self._rebalance()

    def release(self, sessions: CallerSessions) -> list[CallerSessions]:
        """Stop keeping ``sessions``: their lance session holds nothing from now (a read still on it carries on), their
        lancedb session drains (:class:`_Lease`), and the rest share the room; with the callers whose lancedb session
        was retired."""
        with self._lock:
            self._settle()
            if sessions in self._kept:
                self._kept.remove(sessions)
            self._resize(sessions, 0)
            self._retire(sessions)
            return self._rebalance()

    def settle(self) -> list[CallerSessions]:
        """Return the room of the draining lancedb sessions whose last connection was collected to the kept pairs; with
        the callers whose lancedb session that retired. Takes the lock only when a connection was collected."""
        if not self._let_go:
            return []
        with self._lock:
            return self._rebalance() if self._settle() else []

    def lancedb_of(self, sessions: CallerSessions) -> LancedbGrant:
        """A grant of ``sessions``' lancedb session for one connection, the session made where there is none at a
        quarter of their share, the lance session shrunk to the rest first. A caller no longer kept is given one that
        holds nothing."""
        with self._lock:
            if sessions not in self._kept or not self._lancedb:
                return LancedbGrant(lancedb.Session(index_cache_size_bytes=0, metadata_cache_size_bytes=0), sessions.generation, None)
            if sessions._lease is None:
                share = self._share()
                ceiling = share // LANCEDB_PART
                self._resize(sessions, share - ceiling)
                self._charge(ceiling)
                sessions._lease = _Lease(ceiling)
                sessions.generation += 1
            sessions._lease.connections += 1
            return LancedbGrant(sessions._lease.session, sessions.generation, sessions._lease)

    def hold_until_collected(self, lease: _Lease, connection: object) -> None:
        """Keep ``lease`` counted until ``connection`` is collected; the collection only queues it (no lock taken)."""
        weakref.finalize(connection, self._let_go.append, lease)

    def let_go(self, lease: _Lease) -> None:
        """One count of ``lease`` is no longer held; settled under the lock at the next call."""
        self._let_go.append(lease)

    def _share(self) -> int:
        """What one kept pair's sessions may hold now: the room less what drains, divided by the pairs kept."""
        return (self._room - sum(lease.ceiling for lease in self._draining)) // max(1, len(self._kept))

    def _retire(self, sessions: CallerSessions) -> None:
        """Retire ``sessions``' lancedb session: draining while a connection made on it lives, gone otherwise."""
        lease = sessions._lease
        if lease is None:
            return
        sessions._lease = None
        sessions.generation += 1
        lease.retired = True
        if lease.connections:
            self._draining.append(lease)
        else:
            self._charge(-lease.ceiling)

    def _settle(self) -> bool:
        """Count down the connections collected; a retired lease with none left stops being charged. Whether any did."""
        freed = False
        while self._let_go:
            lease = self._let_go.popleft()
            lease.connections -= 1
            if lease.retired and lease.connections == 0 and lease in self._draining:
                self._draining.remove(lease)
                self._charge(-lease.ceiling)
                freed = True
        return freed

    def _rebalance(self) -> list[CallerSessions]:
        """Size every kept pair's sessions to the share; under the lock."""
        retired: list[CallerSessions] = []
        while True:
            # A retirement moves its lease to draining while a connection holds it, which lowers the share again.
            share = self._share()
            out = [kept for kept in self._kept if kept._lease is not None and not share // 16 <= kept.lancedb_ceiling <= share // 2]
            if not out:
                break
            for sessions in out:
                self._retire(sessions)
            retired.extend(out)
        targets = [(sessions, share - sessions.lancedb_ceiling) for sessions in self._kept]
        for sessions, room in sorted(targets, key=lambda target: target[1] - target[0].lance_ceiling):
            self._resize(sessions, room)
        return retired


__all__ = ["CallerSessions", "LancedbGrant", "SessionPool"]
