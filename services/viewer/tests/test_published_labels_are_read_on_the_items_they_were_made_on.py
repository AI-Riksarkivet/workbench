"""The labels published from a dataset are found by the lakehouse's lineage and read on the items they were made on.

Driven through the real viewer app over HTTP, in front of the stand-in lakehouse (`tests.stand_in_lakehouse`), on tables
the annotator's own publish wrote through its doors (`tests.published`), of the demo's own datasets.
"""

from __future__ import annotations

import hashlib
import json
from collections.abc import Callable, Generator
from datetime import timedelta
from pathlib import Path
from types import ModuleType
from typing import Any

import httpx
import lance
import pyarrow as pa
import pytest
from fastapi.testclient import TestClient

from annotator.projects.models import AnnotationProject, Draft, Link, Shape, Task
from annotator.projects.ontology import LabelClass, LabelOntology
from scripts.seed_demo_corpus import DATASETS, PAGES, RECORDINGS, seed_archive, seed_dataset
from tests.arrow_answer import meta, read_table
from tests.held import peak_of
from tests.identity import IDP_ID, LAKEHOUSE_AUDIENCE, WORKBENCH_AUDIENCE, Provider
from tests.media_catalog import LAKE, lake, lakehouse_rest, namespace_client, write_table
from tests.media_services import built, proofs_in_memory
from tests.published import NAMESPACE, REVIEWED, labelled, project, publish
from tests.stand_in_lakehouse import StandInLakehouse, stand_in_lakehouse
from tests.vending_catalog import keyed_store, vend
from viewer.core.config import ViewerSettings
from viewer.main import create_viewer_app
from viewer.services import published_labels
from workbench.lancekit import cells as cell_reader
from workbench.lancekit import scans
from workbench.lancekit.descriptor import DESCRIPTOR_METADATA_KEY, Declared
from workbench.lancekit.keys import unit_key
from workbench.media_time import TimeBase


MIB = 1024 * 1024
PAGES_ID = lake(f"wh${PAGES}")
CHUNKS = lake(f"wh${PAGES}$chunks")
FIRST, SECOND, THIRD = (f"019b0000000{n}70008000000000000000" for n in (1, 2, 3))


class Estate:
    """The demo's pages in a lakehouse, and the viewer in front of it."""

    def __init__(self, root: Path, lakehouse: StandInLakehouse, viewer: TestClient) -> None:
        self.root, self.lakehouse, self.viewer = root, lakehouse, viewer
        rows = lakehouse.table(f"wh${PAGES}$chunks").to_table(columns=["doc_id", "speech_id", "chunk_id"], limit=2).to_pylist()
        #: Two pages of the dataset, by the values an item is named by.
        self.pages = [[str(row[name]) for name in ("doc_id", "speech_id", "chunk_id")] for row in rows]

    def on_page(
        self, of: AnnotationProject, page: int, shapes: list[Shape], *, links: list[Link] | None = None, version: int | None = None
    ) -> tuple[Task, Draft]:
        """A page of the dataset labelled, its row's table captured at the version it is at, or at ``version``."""
        at = version or self.lakehouse.table(f"wh${PAGES}$chunks").version
        return labelled(of, PAGES_ID, unit_key(self.pages[page]), shapes, links=links, table=CHUNKS, dataset_version=at)

    def rewritten(self, table: str, change: Callable[[pa.Table], pa.Table]) -> None:
        """The labels table ``table`` as someone who may write it leaves it: its rows and columns ``change``d."""
        held = self.lakehouse.table(table.removeprefix(f"{LAKE}~"))
        lance.write_dataset(change(held.to_table()), held.uri, mode="overwrite")

    def listed(self, dataset: str = PAGES_ID, *tables: str, sought: str | None = None) -> dict[str, Any]:
        answer = self.viewer.get(f"/api/datasets/{dataset}/labels", params={"table": list(tables), "publish": sought or []})
        assert answer.status_code == 200, answer.text
        return answer.json()

    def item(self, publish: dict[str, Any], key: list[str], dataset: str = PAGES_ID, **params: Any) -> httpx.Response:
        return self.viewer.get(f"/api/datasets/{dataset}/labels/item", params={"key": key, "table": publish["table"], "version": publish["at"], **params})

    def gone(self, publish: dict[str, Any]) -> dict[str, Any]:
        answer = self.viewer.get(f"/api/datasets/{PAGES_ID}/labels/gone", params={"table": publish["table"], "version": publish["at"]})
        assert answer.status_code == 200, answer.text
        return answer.json()


