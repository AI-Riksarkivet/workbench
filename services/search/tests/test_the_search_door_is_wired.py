"""The app the pod serves, with its own lifespan, verifies the person and asks OpenFGA about a source."""

from __future__ import annotations

import time
import uuid
from pathlib import Path

import httpx
import pyarrow as pa
import pytest
from fastapi.testclient import TestClient

from search import main as main_mod
from search.core.config import SearchSettings, get_search_settings
from tests.identity import IDP_ID, WORKBENCH_AUDIENCE, Provider
from tests.media_catalog import write_table
from tests.media_services import proofs_in_memory
from tests.openfga import OpenFgaServer, OpenFgaStore
from workbench.governed import fga
from workbench.governed.fga import user_object


_DESCRIPTOR = {
    "identity": {"key_fields": ["doc_id"]},
    "display": {"body": "text"},
    "search": {"row_table": "chunks", "fts": {"table": "chunks", "column": "text"}},
}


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
    settings = SearchSettings.model_validate(
        {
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
        }
    )
    (response,) = _search(settings, monkeypatch, ({"q": "x"}, {}))

    assert response.status_code == 401, response.text
    assert response.headers["www-authenticate"].startswith("DPoP ")


def test_a_source_no_catalog_decides_for_is_searched_by_its_declared_readers_alone(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, openfga_store: OpenFgaStore
) -> None:
    """The queries name the dataset, leave it to the default, name a table beside the default, and fan out."""
    dex = Provider("dex")
    root = tmp_path / "catalog"
    write_table(root, ["wh", "corpus", "chunks"], pa.table({"doc_id": ["d1"], "text": ["a ship sails"]}), descriptor=_DESCRIPTOR).create_scalar_index(
        "text", index_type="INVERTED"
    )
    settings = SearchSettings.model_validate(
        {
            "WORKBENCH_SOURCES": [
                {"kind": "namespace", "name": "src", "impl": "dir", "properties": {"root": str(root)}, "readers": {"people": [f"{IDP_ID}~reader"]}}
            ],
            "WORKBENCH_DEFAULT_DATASET": "src~wh$corpus",
            "WORKBENCH_OIDC_ENABLED": True,
            "WORKBENCH_INSECURE_ALLOW_UNAUTHENTICATED": False,
            "WORKBENCH_OIDC_ISSUER": dex.issuer,
            "WORKBENCH_OIDC_AUDIENCE": WORKBENCH_AUDIENCE,
            "WORKBENCH_OIDC_IDP_ID": IDP_ID,
            "WORKBENCH_OIDC_ALLOW_INSECURE": True,
            "WORKBENCH_DPOP_REQUIRED": False,
            "WORKBENCH_FGA_ENABLED": True,
            "WORKBENCH_FGA_API_URL": openfga_store.url,
            "WORKBENCH_FGA_STORE": openfga_store.name,
            "WORKBENCH_FGA_MODEL_ID": openfga_store.model_id,
        }
    )
    openfga_store.write((user_object(f"{IDP_ID}~reader"), "reader", "source:src"))
    queries = [
        {"q": "ship", "mode": "fts", "dataset": "src~wh$corpus"},
        {"q": "ship", "mode": "fts"},
        {"q": "ship", "mode": "fts", "table": "default"},
        {"q": "ship", "mode": "fts", "corpus": "src~wh$corpus", "table": "x"},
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
    root = tmp_path / "catalog"
    write_table(root, ["wh", "corpus", "chunks"], pa.table({"doc_id": ["d1"], "text": ["a ship sails"]}), descriptor=_DESCRIPTOR).create_scalar_index(
        "text", index_type="INVERTED"
    )
    name = f"late-{uuid.uuid4().hex}"
    settings = SearchSettings.model_validate(
        {
            "WORKBENCH_SOURCES": [
                {"kind": "namespace", "name": "src", "impl": "dir", "properties": {"root": str(root)}, "readers": {"people": [f"{IDP_ID}~reader"]}}
            ],
            "WORKBENCH_OIDC_ENABLED": True,
            "WORKBENCH_INSECURE_ALLOW_UNAUTHENTICATED": False,
            "WORKBENCH_OIDC_ISSUER": dex.issuer,
            "WORKBENCH_OIDC_AUDIENCE": WORKBENCH_AUDIENCE,
            "WORKBENCH_OIDC_IDP_ID": IDP_ID,
            "WORKBENCH_OIDC_ALLOW_INSECURE": True,
            "WORKBENCH_DPOP_REQUIRED": False,
            "WORKBENCH_FGA_ENABLED": True,
            "WORKBENCH_FGA_API_URL": openfga.url,
            "WORKBENCH_FGA_STORE": name,
        }
    )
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
