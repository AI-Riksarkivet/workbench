"""A table's versions and tags are listed, newest first, and a dataset is read as it was when one of them was written.

Driven through the real viewer app over HTTP on real Lance tables of a directory catalog, and behind the stand-in
lakehouse (`tests.stand_in_lakehouse`), whose commit log says who wrote each version. The dataset's three tables are
written in turns, so which version of each goes with another is told from the order they were written in.
"""

from __future__ import annotations

import json
from collections.abc import Generator
from contextlib import contextmanager
from datetime import timedelta
from pathlib import Path
from typing import Any

import lance
import lance_namespace
import lancedb
import pyarrow as pa
import pytest
from fastapi.testclient import TestClient

from scripts.seed_demo_corpus import DATASETS, PAGES, RECORDINGS, seed_dataset
from tests.arrow_answer import meta, read_table
from tests.media_catalog import lake, lakehouse_dir, lakehouse_rest, write_table
from tests.stand_in_lakehouse import Provenance, stand_in_lakehouse
from viewer.core.config import ViewerSettings
from viewer.main import create_viewer_app


DATASET = lake("wh$log")
AUTHOR = "kubernetes~system:serviceaccount:etl:loader"
RUN = "0190a1b2-0000-7000-8000-000000000001"


def _names(*names: str) -> pa.Table:
    return pa.table({"name": pa.array(names, pa.utf8())})


class Written:
    """The dataset ``wh$log``: ``pages`` written four times (2 rows, 3, an index, 2 rows), ``notes`` once between its
    first and second and once after its last, ``late`` only at the end; ``pages`` tagged at its second."""

    def __init__(self, root: Path) -> None:
        self.pages = write_table(root, ["wh", "log", "pages"], _names("a", "b"))
        self.notes = write_table(root, ["wh", "log", "notes"], _names("n1"))
        self.pages.insert(_names("c"))
        self.pages.create_scalar_index("name", "BTREE")
        self.pages.delete("name = 'a'")
        self.notes.insert(_names("n2"))
        write_table(root, ["wh", "log", "late"], _names("l1"))
        self.pages.tags.create("reviewed", 2)
        # A branch's tag names no version of the history listed.
        self.pages.create_branch("trial")
        self.pages.tags.create("tried", ("trial", None))


@contextmanager
def _viewer(root: Path) -> Generator[TestClient]:
    with TestClient(create_viewer_app(ViewerSettings.model_validate(lakehouse_dir(root)))) as viewer:
        yield viewer


def _history(viewer: TestClient, table: str = "pages", **params: Any) -> dict[str, Any]:
    answer = viewer.get(f"/api/datasets/{DATASET}/history", params={"table": table, **params})
    assert answer.status_code == 200, answer.text
    return answer.json()


def _as_of(viewer: TestClient, written: str) -> dict[str, Any]:
    answer = viewer.get(f"/api/datasets/{DATASET}", params={"asof": written})
    assert answer.status_code == 200, answer.text
    facts = answer.json()
    read = json.loads(answer.headers["x-read-summary"])
    # What it says it read are the versions it answers, never the latest they were found from; their manifests' bytes nothing tells.
    assert {table["table"].removeprefix(f"{DATASET}$"): table["version"] for table in read["tables"]} == _versions(facts)
    assert "bytes" not in read
    return facts


def _versions(facts: dict[str, Any]) -> dict[str, int]:
    return {name: info["version"] for name, info in facts["tables"].items()}


def _written(history: dict[str, Any], version: int, table: str = "pages") -> str:
    entry = next(v for v in history["versions"] if v["version"] == version)
    return f"{table}@{version}@{entry['committed_at']}"


def test_a_tables_versions_come_newest_first_with_what_each_did_and_its_tags(tmp_path: Path) -> None:
    Written(tmp_path)
    with _viewer(tmp_path) as viewer:
        history = _history(viewer)

    assert [(v["version"], v["rows"], v["gained"], v["operation"]) for v in history["versions"]] == [
        (4, 2, -1, "Delete"),
        (3, 3, 0, "CreateIndex"),
        (2, 3, 1, "Append"),
        (1, 2, None, "Overwrite"),
    ]
    assert history["tags"] == [{"name": "reviewed", "version": 2}]
    # Nothing but a lakehouse records who wrote a version, and the list says so rather than naming nobody.
    assert (history["provenance"], history["next_page"]) == ("not_kept", None)
    assert {v["author"] for v in history["versions"]} == {None}


