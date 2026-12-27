"""A viewer pod's caches and builds share one budget, divided from the pod's memory limit.

Each source has one Lance session, which everyone who reads it shares (ADR 0051). The room the pod's limit leaves once the
baseline, the answers, the datasets held open, the derived builds, `derive`'s answers and the sort slot are reserved is
divided evenly among the sources, however many people read; and the datasets held open for them are let go, the longest
unread first, past what the budget reserves. Driven on the real registry over real pylance sessions, whose index loads and
ceilings are read back (`lance.Session.cache_diagnostics`).
"""

from __future__ import annotations

from pathlib import Path

import lance
import pyarrow as pa
import pytest
from pydantic import ValidationError

from tests.media_catalog import LAKE, write_table
from viewer.core.config import ViewerSettings
from workbench.governed.token_exchange import LakehouseCaller
from workbench.lancekit import registry as registry_module
from workbench.lancekit.registry import DatasetRegistry
from workbench.media.memory import HELD_DATASETS_BYTES, RESIDENT_PER_WEIGHT


MiB = 1024 * 1024
#: The chart's viewer answer budget (chart/values.yaml, `media.viewer`).
ANSWER_BYTES = 201326592


def _settings(root: Path, **over: object) -> ViewerSettings:
    write_table(root / "lake", ["acme", "corpus", "chunks"], pa.table({"doc_id": ["d1"]}), descriptor={"identity": {"key_fields": ["doc_id"]}})
    write_table(root / "archive", ["notes", "chunks"], pa.table({"doc_id": ["d1"]}), descriptor={"identity": {"key_fields": ["doc_id"]}})
    sources = [
        {"kind": "sjobod", "name": LAKE, "dir": str(root / "lake"), "identity": "none"},
        {"kind": "namespace", "name": "archive", "impl": "dir", "properties": {"root": str(root / "archive")}},
    ]
    return ViewerSettings.model_validate(
        {
            "WORKBENCH_SOURCES": sources,
            "WORKBENCH_OIDC_ENABLED": "false",
            "WORKBENCH_INSECURE_ALLOW_UNAUTHENTICATED": "true",
            "WORKBENCH_ANSWER_BYTES": ANSWER_BYTES,
            **over,
        }
    )


def _person(n: int) -> LakehouseCaller:
    return LakehouseCaller(subject=f"dex~person-{n}", admitted=frozenset({"archive"}))


def _ceiling(session: lance.Session) -> int:
    caches = session.cache_diagnostics()
    return sum(int(caches[cache]["backend"]["capacity_bytes"]) for cache in ("index", "metadata"))


def _loads(chunks: lance.LanceDataset) -> int:
    """How many parts of an index the session ``chunks`` is read through has loaded."""
    return chunks.session().cache_diagnostics()["index"]["activity"]["loads_succeeded"]


def test_every_sources_cache_full_beside_all_that_is_reserved_fits_the_pods_limit(tmp_path: Path) -> None:
    settings = _settings(tmp_path)
    registry = DatasetRegistry(settings)

    ceilings = [_ceiling(registry.get(dataset, _person(0)).session) for dataset in ("lake~acme$corpus", "archive~notes")]

    resident, weight = RESIDENT_PER_WEIGHT
    held = sum(settings.reserved_memory().values()) + sum(ceilings) * resident / weight
    assert ceilings[0] == ceilings[1] > 128 * MiB
    assert settings.memory_limit_bytes - 2 * MiB < held <= settings.memory_limit_bytes


def test_an_index_one_person_read_stays_read_however_many_people_come_and_go(tmp_path: Path) -> None:
    settings = _settings(tmp_path)
    notes = pa.table({"doc_id": [str(n) for n in range(2000)], "text": [f"w{n % 7} w{n % 11}" for n in range(2000)]})
    write_table(tmp_path / "archive", ["texts", "chunks"], notes, descriptor={"identity": {"key_fields": ["doc_id"]}}).create_scalar_index("text", "INVERTED")
    now = [0.0]
    registry = DatasetRegistry(settings, clock=lambda: now[0])

    loads = []
    for person in range(40):
        chunks = registry.get("archive~texts", _person(person)).dataset("chunks")
        before = _loads(chunks)
        chunks.to_table(full_text_query={"query": "w1 w2", "columns": ["text"]}, columns=["doc_id"], limit=50)
        loads.append(_loads(chunks) - before)
        now[0] += registry_module.HANDLE_IDLE_S  # Everyone before has gone quiet, and what they held is let go.

    assert (loads[0] > 0, loads[1:]) == (True, [0] * 39)


def test_the_datasets_held_open_are_let_go_the_longest_unread_first_past_what_they_may_weigh(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    registry = DatasetRegistry(_settings(tmp_path))
    one = registry.get("lake~acme$corpus", _person(0)).weight
    assert HELD_DATASETS_BYTES // one > 300
    monkeypatch.setattr(registry_module, "HELD_DATASETS_BYTES", 2 * one)
    registry.get("lake~acme$corpus", _person(1))
    registry.get("lake~acme$corpus", _person(0))

    registry.get("lake~acme$corpus", _person(2))

    held = [person for person in range(3) if registry.held("lake~acme$corpus", _person(person)) is not None]
    assert held == [0, 2]


@pytest.mark.parametrize(
    ("limit_mib", "named"),
    [
        # Nothing but the sessions fits: 1024 MiB does not hold the reserved parts at all.
        (1024, r"datasets held open 256 MiB, derived builds 352 MiB, derive answers 48 MiB, sort or filter 256 MiB, signed reads 14 MiB"),
        # 1549 - 1438.5 reserved leaves 110.5 MiB, 63 of cache weight at 7/4, under the 64 MiB two sources need at 32 each.
        (1549, r"at least 32 MiB of Lance cache for each of 2 sources"),
    ],
)
def test_settings_that_do_not_fit_the_pods_limit_are_refused_naming_the_bound(tmp_path: Path, limit_mib: int, named: str) -> None:
    with pytest.raises(ValidationError, match=rf"WORKBENCH_MEMORY_LIMIT_BYTES \({limit_mib} MiB\) does not hold .*{named}"):
        _settings(tmp_path, WORKBENCH_MEMORY_LIMIT_BYTES=limit_mib * MiB)


def test_settings_that_just_fit_the_pods_limit_are_taken(tmp_path: Path) -> None:
    assert _settings(tmp_path, WORKBENCH_MEMORY_LIMIT_BYTES=1551 * MiB).memory.session_bytes >= 32 * MiB
