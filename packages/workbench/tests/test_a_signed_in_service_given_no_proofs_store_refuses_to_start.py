"""A media service with sign-in on refuses to start when it is given nowhere to record the DPoP proofs it accepts.

A replica that kept its proofs to itself would accept a proof another replica had already taken, so the shared lifespan
never picks that weaker record on its own: the pod's settings name the proofs' database (the chart does whenever sign-in
is on), and a test that wants proofs kept in memory says so (`tests.media_services.proofs_in_memory`). This runs each
service's real app and lifespan, signed in, with neither.
"""

from __future__ import annotations

from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from tests.identity import IDP_ID, WORKBENCH_AUDIENCE, Provider
from tests.media_services import SERVICES, built
from tests.openfga import OpenFgaStore
from tests.postgres import StateDatabase
from workbench.media.lifespan import ProofStoreMissingError


@pytest.mark.parametrize("service", SERVICES)
def test_a_signed_in_service_named_no_proofs_store_refuses_to_start(
    service: str, oidc_provider: Provider, openfga_store: OpenFgaStore, state_database: StateDatabase, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    env = {
        "WORKBENCH_SOURCES": [{"kind": "namespace", "name": "archive", "impl": "dir", "properties": {"root": str(tmp_path)}}],
        "WORKBENCH_FGA_ENABLED": True,
        "WORKBENCH_FGA_API_URL": openfga_store.url,
        "WORKBENCH_FGA_STORE": openfga_store.name,
        "WORKBENCH_FGA_MODEL_ID": openfga_store.model_id,
        "WORKBENCH_OIDC_ENABLED": True,
        "WORKBENCH_OIDC_ISSUER": oidc_provider.issuer,
        "WORKBENCH_OIDC_AUDIENCE": WORKBENCH_AUDIENCE,
        "WORKBENCH_OIDC_IDP_ID": IDP_ID,
        "WORKBENCH_OIDC_ALLOW_INSECURE": True,
        "WORKBENCH_INSECURE_ALLOW_UNAUTHENTICATED": False,
    } | (state_database.env() if service == "annotator" else {})
    app = built(service, env, monkeypatch)

    with pytest.raises(ProofStoreMissingError, match=service), TestClient(app):
        pass
