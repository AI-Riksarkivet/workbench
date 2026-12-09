"""A decode that needs more memory than `derive` gives one decode fails that one request, saying so, and nothing else stops.

Each decode runs in a process of its own under an address-space limit (`derive.decode`), so the allocation past it fails
inside that process and `derive` answers that request 422 with the reason, while the kernel kills nothing: the next
decode answers, and so does the viewer. Driven through the real viewer and `derive` on their sockets
(`tests.derive_service`), `derive` giving each decode 400 MiB (`conftest.DECODE_CAP`): the heavy recording's waveform fails with the limit named,
then the light one's is answered, and the viewer goes on listing its datasets.
"""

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
        heavy = pair.viewer.get(f"/api/datasets/{DATASET}/documents/heavy/peaks")
        light = pair.viewer.get(f"/api/datasets/{DATASET}/documents/light/peaks")
        listed = pair.viewer.get("/api/datasets")

    assert (heavy.status_code, heavy.headers["content-type"], heavy.json()["detail"]) == (
        422,
        "application/problem+json",
        "decoding this media needs more than the 400 MiB one decode may map",
    )
    assert (light.status_code, read_table(light).to_pylist()[0]["decoded"]) == (200, 1.0)
    assert listed.status_code == 200
    # Each decode's process was spawned, not forked from the serving process, so no at-fork hook ran in a copy of it.
    assert not pair.forked.exists(), pair.forked.read_text()