def test_the_versions_are_paged_from_where_the_last_page_ended_whatever_is_written_meanwhile(tmp_path: Path) -> None:
    written = Written(tmp_path)
    with _viewer(tmp_path) as viewer:
        first = _history(viewer, limit=2)
        written.pages.insert(_names("d"))
        second = _history(viewer, limit=2, page=first["next_page"])
        refused = viewer.get(f"/api/datasets/{DATASET}/history", params={"table": "pages", "page": "older"})

    assert [v["version"] for v in first["versions"]] == [4, 3]
    # The page's oldest is told what it gained from the version below the page.
    assert first["versions"][-1]["gained"] == 0
    assert ([v["version"] for v in second["versions"]], second["next_page"]) == ([2, 1], None)
    assert refused.status_code == 422, refused.text


def test_a_lakehouse_names_who_wrote_each_version_and_a_log_it_does_not_answer_fails_no_list(tmp_path: Path) -> None:
    Written(tmp_path)
    with stand_in_lakehouse(tmp_path) as lakehouse, TestClient(create_viewer_app(ViewerSettings.model_validate(lakehouse_rest(lakehouse.url)))) as viewer:
        table = "wh$log$pages"
        for version in (2, 4):
            lakehouse.provenance[(table, version)] = Provenance(table=table, version=version, run_id=RUN, job_namespace="etl", job="load", author=AUTHOR)
        first = _history(viewer, limit=2)
        second = _history(viewer, limit=2, page=first["next_page"])
        lakehouse.log_refused = 503
        unanswered = _history(viewer)

    said = [(v["version"], v["author"], v["run_id"], v["job"]) for v in [*first["versions"], *second["versions"]]]
    assert said == [(4, AUTHOR, RUN, "load"), (3, None, None, None), (2, AUTHOR, RUN, "load"), (1, None, None, None)]
    assert first["provenance"] == "recorded"
    assert (unanswered["provenance"], [v["version"] for v in unanswered["versions"]]) == ("unanswered", [4, 3, 2, 1])
    assert unanswered["versions"][0]["operation"] == "Delete"


@pytest.mark.parametrize("managed", [pytest.param(False, id="directory"), pytest.param(True, id="lakehouse-managing-versions")])
def test_a_dataset_as_of_one_version_reads_every_table_at_the_version_of_that_moment(tmp_path: Path, managed: bool) -> None:
    Written(tmp_path)
    with stand_in_lakehouse(tmp_path) as lakehouse:
        settings = lakehouse_rest(lakehouse.url) if managed else lakehouse_dir(tmp_path)
        with TestClient(create_viewer_app(ViewerSettings.model_validate(settings))) as viewer:
            history = _history(viewer)
            then = _as_of(viewer, _written(history, 3))
            first = _as_of(viewer, _written(history, 1))
            rows = viewer.get(
                f"/api/datasets/{DATASET}/tables/pages/rows",
                params={"version": f"{then['tables']['pages']['version']}@{then['tables']['pages']['committed_at']}"},
            )

    # `notes` had been written once by then, though it was written again since; `late` not at all, so its first is read.
    assert _versions(then) == {"pages": 3, "notes": 1, "late": 1}
    assert (then["as_of"]["table"], then["as_of"]["version"], then["as_of"]["tag"]) == ("pages", 3, None)
    assert then["as_of"]["unmatched"] == {"late": "later"}
    assert (_versions(first), first["as_of"]["unmatched"]) == ({"pages": 1, "notes": 1, "late": 1}, {"notes": "later", "late": "later"})
    assert read_table(rows).column("name").to_pylist() == ["a", "b", "c"]


def test_a_dataset_opens_at_a_tag_and_one_gone_is_refused_410_by_name(tmp_path: Path) -> None:
    written = Written(tmp_path)
    with _viewer(tmp_path) as viewer:
        tagged = _as_of(viewer, "pages@reviewed")
        written.pages.tags.delete("reviewed")
        gone = viewer.get(f"/api/datasets/{DATASET}", params={"asof": "pages@reviewed"})

    assert (_versions(tagged)["pages"], tagged["as_of"]["tag"], tagged["as_of"]["version"]) == (2, "reviewed", 2)
    problem = gone.json()
    assert (gone.status_code, problem["type"], problem["table"], problem["tag"]) == (410, "about:blank#version-gone", "pages", "reviewed")


