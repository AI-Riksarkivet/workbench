"""`derive` answers only the viewer's pod: a projected ServiceAccount token for `derive`'s own audience, of the viewer's
ServiceAccount, verified on every request against the key set the cluster's issuer publishes.

Driven through the real viewer and `derive` on their sockets (`tests.derive_service`), the keys read through the
development cluster's issuer mirror: a link the viewer signed for one recording is handed to `derive` by each caller in
turn. No token, the viewer's own token for another audience (the lakehouse's), another of the release's pods with a token
for `derive`'s audience, and a token another issuer signed are each refused before the cell is read; the viewer's token,
as its projection holds it, has the waveform answered.
"""

from __future__ import annotations

from collections.abc import Callable
from pathlib import Path

import httpx
import pytest
from services.derive.tests.conftest import DATASET

from tests.derive_service import DERIVE_AUDIENCE, VIEWER_ACCOUNT, Pair, viewer_and_derive
from tests.identity import ServiceAccountIssuer
from tests.openbao import WorkbenchStore


def _link(pair: Pair) -> str:
    [signed] = pair.viewer.post("/api/signed-media", json={"dataset": DATASET, "items": [{"role": "media", "doc_id": "light"}]}).json()["urls"]
    return str(signed["url"]).rsplit("/", 1)[1]


def _strangers_issuer(pair: Pair) -> str:
    stranger = ServiceAccountIssuer()
    try:
        return stranger.mint(VIEWER_ACCOUNT, audience=DERIVE_AUDIENCE)
    finally:
        stranger.close()


CALLERS: dict[str, tuple[Callable[[Pair], str | None], int, str]] = {
    "no-token": (lambda pair: None, 401, "derive is asked only with a pod's token for its audience"),
    "another-audience": (lambda pair: pair.cluster.mint(VIEWER_ACCOUNT, audience="rask-catalog"), 401, "Invalid or expired token"),
    "another-pod": (
        lambda pair: pair.cluster.mint("workbench-annotator", audience=DERIVE_AUDIENCE),
        403,
        "system:serviceaccount:workbench:workbench-annotator may not ask derive",
    ),
    "another-issuer": (_strangers_issuer, 401, "Invalid or expired token"),
    "the-viewer": (lambda pair: pair.viewer_token.read_text(), 200, ""),
}


@pytest.mark.parametrize("caller", list(CALLERS))
def test_derive_answers_the_viewers_pod_and_refuses_every_other_caller(
    tmp_path: Path, secret_store: WorkbenchStore, cluster: ServiceAccountIssuer, recordings: dict[str, object], caller: str
) -> None:
    token_of, status, detail = CALLERS[caller]
    with viewer_and_derive({**recordings, **secret_store.viewer(tmp_path)}, cluster, tmp_path) as pair:
        token = token_of(pair)
        headers = {"Authorization": f"Bearer {token}"} if token is not None else {}
        answer = httpx.post(f"{pair.derive}/api/v1/peaks", json={"link": _link(pair)}, headers=headers, timeout=60)

    assert answer.status_code == status, answer.text
    if status == 200:
        assert answer.json()["decoded"] == 1.0
    else:
        assert answer.json()["detail"] == detail
