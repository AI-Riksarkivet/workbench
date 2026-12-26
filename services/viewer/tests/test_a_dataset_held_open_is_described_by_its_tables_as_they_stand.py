"""What a dataset somebody holds open says of itself is judged against its tables as they stand.

Driven through the real viewer (and, where a page asks it, the real search service) over HTTP, on real pylance tables
behind the stand-in lakehouse, whose catalog counts its calls:

- a Refresh (`?latest=true`) answers the description as far as the tables hold it now, whatever changed since the dataset
  was opened: a column renamed, with a new stamp or with none, one dropped and made again as another type, a table stamped
  while it was open, a column added; what they do not hold is left out alone and said, and only the loss of what an item
  is told by costs the whole;
- a read at the versions a page names is described as those versions are, in the viewer and in search, and finds a table
  made or written since the dataset was opened there, or says that one dropped is gone;
- a read that names no version (an outside client's, a project's canvas) goes by what the tables it opens say now, or
  says what the description names that they lack; a stamp none of them could come across is seen within a minute;
- what a table's columns cannot tell, its row does: a topic tree is text, and text that is none is said as it is read.
"""

from __future__ import annotations

import json
import logging
import threading
from collections.abc import Callable, Iterable, Iterator
from concurrent.futures import Future, ThreadPoolExecutor
from itertools import pairwise
from pathlib import Path
from typing import TYPE_CHECKING, Any, cast

import lance
import pyarrow as pa
import pytest
from fastapi.testclient import TestClient
from lance_namespace import DeclareTableRequest, DescribeTableRequest, DropTableRequest
from pydantic import BaseModel, ConfigDict

from tests.arrow_answer import read_table
from tests.media_catalog import lakehouse_dir, lakehouse_rest, namespace_client, write_table
from tests.media_services import Clock, read_as
from tests.stand_in_lakehouse import StandInLakehouse, stand_in_lakehouse
from workbench.governed.token_exchange import LakehouseCaller
from workbench.lancekit import registry
from workbench.lancekit.introspect import TableAt


if TYPE_CHECKING:
    from lance.dataset import AlterColumn


DATASET = "/api/datasets/lake~wh$ns"
ADA = LakehouseCaller(subject="keycloak~ada", token=lambda: "ada")
DIM = 4
#: Where each word of a page is spoken, as a column of word alignments holds it.
SPOKEN = json.dumps([{"start": 0.0, "end": 0.5, "words": [{"word": "salt", "start": 0.0, "end": 0.5}]}])


def _stamped(*, searched: str = "text", key: str = "id") -> dict[str, Any]:
    """What a pipeline stamps the dataset with: the pages' key, the column of theirs whose words are searched, and their
    vectors."""
    vectors = {"text": {"table": "pages", "column": "vector", "dim": DIM, "query_encoder": "text"}}
    search = {"row_table": "pages", "fts": {"table": "pages", "column": searched}, "vectors": vectors}
    return {"identity": {"key_fields": [key], "doc_key": key}, "search": search}


def _table(root: Path, name: str) -> lance.LanceDataset:
    return lance.dataset(namespace_client=namespace_client(root), table_id=["wh", "ns", name])


def _pages(root: Path) -> lance.LanceDataset:
    return _table(root, "pages")


def _stamp(root: Path, *, searched: str = "text", key: str = "id", on: str = "pages") -> None:
    _table(root, on).update_schema_metadata({"lance_media.descriptor": json.dumps(_stamped(searched=searched, key=key))})


def _rename(root: Path, column: str = "text", name: str = "words") -> None:
    # Pylance 15.0.0 types what it takes as an iterable of these, and takes each as its own argument.
    _pages(root).alter_columns(cast("Iterable[AlterColumn]", {"path": column, "name": name}))


def _rename_and_stamp(root: Path) -> None:
    _rename(root)
    _stamp(root, searched="words")


def _rename_the_key(root: Path) -> None:
    _rename(root, "id", "ref")


def _rename_the_key_and_stamp(root: Path) -> None:
    _rename_the_key(root)
    _stamp(root, key="ref")


def _wider_vectors(root: Path) -> None:
    _pages(root).drop_columns(["vector"])
    _pages(root).merge(pa.table({"id": ["a", "b"], "vector": pa.array([[1.0] * 2 * DIM] * 2, pa.list_(pa.float32(), 2 * DIM))}), "id")