def test_versions_cleanup_removed_are_said_the_one_asked_for_by_a_410_and_another_tables_beside_its_nearest(tmp_path: Path) -> None:
    written = Written(tmp_path)
    with _viewer(tmp_path) as viewer:
        history = _history(viewer)
        for table in (written.pages, written.notes):
            lance.dataset(table.uri).cleanup_old_versions(older_than=timedelta(0), delete_unverified=True, error_if_tagged_old_versions=False)
        gone = viewer.get(f"/api/datasets/{DATASET}", params={"asof": _written(history, 3)})
        # The tag kept its version through the cleanup, which `notes`' of that moment did not outlive.
        kept = _as_of(viewer, "pages@reviewed")
        left = _history(viewer)

    assert gone.status_code == 410, gone.text
    assert (gone.json()["table"], gone.json()["version"]) == ("pages", 3)
    assert (_versions(kept)["notes"], kept["as_of"]["unmatched"]) == (2, {"notes": "removed", "late": "later"})
    # What the versions between did is not known any more, so nothing is said to be gained over one of them.
    assert [(v["version"], v["gained"]) for v in left["versions"]] == [(4, None), (2, None)]


def test_a_table_whose_version_of_then_is_gone_is_read_at_the_last_one_kept_before_it_and_said(tmp_path: Path) -> None:
    written = Written(tmp_path)
    written.pages.insert(_names("d"))
    written.notes.insert(_names("n3"))
    written.notes.tags.create("closed", 3)
    written.pages.insert(_names("e"))
    # Left of `pages` are its tagged second version, its fourth, which its branch stands on, and its sixth, the latest;
    # the fifth was current when `notes` closed.
    lance.dataset(written.pages.uri).cleanup_old_versions(older_than=timedelta(0), delete_unverified=True, error_if_tagged_old_versions=False)
    with _viewer(tmp_path) as viewer:
        closed = _as_of(viewer, "notes@closed")

    assert (_versions(closed), closed["as_of"]["unmatched"]) == ({"pages": 4, "notes": 3, "late": 1}, {"pages": "removed"})


@pytest.mark.parametrize(
    ("dataset", "table", "column", "door", "params", "lacks"),
    [
        pytest.param(PAGES, "chunks", "embedding", "/api/neighbours", {"key": ["fe00cd746463ad2c", "0", "0"]}, ["chunks.embedding"], id="neighbours"),
        pytest.param(PAGES, "topics", "hierarchy", "/api/topics", {}, [], id="tree"),
        pytest.param(PAGES, "kg_entities", "name", "/api/graph/subgraph", {}, [], id="graph"),
        pytest.param(RECORDINGS, "turns", "speaker_label", "/api/diarization", {"key": "c41f0e2a9b7d3e15"}, [], id="speakers"),
    ],
)
def test_a_view_the_version_lacks_a_column_for_says_which_and_the_facts_name_it(
    tmp_path: Path, dataset: str, table: str, column: str, door: str, params: dict[str, Any], lacks: list[str]
) -> None:
    """The description is of the tables as they are now; here the version read had lost a column that is there again."""
    properties = {"root": str(tmp_path)}
    catalog = lance_namespace.connect("dir", properties)
    seed_dataset(catalog, lancedb.connect_namespace("dir", properties), ["wh", "log"], DATASETS[dataset]())
    ds = lance.dataset(namespace_client=catalog, table_id=["wh", "log", table])
    whole = ds.version
    ds.drop_columns([column])
    without = ds.version
    ds.checkout_version(whole).restore()
    with _viewer(tmp_path) as viewer:
        facts = _as_of(viewer, _written(_history(viewer, table), without, table))
        at = [f"{name}@{info['version']}@{info['committed_at']}" for name, info in facts["tables"].items()]
        then = viewer.get(door, params={"dataset": DATASET, "at": at, **params})
        now = viewer.get(door, params={"dataset": DATASET, **params})

    said = meta(read_table(then), "neighbours")["why"] if then.status_code == 200 else then.json()["detail"]
    assert f"ersion {without} of {table}, which this reads, has no column" in said
    assert column in said
    assert then.status_code in (200, 400)
    assert now.status_code == 200, now.text
    assert [name for name in lacks if not any(name in problem for problem in facts["lacks"])] == []


@pytest.mark.parametrize("asked", ["pages", "pages@", "@3", "pa/ges@reviewed"])
def test_what_names_no_version_is_refused_422(tmp_path: Path, asked: str) -> None:
    Written(tmp_path)
    with _viewer(tmp_path) as viewer:
        refused = viewer.get(f"/api/datasets/{DATASET}", params={"asof": asked})

    assert refused.status_code == 422, refused.text
    assert "asof=" in refused.text
