"""A viewer pod's caches and builds share one budget, divided from the pod's memory limit.

The Lance sessions are the caller's own (`workbench.lancekit.registry.CallerSessions`), and the process keeps up to
`CALLER_SESSIONS` callers' per source. Their cache ceilings are what remains of the pod's limit once the baseline, the
answers, the derived builds and the sort slot are reserved, divided by the sessions kept, so however many callers come
the caches cannot be asked to hold more than the pod has. Driven on the real registry over real pylance sessions, whose
own ceilings are read back (`lance.Session.cache_diagnostics`); a session counts while anything the registry keeps still
holds it (a weak reference to its pair stays alive). ``lancedb.Session`` reports no capacity (lancedb 0.42.1: only
``size_bytes`` and ``approx_num_items``), so each caller's lancedb session is counted at its lance session's ceilings,
which the registry gives both (`CallerSessions.fresh`).
"""

from __future__ import annotations

import gc
import weakref
from pathlib import Path

import lance
import pyarrow as pa
import pytest
from pydantic import ValidationError

from tests.media_catalog import LAKE, write_table
from viewer.core.config import ViewerSettings
from workbench.governed.token_exchange import LakehouseCaller
from workbench.lancekit.registry import CallerSessions, DatasetRegistry
from workbench.media.memory import CALLER_SESSIONS


MiB = 1024 * 1024
#: The chart's viewer answer budget (chart/values.yaml, `media.viewer`).
ANSWER_BYTES = 201326592
#: A caller's sessions on a source: one lance and one lancedb, given the same ceilings.
SESSIONS_PER_CALLER = 2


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


def _ceiling(session: lance.Session) -> int:
    caches = session.cache_diagnostics()
    return sum(int(caches[name]["backend"]["capacity_bytes"]) for name in ("index", "metadata"))


def test_the_sessions_of_every_caller_a_pod_keeps_hold_no_more_than_the_budgets_share(tmp_path: Path) -> None:
    settings = _settings(tmp_path)
    registry = DatasetRegistry(settings)
    pairs: list[weakref.ref[CallerSessions]] = []
    for person in range(3 * CALLER_SESSIONS):
        caller = LakehouseCaller(subject=f"dex~person-{person}", admitted=frozenset({"archive"}))
        for dataset in ("lake~acme$corpus", "archive~notes"):
            pairs.append(weakref.ref(registry.get(dataset, caller).sessions))
    gc.collect()
    live = {id(pair): pair for ref in pairs if (pair := ref()) is not None}

    ceilings = SESSIONS_PER_CALLER * sum(_ceiling(pair.lance) for pair in live.values())

    assert (len(live), ceilings <= settings.memory.session_share) == (2 * CALLER_SESSIONS, True)


def test_settings_that_do_not_fit_the_pods_limit_are_refused_naming_the_bound(tmp_path: Path) -> None:
    with pytest.raises(ValidationError, match=r"WORKBENCH_MEMORY_LIMIT_BYTES \(1024 MiB\) does not hold .*derived builds 352 MiB, sort 256 MiB"):
        _settings(tmp_path, WORKBENCH_MEMORY_LIMIT_BYTES=1024 * MiB)