def _add_a_column(root: Path) -> None:
    _pages(root).add_columns({"language": "'sv'"})


def _append_rows(root: Path) -> None:
    pages = _pages(root)
    lance.write_dataset(pages.to_table(), pages.uri, mode="append")


class Held(BaseModel):
    """The viewer and search over a lakehouse holding a dataset of two tables, which ada holds open in both: the tables'
    root, the catalog and the services' clock."""

    model_config = ConfigDict(arbitrary_types_allowed=True)

    viewer: TestClient
    search: TestClient
    root: Path
    catalog: StandInLakehouse
    clock: Clock


@pytest.fixture
def held(request: pytest.FixtureRequest, tmp_path: Path) -> Iterator[Held]:
    """The dataset as its page opens it; stamped on the table ``request.param`` names where a test gives one (on none for
    ``None``), else on the pages."""
    on = getattr(request, "param", "pages")
    vectors = pa.array([[1.0] * DIM, [2.0] * DIM], pa.list_(pa.float32(), DIM))
    pages = {"id": ["a", "b"], "text": ["salt in the harbour", "iron"], "title": ["Iron", "Salt"], "timing": [SPOKEN] * 2, "vector": vectors}
    rows = {"pages": pages, "notes": {"id": ["a"]}}
    for name, columns in rows.items():
        write_table(tmp_path, ["wh", "ns", name], pa.table(columns), descriptor=_stamped() if name == on else None)
    for column in ("text", "title"):
        _pages(tmp_path).create_scalar_index(column, "INVERTED")
    clock = Clock()
    with stand_in_lakehouse(tmp_path) as catalog, read_as(ADA, lakehouse_rest(catalog.url), clock) as (viewer, search):
        opened = viewer.get(DATASET)
        assert opened.status_code == 200, opened.text
        search.get("/api/search", params=FOR_SALT)
        yield Held(viewer=viewer, search=search, root=tmp_path, catalog=catalog, clock=clock)


#: A search of the dataset's pages for a word one of them holds, and the row of the other.
FOR_SALT = {"dataset": "lake~wh$ns", "q": "salt", "mode": "fts", "n": "5"}
ROW_B = {"dataset": "lake~wh$ns", "key": "b"}


def _at(facts: Any) -> dict[str, list[str]]:
    """The versions a page reads every panel at: each table's, as the facts it opened with name them."""
    return {"at": [f"{name}@{table['version']}@{table['committed_at']}" for name, table in facts.json()["tables"].items()]}


def _refused(answer: Any) -> str:
    return f"{answer.status_code} {answer.json()['detail']}"


def _found(answer: Any, key: str = "id") -> list[str] | str:
    """The keys of the rows a read answered, or what it was refused with."""
    return read_table(answer).column(key).to_pylist() if answer.status_code == 200 else _refused(answer)


def _searched(descriptor: Any) -> str | None:
    """The column a description says is searched, if any, as its door answers it, or what it was refused with."""
    return (descriptor.json()["declared"]["search"]["fts"] or {}).get("column") if descriptor.status_code == 200 else _refused(descriptor)


def _unusable(problem: str) -> str:
    """What a read by the dataset's roles is refused with where ``problem`` keeps its description from being used."""
    return f"404 dataset 'lake~wh$ns' declares no workbench descriptor it can use ({problem}): it is shown as a plain table"


#: What a dataset says of a role that names a column its tables lack, and of one that names a column of another type.
NO_TEXT = {"search.fts": "the searched text, the column text, is not in pages"}
TOO_WIDE = {"vectors.pages.vector": "the vectors, the column vector, hold vectors of 8 numbers, not of 4"}
#: What it says of a description none of which is used, since no item can be told by it.
NO_KEY = "the item key, the column id, is not in pages"