@pytest.fixture
def estate(tmp_path: Path) -> Generator[Estate]:
    seed_dataset(namespace_client(tmp_path), ["wh", PAGES], DATASETS[PAGES]())
    with stand_in_lakehouse(tmp_path) as lakehouse, TestClient(create_viewer_app(ViewerSettings.model_validate(lakehouse_rest(lakehouse.url)))) as viewer:
        yield Estate(tmp_path, lakehouse, viewer)


def _named(publish: dict[str, Any], key: list[str] | None = None) -> dict[str, Any]:
    return {"table": publish["table"], "version": publish["at"], **({"key": key} if key else {})}


def _box(label: str = "ship", **more: Any) -> Shape:
    return Shape(shape_type="bbox", x=10.0, y=20.0, width=30.0, height=40.0, label=label, **more)


def test_an_items_labels_are_read_from_the_publish_the_lineage_names_as_the_canvas_draws_them(estate: Estate) -> None:
    ports = project()
    ship = _box(reviewer="dex~gina", attributes={"flag": "red"}, source="model:detector", model_version="v1", confidence=0.75)
    words = Shape(shape_type="text", text="Kalmar", parent_id=ship.shape_id, char_start=0, char_end=6, label="person")
    link = Link(name="names", from_shape=words.shape_id, to_shape=ship.shape_id)
    publish(estate.lakehouse, ports, [estate.on_page(ports, 0, [ship, words], links=[link]), estate.on_page(ports, 1, [_box()])], publish_id=FIRST)

    (published,) = estate.listed()["publishes"]
    answer = estate.item(published, estate.pages[0])

    assert (published["project"], published["items"], published["rows"], published["of_rows"], published["undrawn"]) == ("ports", 2, 3, 3, None)
    drawn = read_table(answer)
    rows = {row["id"]: row for row in drawn.to_pylist()}
    assert set(rows) == {ship.shape_id, words.shape_id}, "the other page's label is not this one's"
    box = rows[ship.shape_id]
    assert (box["shape_type"], box["x"], box["y"], box["width"], box["height"], box["label"]) == ("bbox", 10.0, 20.0, 30.0, 40.0, "ship")
    # What the table names its own way is in the canvas's: a model by its id, a link by the shape it ends at.
    assert (box["source"], json.loads(box["metadata"]), box["reviewer"], box["reviewed_by"]) == ("model:detector", {"flag": "red"}, "dex~gina", "dex~carol")
    assert (json.loads(rows[words.shape_id]["links"]), rows[words.shape_id]["char_end"]) == ([{"name": "names", "to_shape": ship.shape_id}], 6)
    assert meta(drawn, "labels") == {"cut": None, "shortened": 0, "publish_id": FIRST, "other_versions": [], "made_again": False}
    summary = json.loads(answer.headers["x-read-summary"])
    assert published["table"] in {table["table"] for table in summary["tables"]}


def test_a_namespace_of_published_labels_is_listed_as_one_and_what_they_label_is_not(estate: Estate) -> None:
    ports = project()
    publish(estate.lakehouse, ports, [estate.on_page(ports, 0, [_box()])], publish_id=FIRST)
    (published,) = estate.listed()["publishes"]

    def listed_as_labels(dataset: str) -> bool:
        answer = estate.viewer.get(f"/api/datasets/{dataset}/summary")
        assert answer.status_code == 200, answer.text
        return answer.json()["facts"]["published_labels"]

    assert listed_as_labels(published["table"].rpartition("$")[0])
    assert not listed_as_labels(PAGES_ID)


def test_a_label_is_read_with_its_path_and_a_publish_with_its_projects_classes(estate: Estate) -> None:
    ports = project(classes=[LabelClass(name="vessel", colour="#aa0000", group=True), LabelClass(name="ship", parent="vessel")])
    item = estate.on_page(ports, 0, [_box(), _box("")])
    # Moved since the item was sent: its label keeps the path it was made under.
    now = ports.model_copy(update={"ontology": LabelOntology(classes=[LabelClass(name="ship"), LabelClass(name="vessel")])})
    publish(estate.lakehouse, now, [item], publish_id=FIRST)

    (published,) = estate.listed()["publishes"]
    drawn = read_table(estate.item(published, estate.pages[0]))

    assert published["classes"] == [{"name": name, "colour": None, "parent": None, "group": False} for name in ("ship", "vessel")]
    assert {row["label"]: row["label_path"] for row in drawn.to_pylist()} == {"ship": ["vessel", "ship"], "": None}


