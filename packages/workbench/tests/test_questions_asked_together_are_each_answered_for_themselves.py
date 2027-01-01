"""Questions asked of the authorization store together are one request, and each is answered for itself
(`workbench.governed.fga.Authorizer.check_together`)."""

from __future__ import annotations

import asyncio

from tests.openfga import OpenFgaStore
from workbench.exceptions import ServiceUnavailableError
from workbench.governed import fga


def test_a_question_the_store_cannot_answer_is_refused_and_the_others_are_answered(openfga_store: OpenFgaStore) -> None:
    """rita views the project and mallory does not; a third question names an object of no type the model knows. More are
    asked than one request of the store may carry (50, OpenFGA's `maxChecksPerBatchCheck`), and every one keeps its own."""
    openfga_store.write(("user:dex~rita", "viewer", "project:p1"))

    async def ask() -> list[bool | BaseException]:
        authz = fga.Authorizer(fga.make_client(openfga_store.url, credential_file=None, store_id=openfga_store.store_id, model_id=openfga_store.model_id))
        try:
            people = [*["dex~rita", "dex~mallory"] * 30]
            asked = [authz.check_together(user=person, relation="can_view", obj="project:p1") for person in people]
            unanswerable = authz.check_together(user="dex~rita", relation="can_view", obj="nothing:p1")
            return await asyncio.gather(*asked, unanswerable, return_exceptions=True)
        finally:
            await authz.close()

    *answered, refused = asyncio.run(ask())

    assert answered == [True, False] * 30
    assert isinstance(refused, ServiceUnavailableError)