@pytest.mark.parametrize(
    ("held", "change", "described"),
    [
        pytest.param("pages", _rename_and_stamp, ("stamp", None, {}, "words"), id="a column renamed and the dataset stamped anew"),
        pytest.param("pages", _rename, ("stamp", None, NO_TEXT, None), id="a column renamed under its stamp"),
        pytest.param("pages", _wider_vectors, ("stamp", None, TOO_WIDE, "text"), id="a column made again as another type"),
        pytest.param("pages", _rename_the_key, (None, NO_KEY, {}, _unusable(NO_KEY)), id="the key renamed under its stamp"),
        pytest.param(None, _stamp, ("stamp", None, {}, "text"), id="a table stamped while it was open"),
        pytest.param("pages", _add_a_column, ("stamp", None, {}, "text"), id="a column added"),
    ],
    indirect=["held"],
)
def test_a_refresh_answers_the_description_that_fits_the_tables_as_they_stand(
    held: Held, change: Callable[[Path], None], described: tuple[str | None, str | None, dict[str, str], str | None]
) -> None:
    change(held.root)

    facts = held.viewer.get(DATASET, params={"latest": "true"}).json()
    descriptor = held.viewer.get(f"{DATASET}/descriptor", params={"latest": "true"})
    schema = held.viewer.get(f"{DATASET}/schema").json()

    assert (facts["declared_by"], facts["problem"], facts["left_out"], _searched(descriptor)) == described
    assert (schema["description"]["left_out"], descriptor.json().get("left_out", {})) == (facts["left_out"], facts["left_out"])
    assert facts["tables"]["pages"]["version"] == _pages(held.root).version
    assert [column["name"] for column in facts["tables"]["pages"]["columns"]] == _pages(held.root).schema.names


#: What asking a lakehouse for a table's latest version costs, one the caller holds an open of: the DescribeTable that says it
#: is still the table, and the ListTableVersions of its latest version (`DatasetHandle.latest_versions`).
A_CHECK = 2
#: What opening the dataset whole costs: its namespace's listing, and for each of its two tables the DescribeTable that vends
#: and the ListTableVersions of its latest version.
A_WHOLE_OPEN = 1 + 2 * 2
REFRESH = [(DATASET, {"latest": "true"}), (f"{DATASET}/descriptor", {"latest": "true"})]


@pytest.mark.parametrize(
    ("change", "reads", "costs"),
    [
        pytest.param(_append_rows, REFRESH, [2 * A_CHECK, 0], id="a Refresh once rows were appended"),
        pytest.param(_rename_and_stamp, REFRESH, [2 * A_CHECK + A_WHOLE_OPEN, 0], id="a Refresh once a column was renamed"),
        pytest.param(_rename_and_stamp, [(f"{DATASET}/versions", {}), (DATASET, {})], [2 * A_CHECK, 0], id="a check once a column was renamed"),
        pytest.param(_append_rows, [("/api/row", ROW_B)], [A_CHECK], id="a row once rows were appended"),
        pytest.param(
            _rename_and_stamp,
            [("/api/row", ROW_B)] * 2,
            [A_CHECK + A_WHOLE_OPEN, A_CHECK],
            id="a row once a column was renamed",
        ),
    ],
)
def test_only_a_read_that_meets_other_columns_or_another_stamp_opens_the_dataset_again(
    held: Held, change: Callable[[Path], None], reads: list[tuple[str, dict[str, str]]], costs: list[int]
) -> None:
    held.viewer.get(f"{DATASET}/versions")
    change(held.root)
    held.clock.now += registry.VERSIONS_FRESH_S + 1
    asked, told = [len(held.catalog.bearers)], []
    for door, params in reads:
        told.append(held.viewer.get(door, params=params).status_code)
        asked.append(len(held.catalog.bearers))

    assert told == [200] * len(reads)
    assert [after - before for before, after in pairwise(asked)] == costs


def test_readers_who_find_a_dataset_changed_together_open_it_again_once(held: Held) -> None:
    held.viewer.get(f"{DATASET}/versions")
    _rename_and_stamp(held.root)
    held.clock.now += registry.VERSIONS_FRESH_S + 1
    asked = len(held.catalog.bearers)
    held.catalog.hold_listings = opening = threading.Event()
    with ThreadPoolExecutor(max_workers=4) as readers:
        answers = [readers.submit(held.viewer.get, DATASET, params={"latest": "true"}) for _ in range(4)]
        try:
            with held.catalog.held_changed:
                assert held.catalog.held_changed.wait_for(lambda: held.catalog.held_now > 0, timeout=30), "no reader opened the dataset again"
        finally:
            opening.set()
        versions = {answer.result(timeout=60).json()["tables"]["pages"]["version"] for answer in answers}

    assert versions == {_pages(held.root).version}
    assert len(held.catalog.bearers) - asked == 2 * A_CHECK + A_WHOLE_OPEN


