"""A decode that needs more memory than one may map fails its own request, and nothing else."""

from __future__ import annotations

from pathlib import Path

from services.derive.tests.conftest import DATASET, DECODE_CAP

from tests.arrow_answer import read_table
from tests.derive_service import viewer_and_derive
from tests.identity import ServiceAccountIssuer
from tests.openbao import WorkbenchStore


def test_a_decode_past_its_memory_fails_with_the_reason_and_the_next_request_is_answered(
    tmp_path: Path, secret_store: WorkbenchStore, cluster: ServiceAccountIssuer, recordings: dict[str, object]
) -> None:
    limit = {"DERIVE_DECODE_MEMORY_BYTES": str(DECODE_CAP)}
    with viewer_and_derive({**recordings, **secret_store.viewer(tmp_path)}, cluster, tmp_path, derive_env=limit) as pair:
        heavy = pair.viewer.get(f"/api/datasets/{DATASET}/documents/peaks?key=heavy")
        light = pair.viewer.get(f"/api/datasets/{DATASET}/documents/peaks?key=light")
        listed = pair.viewer.get("/api/datasets")

    assert (heavy.status_code, heavy.headers["content-type"], heavy.json()["detail"]) == (
        422,
        "application/problem+json",
        "decoding this media needs more than the 400 MiB one decode may map",
    )
    assert (light.status_code, read_table(light).to_pylist()[0]["decoded"]) == (200, 1.0)
    assert listed.status_code == 200
    # A child forked by the serving process would have written this file, so each decode's process was spawned.
    assert not pair.forked.exists(), pair.forked.read_text()
