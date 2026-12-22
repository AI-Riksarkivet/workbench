"""The app the pod serves, with its own lifespan, verifies the person, asks OpenFGA about a source and counts their searches."""

from __future__ import annotations

import time
import uuid
from pathlib import Path
from typing import cast

import httpx
import pyarrow as pa
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from search import main as main_mod
from search.core.config import SearchSettings, get_search_settings
from tests.identity import IDP_ID, WORKBENCH_AUDIENCE, Provider
from tests.media_catalog import write_table
from tests.media_services import proofs_in_memory, running
from tests.openfga import OpenFgaServer, OpenFgaStore
from workbench.governed import fga
from workbench.governed.fga import user_object


_DESCRIPTOR = {
    "identity": {"key_fields": ["doc_id"]},
    "display": {"body": "text"},
    "search": {"row_table": "chunks", "fts": {"table": "chunks", "column": "text"}},
}


def _signed_in(root: Path, issuer: str, store: str, url: str, **settings: object) -> SearchSettings:
    """Search over the catalog at ``root``, whose people sign in at ``issuer`` and whose one source ``reader`` may read."""
    readers = {"people": [f"{IDP_ID}~reader"]}
    return SearchSettings.model_validate(
        {
            "WORKBENCH_SOURCES": [{"kind": "namespace", "name": "src", "impl": "dir", "properties": {"root": str(root)}, "readers": readers}],
            "WORKBENCH_DEFAULT_DATASET": "src~wh$corpus",
            "WORKBENCH_OIDC_ENABLED": True,
            "WORKBENCH_INSECURE_ALLOW_UNAUTHENTICATED": False,
            "WORKBENCH_OIDC_ISSUER": issuer,
            "WORKBENCH_OIDC_AUDIENCE": WORKBENCH_AUDIENCE,
            "WORKBENCH_OIDC_IDP_ID": IDP_ID,
            "WORKBENCH_OIDC_ALLOW_INSECURE": True,
            "WORKBENCH_DPOP_REQUIRED": False,
            "WORKBENCH_FGA_ENABLED": True,
            "WORKBENCH_FGA_API_URL": url,
            "WORKBENCH_FGA_STORE": store,
        }
        | settings
    )


def _ships(root: Path) -> None:
    """One row about a ship, in the catalog at ``root``."""
    table = write_table(root, ["wh", "corpus", "chunks"], pa.table({"doc_id": ["d1"], "text": ["a ship sails"]}), descriptor=_DESCRIPTOR)
    table.create_scalar_index("text", index_type="INVERTED")


def _search(settings: SearchSettings, monkeypatch: pytest.MonkeyPatch, *requests: tuple[dict[str, str], dict[str, str]]) -> list[httpx.Response]:
    """The answers to each ``(params, headers)``, from the app the pod serves with its lifespan, on ``settings``."""
    monkeypatch.setattr(main_mod, "get_search_settings", lambda: settings)
    main_mod.app.dependency_overrides[get_search_settings] = lambda: settings
    try:
        with proofs_in_memory(main_mod.app), TestClient(main_mod.app) as client:
            return [client.get("/api/search", params=params, headers=headers) for params, headers in requests]
    finally:
        main_mod.app.dependency_overrides.clear()


def test_a_request_without_a_token_is_challenged_not_503(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, oidc_provider: Provider, openfga_store: OpenFgaStore
) -> None:
    settings = _signed_in(tmp_path, oidc_provider.issuer, openfga_store.name, openfga_store.url, WORKBENCH_DPOP_REQUIRED=True)
    (response,) = _search(settings, monkeypatch, ({"q": "x"}, {}))

    assert response.status_code == 401, response.text
    assert response.headers["www-authenticate"].startswith("DPoP ")