UNUSABLE = _unusable(NO_KEY)
#: What a search by words is refused with where the column it reads is gone, though everything else is read.
NOT_SEARCHED = f"400 this dataset cannot be searched this way: {NO_TEXT['search.fts']}"


@pytest.mark.parametrize(
    ("change", "searched", "row", "hits"),
    [
        pytest.param(_rename_and_stamp, "words", ["b"], ["a"], id="the searched column renamed and the dataset stamped anew"),
        pytest.param(_rename, None, ["b"], NOT_SEARCHED, id="the searched column renamed under its stamp"),
        pytest.param(_rename_the_key, UNUSABLE, UNUSABLE, UNUSABLE, id="the key renamed under its stamp"),
    ],
)
def test_a_read_at_versions_is_described_as_they_are_in_every_service(
    held: Held, change: Callable[[Path], None], searched: str | None, row: list[str] | str, hits: list[str] | str
) -> None:
    opened = _at(held.viewer.get(DATASET))
    change(held.root)
    refreshed = _at(held.viewer.get(DATASET, params={"latest": "true"}))

    answers = [
        (
            _searched(held.viewer.get(f"{DATASET}/descriptor", params=page)),
            _found(held.viewer.get("/api/row", params={**ROW_B, **page})),
            _found(held.search.get("/api/search", params={**FOR_SALT, **page})),
        )
        for page in (opened, refreshed)
    ]

    assert answers == [("text", ["b"], ["a"]), (searched, row, hits)]


def test_a_read_at_versions_answers_them_while_another_read_meets_newer_ones(held: Held) -> None:
    """The page's read is held back at the catalog for the older version of the notes, while a read of ada's that names no
    version meets the row appended to the pages."""
    opened = held.viewer.get(DATASET)
    lance.write_dataset(pa.table({"id": ["b"]}), _table(held.root, "notes").uri, mode="append")
    held.viewer.get(DATASET, params={"latest": "true"})
    held.catalog.hold_describes = answered = threading.Event()
    with ThreadPoolExecutor(max_workers=1) as page:
        schema = page.submit(held.viewer.get, f"{DATASET}/schema", params={"at": sorted(_at(opened)["at"], reverse=True)})
        try:
            with held.catalog.held_changed:
                assert held.catalog.held_changed.wait_for(lambda: held.catalog.held_now > 0, timeout=30), "the page's read asked the catalog nothing"
            held.catalog.hold_describes = None
            _append_rows(held.root)
            held.viewer.get("/api/row", params=ROW_B)
        finally:
            answered.set()
        tables = schema.result(timeout=60).json()["tables"]

    assert {table["name"]: table["row_count"] for table in tables} == {"notes": 1, "pages": 2}


@pytest.mark.parametrize(
    ("change", "key", "row", "hits"),
    [
        pytest.param(_rename_and_stamp, "id", ["b"], ["a"], id="the searched column renamed and the dataset stamped anew"),
        pytest.param(_rename_the_key_and_stamp, "ref", ["b"], ["a"], id="the key renamed and the dataset stamped anew"),
        pytest.param(_rename, "id", ["b"], NOT_SEARCHED, id="the searched column renamed under its stamp"),
        pytest.param(_rename_the_key, "ref", UNUSABLE, UNUSABLE, id="the key renamed under its stamp"),
    ],
)
def test_a_read_at_no_version_goes_by_what_its_tables_say_now(
    held: Held, change: Callable[[Path], None], key: str, row: list[str] | str, hits: list[str] | str
) -> None:
    change(held.root)

    assert _found(held.viewer.get("/api/row", params=ROW_B), key) == row
    assert _found(held.search.get("/api/search", params=FOR_SALT), key) == hits


