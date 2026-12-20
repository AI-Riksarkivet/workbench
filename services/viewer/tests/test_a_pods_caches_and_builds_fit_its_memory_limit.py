"""A viewer pod's caches and builds share one budget, divided from the pod's memory limit.

The Lance sessions are the caller's own (`workbench.lancekit.sessions.CallerSessions`), and the process keeps up to
`CALLER_SESSIONS` callers' per source. The room the pod's limit leaves them once the baseline, the answers, the derived
builds, the sort slot and the viewer's own session are reserved is divided among the callers kept now, so however many
callers come the caches cannot be asked to hold more than the pod has (driven for every service in
`packages/workbench/tests/test_the_callers_sessions_never_hold_more_than_the_pods_room.py`), and one caller reading alone
can keep an index. Driven on the real registry over real pylance sessions, whose index loads are read back
(`lance.Session.cache_diagnostics`), with the registry's injected clock.
"""

from __future__ import annotations

from pathlib import Path

import numpy as np
import pyarrow as pa
import pytest
from pydantic import ValidationError

from tests.media_catalog import LAKE, write_table
from viewer.core.config import ViewerSettings
from workbench.governed.token_exchange import LakehouseCaller
from workbench.lancekit.registry import DatasetRegistry
from workbench.media.memory import CALLER_SESSIONS


MiB = 1024 * 1024
#: The chart's viewer answer budget (chart/values.yaml, `media.viewer`).
ANSWER_BYTES = 201326592


def _settings(root: Path, **over: object) -> ViewerSettings:
    write_table(root / "lake", ["acme", "corpus", "chunks"], pa.table({"doc_id": ["d1"]}), descriptor={"identity": {"key_fields": ["doc_id"]}})
    write_table(root / "archive", ["notes", "chunks"], pa.table({"doc_id": ["d1"]}), descriptor={"identity": {"key_fields": ["doc_id"]}})
    sources = [
        {"kind": "rask", "name": LAKE, "dir": str(root / "lake"), "identity": "none"},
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


def test_a_caller_reading_alone_after_the_others_went_quiet_keeps_a_full_text_index_once_read(tmp_path: Path) -> None:
    settings = _settings(tmp_path)
    # 400,000 rows of twelve words: an inverted index holding about 3.2 MB in the cache once read, more than the index
    # cache of a 127th of the room (1.9 MiB of the 485 MiB at 2048Mi: the 126 pairs of the 63 callers below and this
    # caller's) holds.
    words = np.random.default_rng(1).integers(0, 2000, size=(400_000, 12))
    notes = pa.table({"doc_id": [str(n) for n in range(400_000)], "text": [" ".join(f"w{w}" for w in row) for row in words.tolist()]})
    write_table(tmp_path / "archive", ["texts", "chunks"], notes, descriptor={"identity": {"key_fields": ["doc_id"]}}).create_scalar_index("text", "INVERTED")
    now = [0.0]
    registry = DatasetRegistry(settings, clock=lambda: now[0])
    for person in range(1, CALLER_SESSIONS):
        for dataset in ("lake~acme$corpus", "archive~notes"):
            registry.get(dataset, _person(person))
    now[0] += 3600.0
    chunks = registry.get("archive~texts", _person(0)).dataset("chunks")

    loads = []
    for _ in range(5):
        chunks.to_table(full_text_query={"query": "w1 w2", "columns": ["text"]}, columns=["doc_id"], limit=50)
        loads.append(chunks.session().cache_diagnostics()["index"]["activity"]["loads_succeeded"])

    assert (loads[0] > 0, loads[1:]) == (True, [loads[0]] * 4)


@pytest.mark.parametrize(
    ("limit_mib", "named"),
    [
        # Nothing but the sessions fits: 1024 MiB does not hold the reserved parts at all.
        (1024, r"derived builds 352 MiB, derive answers 48 MiB, sort 256 MiB"),
        # The viewer's own session tips it: 1458 - 1248 reserved (the 128 pairs' own 64 MiB included) leaves 210 MiB, 120
        # of cache weight at 7/4, under the 128 MiB two sources' 128 pairs need at 1 MiB each; without it 129.
        (1458, r"own sessions 16 MiB, .* and 128 callers' sessions on its sources, each pair's session given at least 1 MiB"),
        # Only the pairs' own memory tips it: 1448 - 1248 leaves 200 MiB, 114 of weight; without the 64 MiB, 150, while
        # without the own session alone it would still be 123.
        (1448, r"callers' sessions' own 64 MiB and 128 callers' sessions on its sources"),
    ],
)
def test_settings_that_do_not_fit_the_pods_limit_are_refused_naming_the_bound(tmp_path: Path, limit_mib: int, named: str) -> None:
    with pytest.raises(ValidationError, match=rf"WORKBENCH_MEMORY_LIMIT_BYTES \({limit_mib} MiB\) does not hold .*{named}"):
        _settings(tmp_path, WORKBENCH_MEMORY_LIMIT_BYTES=limit_mib * MiB)
