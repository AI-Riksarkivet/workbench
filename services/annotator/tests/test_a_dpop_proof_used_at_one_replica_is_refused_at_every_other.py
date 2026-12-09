"""A DPoP proof is accepted once across every replica of every service (RFC 9449 § 11.1).

Two replicas, each with its own record of proofs and its own connections, as two services' recorder roles on the one
migrated database (`tests.postgres.StateDatabase`): the proof one accepted is refused at the other, while a fresh proof
from the same browser is accepted. The second's clock runs a sweep interval per reading, so each proof it records also
sweeps the expired ones, as the narrow role it records as.
"""

from __future__ import annotations

import itertools
import time
from collections.abc import Iterator

import pytest

from tests.identity import BrowserKey
from tests.postgres import StateDatabase
from workbench.governed.dpop import DpopVerifier, InvalidProofError
from workbench.governed.proof_records import SWEEP_SECONDS, PostgresProofs, ProofRecords
from workbench.governed.secret_store import PoolLogin


URL = "https://workbench.example/api/viewer/datasets"
TOKEN = "an-access-token-bound-to-the-browsers-key"


@pytest.fixture
def replicas(state_database: StateDatabase) -> Iterator[tuple[DpopVerifier, DpopVerifier]]:
    roles = [state_database.recorder("viewer"), state_database.recorder("search")]
    state_database.migrate(recorders=roles)
    stores = [
        PostgresProofs(
            ProofRecords(
                host=state_database.host,
                port=state_database.port,
                database=state_database.database,
                login=PoolLogin(user=state_database.user, role=role),
                sslmode="disable",
                application_name=f"replica-{role}",
            ),
            window_seconds=60,
            clock=clock,
        )
        for role, clock in zip(roles, [time.monotonic, itertools.count(0, SWEEP_SECONDS).__next__], strict=True)
    ]
    try:
        yield DpopVerifier(replays=stores[0]), DpopVerifier(replays=stores[1])
    finally:
        for store in stores:
            store.close()


def test_a_proof_accepted_at_one_replica_is_refused_at_another(replicas: tuple[DpopVerifier, DpopVerifier]) -> None:
    here, there = replicas
    browser = BrowserKey()
    proof = browser.proof("GET", URL, TOKEN)
    verify = {"method": "GET", "url": URL, "access_token": TOKEN, "jkt": browser.jkt, "person": "keycloak~gina"}

    here.verify(proof, **verify)
    with pytest.raises(InvalidProofError, match="already used"):
        there.verify(proof, **verify)
    there.verify(browser.proof("GET", URL, TOKEN), **verify)