def test_a_query_that_finds_its_table_changed_is_answered_and_is_one_query_on_the_audit_trail(held: Held, caplog: pytest.LogCaptureFixture) -> None:
    _rename(held.root)

    with caplog.at_level(logging.INFO):
        answer = held.viewer.post(f"{DATASET}/query", json={"language": "sql", "text": "SELECT words FROM pages ORDER BY id"})

    trail = [vars(record) for record in caplog.records if record.name == "workbench.audit"]
    assert _found(answer, "words") == ["salt in the harbour", "iron"]
    assert [(r["audit.outcome"], r["audit.ended"]) for r in trail if r["audit.action"] == "dataset.query"] == [("success", "answered")]


def _salt(held: Held) -> list[str] | str:
    return _found(held.search.get("/api/search", params=FOR_SALT))


def _checked_by_a_suggestion(held: Held) -> bool:
    """Whether a check of the dataset's keys went by the suggestion, as one of a dataset nothing describes does."""
    return held.viewer.get(f"{DATASET}/check").json()["suggested"]


NOTHING_DESCRIBES_IT = "404 dataset 'lake~wh$ns' declares no workbench descriptor it can use: it is shown as a plain table"


@pytest.mark.parametrize(
    ("held", "change", "read", "before", "after"),
    [
        pytest.param(None, _stamp, _salt, NOTHING_DESCRIBES_IT, ["a"], id="the first stamp, by a search"),
        pytest.param(None, _stamp, _checked_by_a_suggestion, True, False, id="the first stamp, by a check that finds no key to look at"),
        pytest.param(
            "notes", lambda root: _stamp(root, searched="title", on="notes"), _salt, ["a"], ["b"], id="another, on a table the search opens nothing of"
        ),
    ],
    indirect=["held"],
)
def test_a_stamp_no_read_at_no_version_comes_across_is_seen_within_a_minute(
    held: Held, change: Callable[[Path], None], read: Callable[[Held], object], before: object, after: object
) -> None:
    change(held.root)

    at_once = read(held)
    held.clock.now += registry.ABSENT_RECHECK_S
    a_minute_on = read(held)

    assert (at_once, a_minute_on) == (before, after)


def test_facts_read_as_held_are_judged_anew_within_a_minute_once_a_check_found_other_tables(held: Held) -> None:
    _rename(held.root)
    held.viewer.get(f"{DATASET}/versions")

    at_once = held.viewer.get(DATASET).json()["left_out"]
    held.clock.now += registry.ABSENT_RECHECK_S
    a_minute_on = held.viewer.get(DATASET).json()["left_out"]

    assert (at_once, a_minute_on) == ({}, NO_TEXT)


def _made_since(root: Path) -> lance.LanceDataset:
    return write_table(root, ["wh", "ns", "drafts"], pa.table({"id": ["a"]}))


def _written_since(root: Path) -> lance.LanceDataset:
    """``letters``, which its catalog listed with nothing written of it when the dataset was opened."""
    location = namespace_client(root).describe_table(DescribeTableRequest(id=["wh", "ns", "letters"])).location
    return lance.write_dataset(pa.table({"id": ["a"]}), str(location))


@pytest.mark.parametrize(
    ("table", "write"),
    [pytest.param("drafts", _made_since, id="made since"), pytest.param("letters", _written_since, id="declared then and written since")],
)
def test_a_table_the_dataset_was_opened_without_is_read_at_the_version_a_page_names(
    held: Held, table: str, write: Callable[[Path], lance.LanceDataset]
) -> None:
    """The page's facts are another replica's, which opened the dataset later."""
    namespace_client(held.root).declare_table(DeclareTableRequest(id=["wh", "ns", "letters"]))
    held.clock.now += registry.ABSENT_RECHECK_S
    opened = held.viewer.get(DATASET).json()
    version = TableAt.of(write(held.root)).written

    rows = held.viewer.get(f"{DATASET}/tables/{table}/rows", params={"version": version})

    assert (sorted(opened["tables"]), opened["unreadable"]) == (["notes", "pages"], {"letters": registry.LISTED_NOT_WRITTEN})
    assert _found(rows) == ["a"]


