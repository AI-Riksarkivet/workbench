"""A data answer is tagged by the tables it read at their versions, and is served again only while they are unchanged.

Driven through the real viewer app over HTTP on real pylance tables (`workbench.lancekit.answers`):

- the same request after no commit is a 304 on the tag it was answered with, and after a commit a 200 under a new tag;
- a lakehouse's vend is renewed before it expires (`expires_at_millis`, `lance_docs/ns_catalog/spec.yaml` §
  DescribeTableResponse), and a table dropped and made again at the same location, at the same version number, is read
  as the new table under a new tag, never from the open held on the old one (the lakehouse's ``sjobod.uuid`` differs);
- a table made in a dataset's namespace after the dataset is held is served once the held dataset lists its namespace
  again (`workbench.lancekit.registry.ABSENT_RECHECK_S`);
- what one caller is told of a table they may not read reaches no other caller through a kept answer, whose tables are the
  same, nor is a refusal owed to one caller lost to another's kept answer.
"""

from __future__ import annotations

import json
import shutil
import time
from collections.abc import Callable, Iterator, MutableMapping
from pathlib import Path
from typing import Any

import lance
import pyarrow as pa
import pytest
from fastapi.testclient import TestClient

from tests.arrow_answer import read_table
from tests.media_catalog import RefusingCatalog, lakehouse_dir, lakehouse_rest, write_table
from tests.media_services import Clock, read_as
from tests.vending_catalog import VendingCatalog
from viewer.api import security
from viewer.core.config import ViewerSettings
from viewer.main import create_viewer_app
from workbench.governed.token_exchange import LakehouseCaller
from workbench.lancekit import registry
from workbench.lancekit.registry import ABSENT_RECHECK_S, DatasetRegistry
from workbench.media.state import AppState


ROWS = "/api/datasets/lake~wh$ns/tables/chunks/rows"


def test_the_same_request_is_a_304_until_a_commit_and_a_200_under_a_new_tag_after(tmp_path: Path) -> None:
    table = write_table(tmp_path, ["wh", "ns", "chunks"], pa.table({"doc_id": ["a"]}))
    with TestClient(create_viewer_app(ViewerSettings.model_validate(lakehouse_dir(str(tmp_path))))) as client:
        first = client.get(ROWS)
        tag = first.headers["etag"]
        unchanged = client.get(ROWS, headers={"If-None-Match": tag})
        lance.write_dataset(pa.table({"doc_id": ["b"]}), table.uri, mode="append")
        committed = client.get(ROWS, headers={"If-None-Match": tag})

    assert (first.status_code, first.headers["cache-control"]) == (200, "private, no-cache")
    assert (unchanged.status_code, unchanged.content, unchanged.headers["etag"]) == (304, b"", tag)
    assert committed.status_code == 200
    assert committed.headers["etag"] != tag
    assert read_table(committed).column("doc_id").to_pylist() == ["a", "b"]


def test_a_vend_is_renewed_before_it_expires_and_a_table_made_again_is_read_as_itself(tmp_path: Path) -> None:
    location = write_table(tmp_path, ["wh", "ns", "chunks"], pa.table({"doc_id": ["old"]})).uri
    # Each vend lapses 62 s after it is made: an open is reused until 60 s before that (`EXPIRY_MARGIN_S`), so 2 s on
    # the registry's clock, which the test moves past it.
    catalog = VendingCatalog(location, _Expiring(62))
    catalog.properties["sjobod.uuid"] = "first"
    settings = ViewerSettings.model_validate(lakehouse_rest(catalog.url))
    now = [0.0]
    app = create_viewer_app(settings, AppState(settings=settings, registry=DatasetRegistry(settings, clock=lambda: now[0])))
    app.dependency_overrides[security._deps.lakehouse_caller] = lambda: LakehouseCaller(subject="keycloak~caller", token=lambda: "caller")
    try:
        with TestClient(app) as client:
            first = client.get(ROWS)
            vends_at_first = catalog.described()
            reused = client.get(ROWS, headers={"If-None-Match": first.headers["etag"]})
            vends_on_reuse = catalog.described() - vends_at_first
            now[0] += 3
            renewed = client.get(ROWS, headers={"If-None-Match": first.headers["etag"]})
            vends_on_renewal = catalog.described() - vends_at_first - vends_on_reuse
            shutil.rmtree(location.removeprefix("file://"))
            lance.write_dataset(pa.table({"doc_id": ["new"]}), location, data_storage_version="2.2", enable_stable_row_ids=True)
            catalog.properties["sjobod.uuid"] = "second"
            remade = client.get(ROWS, headers={"If-None-Match": first.headers["etag"]})
    finally:
        catalog.close()

    assert (reused.status_code, vends_on_reuse) == (304, 0)
    assert (renewed.status_code, vends_on_renewal) == (304, 1)
    assert remade.status_code == 200, remade.text
    assert remade.headers["etag"] != first.headers["etag"]
    assert read_table(remade).column("doc_id").to_pylist() == ["new"]


