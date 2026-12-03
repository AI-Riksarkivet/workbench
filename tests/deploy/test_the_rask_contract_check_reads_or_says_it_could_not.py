"""The rask contract check (`scripts/rask_contract.py`) never reports a contract it could not read as a changed door.

A door that changed is exit 1 and means the workbench must change; a contract that could not be read is exit 2 and means
nothing about the workbench. These pin the two ways a read contract can still not be one: a document whose reference
names nothing in it, and an image that names no rask commit to read the prose files at.
"""

from __future__ import annotations

import json

import pytest

from scripts.rask_contract import Contract, ContractUnreadableError, UsedDoor, UsedDoors, check, commit_of


def test_a_document_whose_reference_names_nothing_in_it_is_unreadable_not_a_changed_door() -> None:
    door: dict[str, object] = {"get": {"responses": {"200": {"content": {"application/json": {"schema": {"$ref": "#/components/schemas/Listing"}}}}}}}
    vendored: dict[str, object] = {"paths": {"/v1/namespace/{id}/list": door}, "components": {"schemas": {"Listing": {"type": "object"}}}}
    dangling = json.loads(json.dumps(vendored))
    del dangling["components"]["schemas"]["Listing"]
    used = UsedDoors(doors=[UsedDoor(method="get", path="/v1/namespace/{id}/list", by="the test")], terms=[])

    def contract(openapi: dict[str, object]) -> Contract:
        return Contract(where="here", commit="c", openapi=openapi, prose={"COMMIT-EVENTS.md": "", "WRITE-GOVERNANCE.md": ""})

    with pytest.raises(ContractUnreadableError, match="#/components/schemas/Listing"):
        check(contract(vendored), contract(dangling), used)


@pytest.mark.parametrize(
    ("image", "commit"),
    [
        pytest.param("localhost:5000/lance-rest-catalog:2bedfbaac", "2bedfbaac", id="tagged-by-its-commit"),
        pytest.param("localhost:5000/lance-rest-catalog@sha256:" + "ab" * 32, None, id="pinned-by-digest"),
        pytest.param("localhost:5000/lance-rest-catalog:latest", None, id="tagged-by-a-name"),
    ],
)
def test_only_an_image_tagged_by_a_commit_names_the_rask_commit_it_was_built_from(image: str, commit: str | None) -> None:
    assert commit_of(image) == commit
