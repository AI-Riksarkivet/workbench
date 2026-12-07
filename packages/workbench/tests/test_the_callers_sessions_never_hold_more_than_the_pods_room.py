"""The callers' Lance sessions share one room, the pod's budget less everything it reserves, and never hold past it.

Each (caller, source) pair the registry keeps has a ``lance.Session`` and, on its first lancedb open, a
``lancedb.Session`` (`workbench.lancekit.sessions`); the room is divided among the pairs kept now, so it is resized as
callers come and go, and a lancedb session, which cannot be resized, is retired and made again. Driven on the real
registry over real pylance and lancedb sessions on a directory catalog. A lance session's ceiling is read back from
Lance (`lance.Session.cache_diagnostics`); a lancedb session reports none (lancedb 0.42.1: only ``size_bytes`` and
``approx_num_items``), so it is counted at the ceiling it was made with, and the pool's own running count of everything
it charged, kept at each single resize, is held to the room too (`DatasetRegistry.sessions_charged`). Time is the
registry's injected clock.
"""

from __future__ import annotations

import gc
import threading
import weakref
from pathlib import Path

import pyarrow as pa
import pytest

from tests.media_catalog import write_table
from workbench.governed.token_exchange import LakehouseCaller
from workbench.lancekit.registry import SESSION_IDLE_S, DatasetRegistry
from workbench.lancekit.sessions import CallerSessions
from workbench.media.config import MediaSettings
from workbench.media.memory import CALLER_SESSIONS, LANCEDB_PART


SOURCES = ("lake", "archive")


def _settings(root: Path) -> MediaSettings:
    """Two sources, each one dataset ``<source>~notes`` holding the table ``chunks``."""
    for source in SOURCES:
        write_table(root / source, ["notes", "chunks"], pa.table({"doc_id": ["d1", "d2"]}), descriptor={"identity": {"key_fields": ["doc_id"]}})
    sources = [{"kind": "namespace", "name": source, "impl": "dir", "properties": {"root": str(root / source)}} for source in SOURCES]
    return MediaSettings.model_validate({"WORKBENCH_SOURCES": sources})


def _person(n: int) -> LakehouseCaller:
    return LakehouseCaller(subject=f"dex~person-{n}", admitted=frozenset(SOURCES))


def _lance_ceiling(pair: CallerSessions) -> int:
    """The ceilings Lance itself reports for the pair's lance session."""
    caches = pair.lance.cache_diagnostics()
    return sum(int(caches[name]["backend"]["capacity_bytes"]) for name in ("index", "metadata"))


@pytest.mark.parametrize("callers", [CALLER_SESSIONS, CALLER_SESSIONS + 8])
def test_the_sessions_of_every_caller_a_pod_keeps_hold_no_more_than_its_room(tmp_path: Path, callers: int) -> None:
    settings = _settings(tmp_path)
    room = settings.memory.session_share
    registry = DatasetRegistry(settings)
    pairs: list[weakref.ref[CallerSessions]] = []
    for person in range(callers):
        for source in SOURCES:
            handle = registry.get(f"{source}~notes", _person(person))
            if person % 2:
                # A lancedb open makes the pair's lancedb session at a part of its share then, which the callers after
                # it shrink until it is retired.
                handle.open_table("chunks")
            pairs.append(weakref.ref(handle.sessions))
    gc.collect()
    live = {id(pair): pair for ref in pairs if (pair := ref()) is not None}
    held = sum(_lance_ceiling(pair) + pair.lancedb_ceiling for pair in live.values())
    charged, high_water = registry.sessions_charged()

    assert (len(live), max(0, held - room), max(0, charged - room), max(0, high_water - room)) == (len(SOURCES) * min(callers, CALLER_SESSIONS), 0, 0, 0)


