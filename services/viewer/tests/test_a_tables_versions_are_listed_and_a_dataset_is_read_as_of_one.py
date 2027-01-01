"""A table's versions and tags are listed, newest first, and a dataset is read as it was when one of them was written.

Driven through the real viewer app over HTTP on real Lance tables of a directory catalog, and behind the stand-in
lakehouse (`tests.stand_in_lakehouse`), whose commit log says who wrote each version. The dataset's three tables are
written in turns, so which version of each goes with another is told from the order they were written in.
"""

from __future__ import annotations

import json
from collections.abc import Generator
from contextlib import contextmanager, nullcontext
from datetime import timedelta
from pathlib import Path
from typing import Any

import lance
import lance_namespace
import pyarrow as pa
import pytest
from fastapi.testclient import TestClient

from scripts.seed_demo_corpus import DATASETS, PAGES, RECORDINGS, seed_dataset
from tests.arrow_answer import meta, read_by_chunks, read_table
from tests.lance_manifests import cut_short, leave_version
from tests.media_catalog import lake, lakehouse_dir, lakehouse_rest, write_table
from tests.media_services import Clock, read_as
from tests.stand_in_lakehouse import Provenance, stand_in_lakehouse
from viewer.core.config import ViewerSettings
from viewer.main import create_viewer_app
from workbench.governed.token_exchange import LakehouseCaller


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


@pytest.mark.parametrize("lakehouse", [False, True], ids=["another-source", "a-lakehouse"])
def test_a_version_says_what_it_did_to_the_indexes(tmp_path: Path, lakehouse: bool) -> None:
    """Lance names an index built, brought up to date and dropped alike (``CreateIndex``); the lakehouse's record, which
    is read in the transaction's place, tells them by the counts it holds."""
    pages = write_table(tmp_path, ["wh", "log", "pages"], _names("a", "b"))
    pages.create_scalar_index("name", "BTREE")
    pages.insert(_names("c"))
    pages.optimize.optimize_indices()
    pages.drop_index("name_idx")
    with (
        stand_in_lakehouse(tmp_path) if lakehouse else nullcontext() as rest,
        TestClient(create_viewer_app(ViewerSettings.model_validate(lakehouse_rest(rest.url) if rest else lakehouse_dir(tmp_path)))) as viewer,
    ):
        history = _history(viewer)

    assert history["provenance"] == ("recorded" if lakehouse else "not_kept")
    assert [(v["version"], v["operation"], v["indexes"]) for v in history["versions"]] == [
        (5, "CreateIndex", "dropped"),
        (4, "CreateIndex", "renewed"),
        (3, "Append", None),
        (2, "CreateIndex", "built"),
        (1, "Overwrite", None),
    ]


def test_an_older_version_whose_file_is_damaged_is_named_and_costs_itself_alone(tmp_path: Path) -> None:
    written = Written(tmp_path)
    with _viewer(tmp_path) as viewer:
        before = _history(viewer)
        leave_version(written.pages.uri, 3, cut_short)
        whole = _history(viewer)
        first = _history(viewer, limit=2)
        second = _history(viewer, limit=2, page=first["next_page"])
        named = viewer.get(f"/api/datasets/{DATASET}", params={"asof": _written(before, 3)})
        # Of the notes' first version the pages' second is asked, which was written after it, and can tell nothing now.
        leave_version(written.pages.uri, 2, cut_short)
        notes = _as_of(viewer, _written(_history(viewer, "notes"), 1, "notes"))

    assert ([v["version"] for v in whole["versions"]], whole["unreadable"], whole["next_page"]) == ([4, 2, 1], [3], None)
    # What the damaged one held is not known, so nothing is said to be gained over it.
    assert [v["gained"] for v in whole["versions"]] == [None, 1, None]
    assert [([v["version"] for v in page["versions"]], page["unreadable"]) for page in (first, second)] == [([4], [3]), ([2, 1], [])]
    assert (named.status_code, named.json()["detail"]) == (
        410,
        "version 3 of table 'pages' cannot be read: the file that describes it is damaged, or was written by a newer version of Lance. "
        "Refresh reads the dataset at its latest versions",
    )
    assert (_versions(notes)["pages"], notes["as_of"]["unmatched"]["pages"]) == (1, "removed")