def test_a_publish_is_listed_under_its_project_newest_first_and_a_lookalike_is_none(estate: Estate) -> None:
    ports, crews = project(), project("crews")
    for of, publish_id, days in ((ports, FIRST, 0), (crews, SECOND, 1), (ports, THIRD, 2)):
        publish(estate.lakehouse, of, [estate.on_page(of, 0, [_box()])], publish_id=publish_id, at=REVIEWED + timedelta(days=days))
    # Written from the dataset and named as a publish is, by a pipeline of someone else's.
    lookalike = f"{NAMESPACE}$ports_ffffffffffff"
    write_table(estate.root, lookalike.split("$"), pa.table({"annotation_id": ["a"]}))
    written = next(iter(estate.lakehouse.provenance.values()))
    estate.lakehouse.provenance[(lookalike, 1)] = written.model_copy(update={"table": lookalike, "version": 1})

    listed = estate.listed()

    assert [(p["project"], p["published_at"][:10]) for p in listed["publishes"]] == [("ports", "2026-12-03"), ("ports", "2026-12-01"), ("crews", "2026-12-02")]
    assert listed["said"] == []


def test_a_reader_with_no_right_to_the_labels_is_told_what_one_of_a_dataset_never_published_is(estate: Estate) -> None:
    never = estate.listed()
    ports = project()
    table = publish(estate.lakehouse, ports, [estate.on_page(ports, 0, [_box()])], publish_id=FIRST)
    (published,) = estate.listed()["publishes"]
    estate.lakehouse.unreadable.add(table.removeprefix(f"{LAKE}~"))

    assert estate.listed() == never
    # One an address names is gone as far as they are told, as one that never was.
    refused, absent = estate.item(published, estate.pages[0]), estate.item({**published, "table": f"{table}x"}, estate.pages[0])
    assert (refused.status_code, absent.status_code) == (404, 404)
    assert refused.json()["detail"].replace(table, "") == absent.json()["detail"].replace(f"{table}x", "")
    assert estate.listed(PAGES_ID, table, sought=FIRST) == never


@pytest.mark.parametrize(
    ("said", "why"),
    [
        pytest.param({"annotation.format_version": "4"}, "its labels are of format 4, which this version of the workbench cannot draw", id="another-format"),
        pytest.param(
            {"annotation.classes": "ship,person"}, "its table does not name its project's classes, as labels of format 5 do", id="classes-that-cannot-be-read"
        ),
    ],
)
def test_labels_whose_table_says_what_cannot_be_read_are_named_and_never_drawn(estate: Estate, said: dict[str, str], why: str) -> None:
    ports = project()
    publish(estate.lakehouse, ports, [estate.on_page(ports, 0, [_box()])], publish_id=FIRST, said=said)

    (published,) = estate.listed()["publishes"]
    answer = estate.item(published, estate.pages[0])

    assert (published["project"], published["undrawn"]) == ("ports", why)
    assert answer.status_code == 422
    assert why in answer.json()["detail"]


@pytest.mark.parametrize(
    ("change", "lacks"),
    [
        (lambda held: held.drop_columns(["item_keys"]), "no column item_keys that holds lists of text"),
        (lambda held: held.set_column(held.schema.get_field_index("x"), "x", pa.array(["left"] * held.num_rows)), "no column x that holds numbers"),
    ],
    ids=["a column missing", "a column of another type"],
)
def test_a_table_that_is_not_of_the_format_it_names_is_listed_with_what_it_lacks(estate: Estate, change: Callable[[pa.Table], pa.Table], lacks: str) -> None:
    ports = project()
    table = publish(estate.lakehouse, ports, [estate.on_page(ports, 0, [_box()])], publish_id=FIRST)
    estate.rewritten(table, change)

    (published,) = estate.listed()["publishes"]
    asked = [estate.item(published, estate.pages[0]), estate.viewer.get(f"/api/datasets/{PAGES_ID}/labels/gone", params=_named(published))]

    assert lacks in published["undrawn"]
    assert [answer.status_code for answer in asked] == [422, 422]
    assert all(lacks in answer.json()["detail"] for answer in asked)


def test_a_cell_that_is_not_what_its_column_holds_costs_its_label_that_field_alone(estate: Estate) -> None:
    ports = project()
    table = publish(estate.lakehouse, ports, [estate.on_page(ports, 0, [_box(), _box("person")])], publish_id=FIRST)

    def spoilt(held: pa.Table) -> pa.Table:
        for name, cells in (("links", ["[1]", '[{"name": "names", "to": "x"}]']), ("attributes", ["[2]", '{"flag": "red"}'])):
            held = held.set_column(held.schema.get_field_index(name), name, pa.array(cells, pa.json_()))
        return held

    estate.rewritten(table, spoilt)
    (published,) = estate.listed()["publishes"]

    rows = read_table(estate.item(published, estate.pages[0])).to_pylist()

    assert [(row["x"], json.loads(row["links"]), json.loads(row["metadata"])) for row in rows] == [
        (10.0, [], {}),
        (10.0, [{"name": "names", "to_shape": "x"}], {"flag": "red"}),
    ]