def test_a_table_made_after_its_dataset_is_held_is_served_once_the_namespace_is_listed_again(tmp_path: Path) -> None:
    write_table(tmp_path, ["wh", "ns", "chunks"], pa.table({"doc_id": ["a"]}))
    settings = ViewerSettings.model_validate(lakehouse_dir(str(tmp_path)))
    now = [0.0]
    state = AppState(settings=settings, registry=DatasetRegistry(settings, clock=lambda: now[0]))
    letters = "/api/datasets/lake~wh$ns/tables/letters/rows"
    with TestClient(create_viewer_app(settings, state)) as client:
        held = client.get(ROWS)
        write_table(tmp_path, ["wh", "ns", "letters"], pa.table({"body": ["dear"]}))
        before = client.get(letters)
        now[0] += ABSENT_RECHECK_S + 1
        after = client.get(letters)

    assert (held.status_code, before.status_code) == (200, 404)
    assert after.status_code == 200, after.text
    assert "etag" in after.headers
    assert read_table(after).column("body").to_pylist() == ["dear"]


class _Expiring(MutableMapping[str, Any]):
    """The catalog's answer to any bearer: storage options naming an expiry ``seconds`` after each vend."""

    def __init__(self, seconds: int) -> None:
        self._seconds = seconds

    def __getitem__(self, _bearer: str) -> dict[str, str]:
        return {"expires_at_millis": str(int((time.time() + self._seconds) * 1000))}

    def __setitem__(self, bearer: str, answer: Any) -> None:
        raise TypeError("the answer is the time of the vend, never set")

    def __delitem__(self, bearer: str) -> None:
        raise TypeError("the answer is the time of the vend, never removed")

    def __iter__(self) -> Iterator[str]:
        return iter(())

    def __len__(self) -> int:
        return 0


@pytest.fixture
def two_readers(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Iterator[tuple[TestClient, TestClient, Callable[[str], None]]]:
    """The viewer and search over a dataset whose description, the deployment's file, names a table of vectors that Ada is
    listed and refused and Rex is not listed, and who the next requests are read as."""
    root, files, dataset = tmp_path / "lake", tmp_path / "descriptors", "lake~wh$ns"
    write_table(root, ["wh", "ns", "chunks"], pa.table({"doc_id": ["a", "b"], "name": ["A", "B"]}))
    vectors = pa.array([[1.0, 0.0], [0.0, 1.0]], pa.list_(pa.float32(), 2))
    write_table(root, ["wh", "ns", "secret_vecs"], pa.table({"doc_id": ["a", "b"], "v": vectors}))
    files.mkdir()
    space = {"table": "secret_vecs", "column": "v", "dim": 2, "query_encoder": "text"}
    described = {
        "identity": {"key_fields": ["doc_id"]},
        "search": {"row_table": "chunks", "vectors": {"semantic": space}},
        "display": {"title": ["name"]},
    }
    (files / f"{dataset}.json").write_text(json.dumps(described))
    views = {"dex~ada": RefusingCatalog(root), "dex~rex": RefusingCatalog(root)}
    views["dex~ada"].refused, views["dex~rex"].hidden = {"secret_vecs"}, {"secret_vecs"}
    monkeypatch.setattr(registry, "connect_as", lambda source, caller: views[caller.subject])
    reader = ["dex~ada"]
    env = {**lakehouse_rest("https://lake.test"), "WORKBENCH_DESCRIPTOR_DIR": files}
    with read_as(lambda: LakehouseCaller(subject=reader[0], token=lambda: "t"), env, Clock()) as (viewer, search):
        yield viewer, search, lambda name: reader.__setitem__(0, f"dex~{name}")


def test_why_one_caller_has_no_neighbours_is_told_to_no_other(two_readers: tuple[TestClient, TestClient, Callable[[str], None]]) -> None:
    viewer, _, read_by = two_readers
    asked = {"dataset": "lake~wh$ns", "key": "a"}
    adas = viewer.get("/api/neighbours", params=asked)
    read_by("rex")
    rexs = viewer.get("/api/neighbours", params=asked)

    assert (adas.status_code, rexs.status_code) == (200, 200), (adas.text, rexs.text)
    assert b"secret_vecs" in adas.content
    assert b"secret_vecs" not in rexs.content


def test_a_search_one_caller_is_refused_is_not_answered_with_anothers_kept_hits(
    two_readers: tuple[TestClient, TestClient, Callable[[str], None]],
) -> None:
    _, search, read_by = two_readers
    asked = {"dataset": "lake~wh$ns", "q": "a", "mode": "semantic"}
    read_by("rex")
    rexs = search.get("/api/search", params=asked)
    read_by("ada")
    adas = search.get("/api/search", params=asked)

    assert (rexs.status_code, adas.status_code) == (200, 400), (rexs.text, adas.text)
    assert "secret_vecs" in adas.json()["detail"]