def test_a_dataset_opens_at_a_tag_and_one_gone_is_refused_410_by_name(tmp_path: Path) -> None:
    written = Written(tmp_path)
    with _viewer(tmp_path) as viewer:
        tagged = _as_of(viewer, "pages@reviewed")
        written.pages.tags.delete("reviewed")
        gone = viewer.get(f"/api/datasets/{DATASET}", params={"asof": "pages@reviewed"})
        branched = viewer.get(f"/api/datasets/{DATASET}", params={"asof": "pages@tried"}).json()

    assert (_versions(tagged)["pages"], tagged["as_of"]["tag"], tagged["as_of"]["version"]) == (2, "reviewed", 2)
    problem = gone.json()
    assert (gone.status_code, problem["type"], problem["table"], problem["tag"]) == (410, "about:blank#version-gone", "pages", "reviewed")
    # A branch's tag is there: what is said is where, never that it is gone.
    assert (branched["type"], branched["tag"], branched["branch"]) == ("about:blank#version-gone", "tried", "trial")
    assert branched["detail"] == "the tag 'tried' of table 'pages' names a version of the branch 'trial', which is not shown here"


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


#: A page of the demo corpus and a part of a recording, each by its key, and a word of theirs.
PAGE, PART = ["fe00cd746463ad2c", "0", "0"], ["c41f0e2a9b7d3e15", "0", "0"]
KEYS, WORDS = {PAGES: PAGE, RECORDINGS: PART}, {PAGES: "Protokoll", RECORDINGS: "hamnen"}


def _refusals(dataset: str, viewer: TestClient, search: TestClient, versions: dict[str, Any]) -> dict[str, str]:
    """What each view of a demo dataset that answers nothing at ``versions`` says, everything its panel asks for asked."""
    key, page = KEYS[dataset], {"dataset": DATASET, **versions}

    def rows(door: str, **of: str) -> Any:
        """The list of the chunks at ``door``, or the first chunk of it that is refused."""
        listed = viewer.get(door, params={**page, **of})
        chunks = read_by_chunks(viewer, door, {**page, **of})[1] if listed.status_code == 200 else []
        return next((chunk for chunk in chunks if chunk.status_code != 200), listed)

    answers = {
        "search": search.get("/api/search", params={**page, "q": WORDS[dataset], "mode": "fts"}),
        "document": rows("/api/doc-chunks", key=key[0]),
        "row": viewer.get("/api/row", params={**page, "key": key}),
        "items": viewer.post("/api/atlas/chunks/by-key", params=page, json={"keys": [{"doc_id": key[0], "keys": key[1:]}]}),
    }
    if dataset == RECORDINGS:
        answers["speakers"] = viewer.get("/api/diarization", params={**page, "key": key[0]})
    else:
        answers |= {
            "atlas": rows("/api/atlas/points"),
            "tree": viewer.get("/api/topics", params=page),
            "graph": viewer.get("/api/graph/subgraph", params=page),
            "similar": viewer.get("/api/neighbours", params={**page, "key": key}),
        }
    refused = {view: f"{answer.status_code} {answer.json()['detail']}" for view, answer in answers.items() if answer.status_code != 200}
    if "similar" in answers and "similar" not in refused and (why := meta(read_table(answers["similar"]), "neighbours")["why"]):
        refused["similar"] = why
    return refused


def _as_it_was(root: Path, dataset: str, column: str, was: str | None) -> tuple[dict[str, Any], dict[str, str], dict[str, str]]:
    """A demo dataset's facts as of a version at which ``column`` (``<table>.<column>``) held ``was``, a value as SQL writes it,
    or was not there where that is ``None``; and what its views refuse at the versions of that page, and at the latest,
    which has the column as its description names it."""
    table, _, name = column.partition(".")
    properties = {"root": str(root)}
    catalog = lance_namespace.connect("dir", properties)
    seed_dataset(catalog, ["wh", "log"], DATASETS[dataset]())
    ds = lance.dataset(namespace_client=catalog, table_id=["wh", "log", table])
    whole = ds.version
    ds.drop_columns([name])
    if was is not None:
        ds.add_columns({name: was})
    then = ds.version
    ds.checkout_version(whole).restore()
    with read_as(LakehouseCaller(subject="anon"), lakehouse_dir(root), Clock()) as (viewer, search):
        facts = _as_of(viewer, _written(_history(viewer, table), then, table))
        page = {"at": [f"{name}@{info['version']}@{info['committed_at']}" for name, info in facts["tables"].items()]}
        return facts, _refusals(dataset, viewer, search, page), _refusals(dataset, viewer, search, {})