def test_what_is_no_path_of_classes_is_left_out_of_its_label(estate: Estate) -> None:
    ports = project()
    table = publish(estate.lakehouse, ports, [estate.on_page(ports, 0, [_box() for _ in range(5)])], publish_id=FIRST)
    five = ["vessel", "ship", "sail", "brig", "snow"]
    cells = [five, [*five, "x"], ["vessel", None], [""] * 100_000, ["a" * 5000]]
    estate.rewritten(table, lambda held: held.set_column(held.schema.get_field_index("label_path"), "label_path", pa.array(cells, pa.list_(pa.string()))))
    (published,) = estate.listed()["publishes"]

    drawn = read_table(estate.item(published, estate.pages[0]))

    assert drawn.column("label_path").to_pylist() == [five, None, None, None, None]


def test_a_cell_longer_than_any_label_holds_is_cut_and_the_answer_says_so(estate: Estate) -> None:
    ports = project()
    table = publish(estate.lakehouse, ports, [estate.on_page(ports, 0, [_box(), _box()])], publish_id=FIRST)
    long = "a" * (24 * MIB)

    def widened(held: pa.Table) -> pa.Table:
        for name, cells in (("text", [long, long]), ("mask", [long, None]), ("project_slug", [long, long]), ("model_version", [long, None])):
            held = held.set_column(held.schema.get_field_index(name), name, pa.array(cells, pa.string()))
        return held

    estate.rewritten(table, widened)
    (published,) = estate.listed()["publishes"]
    answer = estate.item(published, estate.pages[0])

    drawn = read_table(answer)
    assert len(published["project"]) == 256
    assert [(len(row["text"]), row["mask"], len(row["model_version"] or "")) for row in drawn.to_pylist()] == [(MIB, None, 4096), (MIB, None, 0)]
    assert (meta(drawn, "labels")["shortened"], len(answer.content) < 3 * MIB) == (2, True)
    assert json.loads(answer.headers["x-read-summary"])["cut"] == [{"bound": "longest text, mask, outline or fields of a label", "value": "2 left out or cut"}]


def test_labels_that_compress_to_nothing_are_never_held_decoded_together(estate: Estate) -> None:
    """Else a file of a megabyte, which any writer of the table may leave, takes the pod's memory."""
    ports = project()
    table = publish(estate.lakehouse, ports, [estate.on_page(ports, 0, [_box() for _ in range(64)])], publish_id=FIRST)

    def widened(held: pa.Table) -> pa.Table:
        long = "a" * (16 * MIB)
        cells = pa.chunked_array([pa.array([long, long[1:]] * 4, pa.large_string())] * 8)
        return held.set_column(held.schema.get_field_index("text"), pa.field("text", pa.large_string()), cells)

    estate.rewritten(table, widened)
    (published,) = estate.listed()["publishes"]
    (fragment,) = estate.lakehouse.table(table.removeprefix(f"{LAKE}~")).get_fragments()

    answer, peak = peak_of(lambda: estate.item(published, estate.pages[0]))

    # The answer's 16 MiB and a few of the labels' 16 MiB each, of the 1,024 MiB they all are.
    assert peak < 256 * MIB
    assert (read_table(answer).num_rows, sum(file.file_size_bytes or 0 for file in fragment.data_files()) < MIB) == (15, True)


def test_labels_in_a_file_too_large_to_read_beside_others_are_read_one_by_one_in_the_scan_slot(
    estate: Estate, monkeypatch: pytest.MonkeyPatch, after_a_scan: Callable[..., list[Any]]
) -> None:
    ports = project()
    publish(estate.lakehouse, ports, [estate.on_page(ports, 0, [_box(f"class {n}") for n in range(3)])], publish_id=FIRST)
    (published,) = estate.listed()["publishes"]
    asked: list[str] = []
    scan_batches = cell_reader.scan_batches

    def told(ds: lance.LanceDataset, **options: Any) -> Any:
        asked.append(options["filter"])
        return scan_batches(ds, **options)

    monkeypatch.setattr(cell_reader, "scan_batches", told)
    monkeypatch.setattr(cell_reader, "FETCHED_BYTES", 1)
    monkeypatch.setattr(published_labels, "SLOT_FETCHED_BYTES", 1)

    (answer,) = after_a_scan(estate.viewer, lambda: estate.item(published, estate.pages[0]))
    drawn = read_table(answer)

    assert drawn.column("label").to_pylist() == ["class 0", "class 1", "class 2"]
    assert [where.count(",") for where in asked] == [0, 0, 0]