def test_reads_together_of_a_table_not_known_yet_ask_a_catalog_that_does_not_answer_once(held: Held, monkeypatch: pytest.MonkeyPatch) -> None:
    version = TableAt.of(_made_since(held.root)).written
    waiting = threading.Semaphore(0)

    class Told(Future[Any]):
        """The one listing under way, which says when a read begins to wait on it."""

        def result(self, timeout: float | None = None) -> Any:
            waiting.release()
            return super().result(timeout)

    monkeypatch.setattr(registry, "Future", Told)
    held.catalog.hold_listings = opening = threading.Event()
    held.catalog.listings_unavailable = 4
    with ThreadPoolExecutor(max_workers=4) as readers:
        answers = [readers.submit(held.viewer.get, f"{DATASET}/tables/drafts/rows", params={"version": version}) for _ in range(4)]
        try:
            assert all(waiting.acquire(timeout=30) for _ in range(3)), "three reads do not wait on the fourth's listing"
        finally:
            opening.set()
        told = [answer.result(timeout=60).status_code for answer in answers]
    unasked, held.catalog.listings_unavailable, held.catalog.hold_listings = held.catalog.listings_unavailable, 0, None

    assert (told, unasked) == ([503] * 4, 3)
    assert _found(held.viewer.get(f"{DATASET}/tables/drafts/rows", params={"version": version})) == ["a"]


def test_a_table_dropped_while_a_page_reads_it_is_gone_by_name_once_the_dataset_lists_it_no_more(held: Held) -> None:
    version = TableAt.of(_table(held.root, "notes")).written
    namespace_client(held.root).drop_table(DropTableRequest(id=["wh", "ns", "notes"]))
    held.clock.now += registry.ABSENT_RECHECK_S
    listed = sorted(held.viewer.get(DATASET).json()["tables"])

    gone = held.viewer.get(f"{DATASET}/tables/notes/rows", params={"version": version})

    assert (listed, gone.status_code, gone.json()["type"], gone.json().get("table")) == (["pages"], 410, "about:blank#version-gone", "notes")


#: Letters, a dataset of one table, each letter shown by its title, its place and, where they were read, its words.
LETTERS = "lake~wh$letters"
SHOWN = {
    "identity": {"key_fields": ["id"], "doc_key": "id"},
    "document": {"table": "letters", "media_blob": "scan"},
    "display": {"title": ["title"], "metadata": [{"field": "place", "label": "Place"}, {"field": "words", "label": "Words"}]},
}
#: How a table states that a column is its key (`lance_docs/lance/format/table/index.md`, § Unenforced Primary Key).
STATED = {"lance-schema:unenforced-primary-key": "true"}
#: The letters as rows found by two columns, where the table states one of them as its key.
BY_PLACE = {"identity": {"key_fields": ["id", "place"], "doc_key": "id"}, "search": {"row_table": "letters"}}


def _letters(held: Held, *, stamped: bool, keyed: bool = True) -> lance.LanceDataset:
    """The letters, which ada holds open in the viewer; ``keyed``, their table states ``id`` as its key."""
    key = pa.field("id", pa.utf8(), nullable=False, metadata=STATED if keyed else None)
    schema = pa.schema([key, pa.field("title", pa.utf8(), nullable=False), pa.field("place", pa.utf8()), lance.blob_field("scan")])
    rows = pa.table({"id": ["a"], "title": ["To the mayor"], "place": ["Falun"], "scan": lance.blob_array([b"\x00"])}, schema=schema)
    letters = write_table(held.root, ["wh", "letters", "letters"], rows, descriptor=SHOWN if stamped else None)
    assert held.viewer.get(f"/api/datasets/{LETTERS}").status_code == 200
    return letters


@pytest.mark.parametrize(
    ("change", "shown"),
    [
        pytest.param(lambda letters: letters.drop_columns(["place"]), {"id": ["a"], "title": ["To the mayor"]}, id="one it showed is gone"),
        pytest.param(
            lambda letters: letters.add_columns({"words": "'Honoured sir'"}),
            {"id": ["a"], "title": ["To the mayor"], "place": ["Falun"], "words": ["Honoured sir"]},
            id="one it shows was written since",
        ),
    ],
)
def test_a_list_of_documents_shows_the_columns_their_table_has_now_and_is_kept_so(
    held: Held, change: Callable[[lance.LanceDataset], object], shown: dict[str, list[str]]
) -> None:
    """The description fits the table either way, so what tells the reads apart is the table's columns alone."""
    change(_letters(held, stamped=True))

    first, kept = (held.viewer.get("/api/documents", params={"dataset": LETTERS}) for _ in range(2))

    assert [read_table(answer).to_pydict() if answer.status_code == 200 else _refused(answer) for answer in (first, kept)] == [shown] * 2