def test_callers_coming_and_going_on_many_threads_never_charge_past_the_room(tmp_path: Path) -> None:
    """Sixteen threads at once: callers arrive (past the cap on each source), open through Lance and lancedb, and leave by
    the clock; at every single resize the pool's charge stays inside the room, and once every read has let go what it
    holds, the charge is exactly what Lance reports for the kept lance sessions and the lancedb ceilings they hold."""
    settings = _settings(tmp_path)
    room = settings.memory.session_share
    now = [0.0]
    registry = DatasetRegistry(settings, clock=lambda: now[0])
    made: list[weakref.ref[CallerSessions]] = []
    failures: list[BaseException] = []

    def reader(worker: int) -> None:
        try:
            for step in range(40):
                person = worker * 40 + step
                handle = registry.get(f"{SOURCES[step % 2]}~notes", _person(person))
                made.append(weakref.ref(handle.sessions))
                if person % 3 == 0:
                    handle.open_table("chunks").count_rows()
                handle.dataset("chunks").count_rows()
                if step % 10 == 9:
                    now[0] += SESSION_IDLE_S / 4
        except BaseException as failure:  # noqa: BLE001 - every thread's failure is the test's
            failures.append(failure)

    threads = [threading.Thread(target=reader, args=(worker,)) for worker in range(16)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    gc.collect()
    made.append(weakref.ref(registry.get("lake~notes", _person(0)).sessions))
    live = {id(pair): pair for ref in made if (pair := ref()) is not None}
    charged, high_water = registry.sessions_charged()

    assert (failures, max(0, high_water - room), charged) == ([], 0, sum(_lance_ceiling(pair) + pair.lancedb_ceiling for pair in live.values()))


def test_a_callers_lancedb_session_is_retired_as_callers_come_and_made_again_at_its_new_share(tmp_path: Path) -> None:
    """A caller opening through lancedb alone has its lancedb session made at a part of the whole room; once 63 more
    callers came it is retired and the next open makes it at a part of a 64th; once they went quiet, at a part of the
    whole room again, each a new generation, whose opens the handle does not share with the retired one's."""
    settings = _settings(tmp_path)
    room = settings.memory.session_share
    now = [0.0]
    registry = DatasetRegistry(settings, clock=lambda: now[0])
    reader = registry.get("lake~notes", _person(0))
    seen: list[tuple[int, int]] = []

    # Each read lets go of its table, as a request does, so no retired session is left draining.
    reader.open_table("chunks").count_rows()
    seen.append((reader.sessions.lancedb_ceiling, reader.sessions.generation))
    for person in range(1, CALLER_SESSIONS):
        registry.get("lake~notes", _person(person))
    registry.get("lake~notes", _person(0)).open_table("chunks").count_rows()
    seen.append((reader.sessions.lancedb_ceiling, reader.sessions.generation))
    now[0] += SESSION_IDLE_S
    registry.get("lake~notes", _person(0)).open_table("chunks").count_rows()
    seen.append((reader.sessions.lancedb_ceiling, reader.sessions.generation))
    _, high_water = registry.sessions_charged()

    assert [ceiling for ceiling, _ in seen] == [room // LANCEDB_PART, room // CALLER_SESSIONS // LANCEDB_PART, room // LANCEDB_PART]
    assert ([generation for _, generation in seen] == sorted({generation for _, generation in seen}), max(0, high_water - room)) == (True, 0)


def test_a_read_under_way_when_its_caller_is_dropped_still_answers_and_its_sessions_hold_nothing_after(tmp_path: Path) -> None:
    """A request holding a caller's dataset and lancedb table when the registry drops the caller (they went quiet) reads
    on, right; the dropped lance session keeps nothing from then, and the lancedb session stays charged to the room only
    until the request lets go of its table."""
    settings = _settings(tmp_path)
    now = [0.0]
    registry = DatasetRegistry(settings, clock=lambda: now[0])
    handle = registry.get("lake~notes", _person(0))
    dataset = handle.dataset("chunks")
    table = handle.open_table("chunks")
    ceiling = handle.sessions.lancedb_ceiling
    now[0] += SESSION_IDLE_S
    other = registry.get("lake~notes", _person(1)).sessions
    while_held = (registry.sessions_charged()[0], _lance_ceiling(other))

    rows = (dataset.count_rows(), table.count_rows(), _lance_ceiling(handle.sessions))
    del table
    gc.collect()
    registry.get("lake~notes", _person(1))
    after = (registry.sessions_charged()[0], _lance_ceiling(other))

    room = settings.memory.session_share
    # While the table is held its lancedb session is charged, and the caller kept has the room less it; once it is let
    # go, the caller kept has the whole room.
    assert (rows, while_held, after) == ((2, 2, 0), (room, room - ceiling), (room, room))