def test_a_source_no_catalog_decides_for_is_searched_by_its_declared_readers_alone(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, openfga_store: OpenFgaStore
) -> None:
    """The queries name the dataset, leave it to the default, name a table beside the default, and fan out."""
    dex = Provider("dex")
    _ships(tmp_path)
    settings = _signed_in(tmp_path, dex.issuer, openfga_store.name, openfga_store.url)
    openfga_store.write((user_object(f"{IDP_ID}~reader"), "reader", "source:src"))
    queries = [
        {"q": "ship", "mode": "fts", "dataset": "src~wh$corpus"},
        {"q": "ship", "mode": "fts"},
        {"q": "ship", "mode": "fts", "table": "default"},
        {"q": "ship", "mode": "fts", "corpus": "src~wh$corpus"},
    ]
    try:
        answers = {
            sub: _search(settings, monkeypatch, *((query, {"Authorization": f"Bearer {dex.mint(sub)}"}) for query in queries)) for sub in ("reader", "stranger")
        }
    finally:
        dex.close()

    assert {sub: [answer.status_code for answer in got] for sub, got in answers.items()} == {"reader": [200] * 4, "stranger": [403] * 4}
    assert [hit["doc_id"] for hit in pa.ipc.open_stream(answers["reader"][0].content).read_all().to_pylist()] == ["d1"]


def test_a_store_that_appears_after_start_is_taken_up_without_a_restart(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, openfga: OpenFgaServer) -> None:
    """A service may start before the model writer has made the store, and answers 503 until then."""
    monkeypatch.setattr(fga, "RESOLVE_DEADLINE_SECONDS", 0.2)
    monkeypatch.setattr(fga, "RESOLVE_POLL_SECONDS", 0.1)
    dex = Provider("dex")
    _ships(tmp_path)
    name = f"late-{uuid.uuid4().hex}"
    settings = _signed_in(tmp_path, dex.issuer, name, openfga.url)
    query = {"q": "ship", "mode": "fts", "dataset": "src~wh$corpus"}
    headers = {"Authorization": f"Bearer {dex.mint('reader')}"}
    monkeypatch.setattr(main_mod, "get_search_settings", lambda: settings)
    main_mod.app.dependency_overrides[get_search_settings] = lambda: settings
    try:
        with proofs_in_memory(main_mod.app), TestClient(main_mod.app) as client:
            before = client.get("/api/search", params=query, headers=headers).status_code
            OpenFgaStore(openfga.url, name).write((user_object(f"{IDP_ID}~reader"), "reader", "source:src"))
            deadline = time.monotonic() + 10
            after = client.get("/api/search", params=query, headers=headers).status_code
            while after == 503 and time.monotonic() < deadline:
                time.sleep(0.1)
                after = client.get("/api/search", params=query, headers=headers).status_code
    finally:
        main_mod.app.dependency_overrides.clear()
        dex.close()

    assert (before, after) == (503, 200)


def test_where_nobody_signs_in_each_address_has_a_rate_limit_of_its_own(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _ships(tmp_path)
    source = {"kind": "namespace", "name": "src", "impl": "dir", "properties": {"root": str(tmp_path)}}
    query = {"q": "ship", "mode": "fts", "dataset": "src~wh$corpus"}
    with running("search", {"WORKBENCH_SOURCES": [source]}, monkeypatch) as client:
        busy, other = (TestClient(cast("FastAPI", client.app), client=(address, 51000)) for address in ("10.0.0.7", "10.0.0.8"))
        *within, refused = [busy.get("/api/search", params=query).status_code for _ in range(31)]
        others = other.get("/api/search", params=query).status_code

    assert (within, refused, others) == ([200] * 30, 429, 200)


def test_a_person_past_the_rate_limit_is_refused_and_nobody_else_is(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, openfga_store: OpenFgaStore) -> None:
    """Both arrive from one address, as everyone does behind the gateway."""
    dex = Provider("dex")
    _ships(tmp_path)
    for person in ("busy", "other"):
        openfga_store.write((user_object(f"{IDP_ID}~{person}"), "reader", "source:src"))
    query = {"q": "ship", "mode": "fts"}
    busy, other = ({"Authorization": f"Bearer {dex.mint(person)}"} for person in ("busy", "other"))
    try:
        *within, refused, others = _search(
            _signed_in(tmp_path, dex.issuer, openfga_store.name, openfga_store.url), monkeypatch, *[(query, busy)] * 31, (query, other)
        )
    finally:
        dex.close()

    assert {answer.status_code for answer in within} == {200}
    assert (refused.status_code, refused.headers["content-type"], refused.headers["retry-after"]) == (429, "application/problem+json", "60")
    assert refused.json()["detail"] == "one person may send 30 searches a minute: wait a moment, then search again"
    assert others.status_code == 200, others.text