@pytest.mark.parametrize(
    ("letters", "change", "checked"),
    [
        pytest.param({"stamped": False}, lambda table: table.alter_columns({"path": "id", "name": "ref"}), (True, [["ref"]]), id="the key it states renamed"),
        pytest.param(
            {"stamped": False},
            lambda table: table.update_schema_metadata({"lance_media.descriptor": json.dumps(BY_PLACE)}),
            (False, [["id"], ["id", "place"]]),
            id="stamped with a key of two columns",
        ),
        pytest.param(
            {"stamped": True, "keyed": False},
            lambda table: table.update_field_metadata({"title": STATED}),
            (False, [["id"], ["title"]]),
            id="a key stated beside its description's",
        ),
    ],
)
def test_a_dataset_is_checked_by_what_its_tables_say_now(
    held: Held, letters: dict[str, bool], change: Callable[[lance.LanceDataset], object], checked: tuple[bool, list[list[str]]]
) -> None:
    change(_letters(held, **letters))

    report = held.viewer.get(f"/api/datasets/{LETTERS}/check")

    assert report.status_code == 200, report.text
    assert (report.json()["suggested"], sorted(finding["columns"] for finding in report.json()["findings"])) == checked


@pytest.mark.parametrize(
    ("tree", "why"),
    [
        pytest.param("a list of words", "the text in the column hierarchy of the table topics is not JSON", id="text that is no JSON"),
        pytest.param("[1, 2]", "the JSON in the column hierarchy of the table topics is no tree of named parts", id="JSON of something else"),
        pytest.param(None, "the table topics holds nothing in its column hierarchy", id="nothing"),
    ],
)
def test_a_topic_tree_whose_row_holds_none_is_refused_with_why_and_the_items_are_read(held: Held, tree: str | None, why: str) -> None:
    topics = {"layers": [1], "n_chunks": [1], "hierarchy": pa.array([tree], pa.utf8())}
    write_table(held.root, ["wh", "trees", "topics"], pa.table(topics))
    described = {"identity": {"key_fields": ["id"]}, "search": {"row_table": "leaves"}, "capabilities": {"topics": "topics.hierarchy"}}
    write_table(held.root, ["wh", "trees", "leaves"], pa.table({"id": ["a"]}), descriptor=described)
    of = {"dataset": "lake~wh$trees"}

    answer, row = held.viewer.get("/api/topics", params=of), held.viewer.get("/api/row", params={**of, "key": "a"})

    assert (_refused(answer), _found(row)) == (f"422 the topic tree cannot be drawn: {why}", ["a"])


@pytest.mark.parametrize("held", [None], indirect=True)
def test_what_a_plain_dataset_is_suggested_names_the_columns_its_tables_have_now(held: Held) -> None:
    _rename(held.root, "timing", "spoken")

    suggestion = held.viewer.get(f"{DATASET}/descriptor/suggestion")

    assert (suggestion.status_code, suggestion.json().get("search", {}).get("value", {}).get("alignments", {}).get("value")) == (200, "spoken")


def test_films_whose_times_were_renamed_are_listed_as_films_still(tmp_path: Path) -> None:
    root = tmp_path / "lake"
    declared = {
        "identity": {"key_fields": ["doc_id"], "doc_key": "doc_id"},
        "document": {"table": "films", "media_blob": "film"},
        "search": {"row_table": "shots"},
        "time": {"start": "start", "end": "end"},
    }
    write_table(
        root,
        ["wh", "ns", "films"],
        pa.table({"doc_id": ["a"], "film": lance.blob_array([b"webm"])}, schema=pa.schema([("doc_id", pa.string()), lance.blob_field("film")])),
    )
    write_table(root, ["wh", "ns", "shots"], pa.table({"doc_id": ["a"], "began": [0.0], "end": [1.0]}), descriptor=declared)
    with read_as(LakehouseCaller(subject="dex~ada", token=lambda: "a"), lakehouse_dir(root), Clock()) as (viewer, _):
        facts = viewer.get("/api/datasets/lake~wh$ns/summary").json()["facts"]

    assert facts["stamped"], facts["problem"]
    assert facts["shown"]["kind"] == "video"