def test_an_items_labels_past_the_bytes_one_answer_takes_are_left_out_and_said(estate: Estate) -> None:
    ports = project()
    publish(estate.lakehouse, ports, [estate.on_page(ports, 0, [_box(text="a" * MIB) for _ in range(20)])], publish_id=FIRST)
    (published,) = estate.listed()["publishes"]

    answer = estate.item(published, estate.pages[0])

    drawn = read_table(answer)
    assert (drawn.num_rows, meta(drawn, "labels")["cut"], meta(drawn, "labels")["shortened"]) == (15, "the first 15, which take 16 MiB", 0)
    assert len(answer.content) < 16 * MIB


def test_an_item_gone_back_to_is_answered_from_what_was_kept_to_whoever_may_still_read_the_labels(estate: Estate) -> None:
    ports = project()
    table = publish(estate.lakehouse, ports, [estate.on_page(ports, 0, [_box()])], publish_id=FIRST)
    (published,) = estate.listed()["publishes"]
    first = estate.item(published, estate.pages[0])

    again = estate.item(published, estate.pages[0])
    unchanged = estate.viewer.get(
        f"/api/datasets/{PAGES_ID}/labels/item", params=_named(published, estate.pages[0]), headers={"if-none-match": first.headers["etag"]}
    )
    estate.lakehouse.unreadable.add(table.removeprefix(f"{LAKE}~"))
    refused = estate.item(published, estate.pages[0])

    assert ("kept" in json.loads(first.headers["x-read-summary"]), "kept" in json.loads(again.headers["x-read-summary"])) == (False, True)
    assert (again.content, unchanged.status_code, refused.status_code) == (first.content, 304, 404)