#: How a view says why it answers nothing, where it says more than the reason.
SAYS = {"search": "400 this dataset cannot be searched this way: {}", "similar": "{}"}
NO_TEXT = "the column text, was not in chunks"


@pytest.mark.parametrize(
    ("dataset", "column", "was", "refused", "left_out"),
    [
        pytest.param(
            PAGES,
            "chunks.embedding",
            None,
            "similar",
            {"embeddings": "items are compared by the column embedding, which was not in chunks"},
            id="its vectors gone",
        ),
        pytest.param(
            PAGES,
            "topics.hierarchy",
            None,
            "tree",
            {"topics": "the topic tree, the column hierarchy, was not in topics"},
            id="its topic tree gone",
        ),
        pytest.param(
            PAGES,
            "kg_entities.name",
            None,
            "graph",
            {"graph": "the name of Entity, the column name, was not in kg_entities"},
            id="its entities' names gone",
        ),
        pytest.param(
            RECORDINGS,
            "turns.speaker_label",
            None,
            "speakers",
            {"diarization": "the speaker turns were read from turns, which had no column speaker_label"},
            id="its speakers' names gone",
        ),
        pytest.param(
            PAGES,
            "chunks.atlas_y",
            None,
            "atlas",
            {"search.atlas_y": "the y column of the atlas, atlas_y, was not in chunks"},
            id="a point's y gone",
        ),
        pytest.param(
            PAGES,
            "chunks.atlas_x",
            "'east'",
            "atlas",
            {"search.atlas_x": "the x column of the atlas, atlas_x, held text, not numbers"},
            id="a point's x a text",
        ),
        pytest.param(
            PAGES,
            "chunks.atlas_cluster",
            "[1]",
            None,
            {"search.atlas_cluster": "the cluster column of the atlas, atlas_cluster, held lists, not whole numbers"},
            id="a point's group a list",
        ),
        pytest.param(
            PAGES,
            "chunks.text",
            None,
            "search",
            {"search.fts": f"the searched text, {NO_TEXT}", "search.body": f"the body text, {NO_TEXT}"},
            id="its text gone",
        ),
        pytest.param(
            PAGES,
            "chunks.text",
            "1",
            "search",
            {"search.fts": "the searched text, the column text, held whole numbers, not plain text"},
            id="its text a number",
        ),
        pytest.param(
            RECORDINGS,
            "segments.start",
            "'noon'",
            None,
            {"search.time": "the start, the column start, held text, not numbers"},
            id="its times texts",
        ),
    ],
)
def test_every_view_but_the_one_left_out_answers_at_a_version_its_description_holds_in_part(
    tmp_path: Path, dataset: str, column: str, was: str | None, refused: str | None, left_out: dict[str, str]
) -> None:
    facts, then, now = _as_it_was(tmp_path, dataset, column, was)

    why = next(iter(left_out.values()))
    assert then == ({refused: SAYS.get(refused, "404 {}").format(why)} if refused else {})
    assert (facts["declared_by"], facts["left_out"]) == ("stamp", left_out)
    assert now == {}


@pytest.mark.parametrize(
    ("column", "was", "why"),
    [
        pytest.param("chunks.doc_id", None, "the item key, the column doc_id, was not in chunks", id="its document key gone"),
        pytest.param(
            "chunks.speech_id",
            "CAST(1.5 AS DOUBLE)",
            "the item key, the column speech_id, held numbers with decimals, not text or whole numbers",
            id="a part of its key a fraction",
        ),
    ],
)
def test_every_view_says_why_at_a_version_whose_items_its_description_cannot_tell(tmp_path: Path, column: str, was: str | None, why: str) -> None:
    facts, then, now = _as_it_was(tmp_path, PAGES, column, was)

    said = f"404 dataset '{DATASET}' declares no workbench descriptor it can use ({why}): it is shown as a plain table"
    assert then == dict.fromkeys(("search", "document", "row", "items", "atlas", "tree", "graph", "similar"), said)
    assert (facts["declared_by"], facts["problem"], facts["left_out"]) == (None, why, {})
    assert now == {}


@pytest.mark.parametrize("asked", ["pages", "pages@", "@3", "pa/ges@reviewed"])
def test_what_names_no_version_is_refused_422(tmp_path: Path, asked: str) -> None:
    Written(tmp_path)
    with _viewer(tmp_path) as viewer:
        refused = viewer.get(f"/api/datasets/{DATASET}", params={"asof": asked})

    assert refused.status_code == 422, refused.text
    assert "asof=" in refused.text
