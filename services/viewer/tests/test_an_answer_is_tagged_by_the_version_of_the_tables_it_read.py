"""A data answer is tagged by the tables it read at their versions, and is served again only while they are unchanged.

Driven through the real viewer app over HTTP on real pylance tables (`workbench.lancekit.answers`):

- the same request after no commit is a 304 on the tag it was answered with, and after a commit a 200 under a new tag;
- a lakehouse's vend is renewed before it expires (`expires_at_millis`, `lance_docs/ns_catalog/spec.yaml` §
  DescribeTableResponse), and a table dropped and made again at the same location, at the same version number, is read
  as the new table under a new tag, never from the open held on the old one (the lakehouse's ``rask.uuid`` differs);
- a table made in a dataset's namespace after the dataset is held is served once the held dataset lists its namespace
  again (`workbench.lancekit.registry.ABSENT_RECHECK_S`).
"""

from __future__ import annotations

import shutil
import time
from collections.abc import Iterator, MutableMapping
from pathlib import Path
from typing import Any

import lance
import pyarrow as pa
from fastapi.testclient import TestClient

from tests.arrow_answer import read_table
from tests.media_catalog import lakehouse_dir, lakehouse_rest, write_table
from tests.vending_catalog import VendingCatalog
from viewer.api import security
from viewer.core.config import ViewerSettings
from viewer.main import create_viewer_app
from workbench.governed.token_exchange import LakehouseCaller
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
    catalog.properties["rask.uuid"] = "first"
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
            catalog.properties["rask.uuid"] = "second"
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