def test_labels_kept_for_one_reader_are_answered_to_no_one_who_may_not_read_them(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    dex = Provider("dex")
    seed_dataset(namespace_client(tmp_path), ["wh", PAGES], DATASETS[PAGES]())

    def signed_in(name: str) -> dict[str, str]:
        return {"authorization": f"Bearer {dex.mint(name, audience=[WORKBENCH_AUDIENCE, LAKEHOUSE_AUDIENCE], azp='workbench-app')}"}

    with stand_in_lakehouse(tmp_path) as lakehouse:
        named = lakehouse_rest(lakehouse.url) | {
            "WORKBENCH_OIDC_ENABLED": True,
            "WORKBENCH_INSECURE_ALLOW_UNAUTHENTICATED": False,
            "WORKBENCH_OIDC_ISSUER": dex.issuer,
            "WORKBENCH_OIDC_AUDIENCE": WORKBENCH_AUDIENCE,
            "WORKBENCH_OIDC_IDP_ID": IDP_ID,
            "WORKBENCH_OIDC_ALLOW_INSECURE": True,
            "WORKBENCH_DPOP_REQUIRED": False,
            "WORKBENCH_LAKEHOUSE_AUDIENCE": LAKEHOUSE_AUDIENCE,
            "WORKBENCH_LAKEHOUSE_DELEGATION": "forward",
        }
        app = built("viewer", named, monkeypatch)
        with proofs_in_memory(app), TestClient(app) as viewer:
            both = Estate(tmp_path, lakehouse, viewer)
            ports = project()
            table = publish(lakehouse, ports, [both.on_page(ports, 0, [_box()])], publish_id=FIRST)
            lakehouse.read_by[table.removeprefix(f"{LAKE}~")] = {"ada"}
            viewer.headers.update(signed_in("ada"))
            (published,) = both.listed()["publishes"]
            hers = [both.item(published, both.pages[0]) for _ in range(2)]
            viewer.headers.update(signed_in("bo"))
            his = both.item(published, both.pages[0])
            his_unchanged = viewer.get(
                f"/api/datasets/{PAGES_ID}/labels/item", params=_named(published, both.pages[0]), headers={"if-none-match": hers[0].headers["etag"]}
            )
    dex.close()

    # Hers was kept: what he is refused is an answer that stands ready.
    assert ([answer.status_code for answer in hers], "kept" in json.loads(hers[1].headers["x-read-summary"])) == ([200, 200], True)
    assert (his.status_code, his_unchanged.status_code, "ship" in his.text) == (404, 404, False)


def test_a_labels_table_is_opened_once_for_a_reader_going_from_item_to_item(estate: Estate) -> None:
    ports = project()
    publish(estate.lakehouse, ports, [estate.on_page(ports, page, [_box()]) for page in (0, 1)], publish_id=FIRST)
    (published,) = estate.listed()["publishes"]
    calls = []
    for page in (0, 1):
        before = len(estate.lakehouse.bearers)
        assert read_table(estate.item(published, estate.pages[page])).num_rows == 1
        calls.append(len(estate.lakehouse.bearers) - before)

    # The second asks only whether the table still stands and is theirs.
    assert calls[1] < calls[0]


def test_a_publish_an_address_names_is_looked_at_first_and_one_the_annotator_names_beside_the_lineage_is_listed(
    estate: Estate, monkeypatch: pytest.MonkeyPatch
) -> None:
    ports, crews = project(), project("crews")
    publish(estate.lakehouse, ports, [estate.on_page(ports, 0, [_box()])], publish_id=FIRST)
    newer = publish(estate.lakehouse, ports, [estate.on_page(ports, 0, [_box()])], publish_id=SECOND)
    # Its item was sent with no version of its table, so no lineage has it.
    unlinked = publish(estate.lakehouse, crews, [labelled(crews, PAGES_ID, unit_key(estate.pages[0]), [_box()])], publish_id=THIRD)
    monkeypatch.setattr(published_labels, "MOST_LOOKED_AT", 1)

    def ids(listed: dict[str, Any]) -> set[str]:
        return {each["publish_id"] for each in listed["publishes"]}

    by_lineage = estate.listed()
    (passed_over,) = {FIRST, SECOND} - ids(by_lineage)

    assert ids(estate.listed(sought=passed_over)) == {passed_over}
    assert by_lineage["said"] == ["The 1 tables written last from this dataset were looked at, of 2"]
    assert ids(estate.listed(PAGES_ID, unlinked, newer, sought=FIRST)) == {FIRST, SECOND, THIRD}


def test_a_publish_under_way_says_how_much_of_it_there_is_and_a_silent_lineage_is_said(estate: Estate) -> None:
    ports = project()
    publish(estate.lakehouse, ports, [estate.on_page(ports, page, [_box(), _box()]) for page in (0, 1)], publish_id=FIRST, batches=2, written=1)
    (published,) = estate.listed()["publishes"]
    estate.lakehouse.lineage_refused = 503
    silent = estate.listed()

    assert (published["rows"], published["of_rows"]) == (2, 4)
    assert (silent["publishes"], silent["said"]) == ([], ["The lakehouse did not say what was published from this dataset"])


def test_labels_made_on_another_version_of_the_items_say_which_and_are_read_all_the_same(estate: Estate) -> None:
    ports = project()
    publish(estate.lakehouse, ports, [estate.on_page(ports, 0, [_box()], version=1)], publish_id=FIRST)
    (published,) = estate.listed()["publishes"]

    drawn = read_table(estate.item(published, estate.pages[0]))

    assert (drawn.num_rows, meta(drawn, "labels")["other_versions"], meta(drawn, "labels")["made_again"]) == (1, [1], False)


def test_labels_of_items_read_from_another_searchs_table_are_found_and_judged_by_that_table(estate: Estate, after_a_scan: Callable[..., list[Any]]) -> None:
    """The items are listed by a second search too, over a table of its own versions: the labels made on its first are on
    it as it stands, though the default search's table stands at another. The pages' row of the same key is another item."""
    chunks = estate.lakehouse.table(f"wh${PAGES}$chunks")
    write_table(estate.root, ["wh", PAGES, "summaries"], chunks.to_table(columns=["doc_id", "speech_id", "chunk_id", "text"], limit=1))
    stamp = json.loads(chunks.schema.metadata[DESCRIPTOR_METADATA_KEY])
    searches = [*Declared.model_validate(stamp).model_dump(mode="json")["searches"], {"name": "summaries", "row_table": "summaries"}]
    chunks.update_schema_metadata({DESCRIPTOR_METADATA_KEY.decode(): json.dumps({**stamp, "search": None, "searches": searches})})
    ports = project()
    items = [estate.on_page(ports, page, [_box()], version=1) for page in (0, 1)]
    for task, _ in items:
        task.source.table = lake(f"wh${PAGES}$summaries")
    publish(estate.lakehouse, ports, items, publish_id=FIRST)
    (published,) = estate.listed()["publishes"]

    drawn = read_table(estate.item(published, estate.pages[0], search="summaries"))
    on_the_page = read_table(estate.item(published, estate.pages[0]))
    (counted,) = after_a_scan(estate.viewer, lambda: estate.gone(published))

    assert (drawn.num_rows, meta(drawn, "labels")["other_versions"], meta(drawn, "labels")["made_again"]) == (1, [], False)
    assert on_the_page.num_rows == 0
    # The summaries hold the first row alone, and the pages both.
    assert (counted["items"], counted["gone"], counted["labels"], counted["examples"]) == (2, 1, 1, [estate.pages[1]])


def test_labels_made_on_a_table_since_made_again_say_so(estate: Estate) -> None:
    ports = project()
    task, draft = estate.on_page(ports, 0, [_box()])
    task.source.table_uuid = "of-a-table-dropped-since"
    publish(estate.lakehouse, ports, [(task, draft)], publish_id=FIRST)
    (published,) = estate.listed()["publishes"]

    drawn = read_table(estate.item(published, estate.pages[0]))

    assert (drawn.num_rows, meta(drawn, "labels")["made_again"]) == (1, True)


def test_an_item_with_more_labels_than_one_read_answers_says_so(estate: Estate) -> None:
    ports = project()
    publish(estate.lakehouse, ports, [estate.on_page(ports, 0, [_box() for _ in range(10_001)])], publish_id=FIRST)
    (published,) = estate.listed()["publishes"]

    answer = estate.item(published, estate.pages[0])

    drawn = read_table(answer)
    assert (drawn.num_rows, meta(drawn, "labels")["cut"]) == (10_000, "the first 10,000")
    assert json.loads(answer.headers["x-read-summary"])["cut"] == [{"bound": "labels of one item", "value": "the first 10,000"}]


def test_an_items_labels_are_looked_for_in_several_files_of_a_publish_at_once(estate: Estate) -> None:
    """Else each of a publish's files costs its round trips to the store, one after another."""
    ports = project()
    table = publish(estate.lakehouse, ports, [estate.on_page(ports, page, [_box(), _box()]) for page in (0, 1)], publish_id=FIRST)
    named = table.removeprefix(f"{LAKE}~")
    ours = estate.lakehouse.table(named).to_table()
    # Among labels of other items, so many that a file's keys are past the end of it Lance reads and keeps as it opens it.
    others = ours.take(pa.array([0] * 12_000))
    keys = pa.array([[f"{hashlib.sha256(str(n).encode()).hexdigest()}/0"] for n in range(others.num_rows)], ours.schema.field("item_keys").type)
    many = pa.concat_tables([ours, others.set_column(ours.schema.get_field_index("item_keys"), ours.schema.field("item_keys"), keys)])
    with keyed_store({"vended"}, many, rows_per_file=3_001) as (store, location):
        estate.lakehouse.elsewhere[named] = (location, vend(store.url, "vended"))
        (published,) = estate.listed()["publishes"]
        assert read_table(estate.item(published, estate.pages[0])).num_rows == 2

        # Every file is open now: what is read for another item is its own.
        store.holds_until_beside = True
        assert read_table(estate.item(published, estate.pages[1])).num_rows == 2

        assert store.read_beside


def test_a_recording_is_read_with_the_labels_of_every_part_of_it(estate: Estate) -> None:
    recordings = lake(f"wh${RECORDINGS}")
    seed_dataset(namespace_client(estate.root), ["wh", RECORDINGS], DATASETS[RECORDINGS]())
    segments = f"wh${RECORDINGS}$segments"
    parts = [
        [str(row[name]) for name in ("doc_id", "speech_id", "chunk_id")]
        for row in estate.lakehouse.table(segments).to_table(columns=["doc_id", "speech_id", "chunk_id"]).to_pylist()
    ]
    same = [part for part in parts if part[0] == parts[0][0]][:2]
    other = next(part for part in parts if part[0] != parts[0][0])
    ports = project()
    base = TimeBase(num=1, den=16_000)
    regions = [Shape(shape_type="segment", time_start=n * 16_000, time_end=(n + 1) * 16_000, time_base=base, label="ship") for n in range(3)]
    items = [
        labelled(ports, recordings, unit_key(key), [region], base=base, table=lake(segments), dataset_version=1)
        for key, region in zip([*same, other], regions, strict=True)
    ]
    publish(estate.lakehouse, ports, items, publish_id=FIRST)
    (published,) = estate.listed(recordings)["publishes"]

    whole = read_table(estate.item(published, same[0], recordings, document=True)).to_pylist()
    alone = read_table(estate.item(published, same[0], recordings)).to_pylist()

    assert [(row["id"], row["time_start"], row["time_base_den"], row["item_key"]) for row in whole] == [
        (region.shape_id, region.time_start, 16_000, unit_key(key)) for region, key in zip(regions, same, strict=False)
    ]
    assert [row["id"] for row in alone] == [regions[0].shape_id]


def test_the_labels_of_items_the_dataset_holds_no_more_are_counted_when_asked(estate: Estate) -> None:
    ports = project()
    lost = labelled(ports, PAGES_ID, unit_key(["it's/gone", "0", "0"]), [_box(), _box()], table=CHUNKS, dataset_version=1)
    unnamed = labelled(ports, PAGES_ID, "of-another-shape", [_box()], table=CHUNKS, dataset_version=1)
    elsewhere = labelled(ports, lake("wh$other"), unit_key(["x", "0", "0"]), [_box()])
    publish(estate.lakehouse, ports, [estate.on_page(ports, 0, [_box()]), lost, unnamed, elsewhere], publish_id=FIRST)
    (published,) = estate.listed()["publishes"]

    counted = estate.gone(published)

    assert (counted["items"], counted["gone"], counted["labels"], counted["said"]) == (3, 2, 3, None)
    assert counted["examples"] == [["it's/gone", "0", "0"], ["of-another-shape"]]


@pytest.mark.parametrize(
    ("module", "bound", "said"),
    [
        (scans, "FILTER_READ_BYTES", "bytes on disk, past the 1 byte"),
        (published_labels, "MOST_ITEMS", "the publish labels more than 1 items, too many to compare here"),
    ],
    ids=["more bytes than may be read", "more items than are compared"],
)
def test_a_count_a_bound_stops_is_not_given_and_says_so(estate: Estate, monkeypatch: pytest.MonkeyPatch, module: ModuleType, bound: str, said: str) -> None:
    ports = project()
    publish(estate.lakehouse, ports, [estate.on_page(ports, page, [_box()]) for page in (0, 1)], publish_id=FIRST)
    (published,) = estate.listed()["publishes"]
    monkeypatch.setattr(module, bound, 1)

    counted = estate.gone(published)

    assert (counted["gone"], counted["labels"], said in (counted["said"] or "")) == (None, None, True)


def test_a_dataset_outside_the_lakehouse_shows_the_publishes_it_is_told_of(estate: Estate, tmp_path_factory: pytest.TempPathFactory) -> None:
    archive = tmp_path_factory.mktemp("archive")
    seed_dataset(namespace_client(archive), ["field", PAGES], DATASETS[PAGES]())
    dataset = f"archive~field${PAGES}"
    declared = lakehouse_rest(estate.lakehouse.url)["WORKBENCH_SOURCES"]
    assert isinstance(declared, list)
    settings = {
        "WORKBENCH_SOURCES": [
            *declared,
            {"kind": "namespace", "name": "archive", "impl": "dir", "properties": {"root": str(archive)}, "annotatable": True},
        ]
    }
    ports = project()
    table = publish(estate.lakehouse, ports, [labelled(ports, dataset, unit_key(estate.pages[0]), [_box()])], publish_id=FIRST)
    with TestClient(create_viewer_app(ViewerSettings.model_validate(settings))) as viewer:
        both = Estate(estate.root, estate.lakehouse, viewer)
        untold, told = both.listed(dataset), both.listed(dataset, table, f"{table}x")
        drawn = read_table(both.item(told["publishes"][0], estate.pages[0], dataset))
        elsewhere = viewer.get(f"/api/datasets/{dataset}/labels", params={"table": f"{dataset}$chunks"})

    assert (untold["publishes"], untold["said"]) == ([], [])
    assert [p["table"] for p in told["publishes"]] == [table]
    assert drawn.column("label").to_pylist() == ["ship"]
    # Labels are published to the lakehouse alone: no other source's table is opened as one.
    assert elsewhere.status_code == 422


def test_a_deployment_with_no_lakehouse_says_why_it_shows_no_labels(tmp_path: Path) -> None:
    (dataset,) = seed_archive(str(tmp_path))
    settings = {"WORKBENCH_SOURCES": [{"kind": "namespace", "name": "archive", "impl": "dir", "properties": {"root": str(tmp_path)}}]}
    with TestClient(create_viewer_app(ViewerSettings.model_validate(settings))) as viewer:
        facts = viewer.get(f"/api/datasets/archive~{dataset}").json()

    assert facts["labels_off"] == "Labels are published to a lakehouse, and this deployment names none"
