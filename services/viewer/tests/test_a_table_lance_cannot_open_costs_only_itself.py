"""A table Lance cannot open for what its newest version is, one a newer Lance wrote or a file cut short, costs only itself.

Driven through the real viewer and the real search service over HTTP, on real pylance tables behind the stand-in
lakehouse, whose catalog counts its calls. The table's newest manifest is left as that Lance or that failure leaves it
(`tests.lance_manifests`), so what refuses it is pylance:

- the dataset is held as any other, its other tables are read, and its description used while every table it needs can
  be; the table is named, with a reason that lasts and what to do about it, wherever a person meets it;
- a page open on an older version of it goes on;
- once it is mended, the next look at the dataset finds it.
"""

from __future__ import annotations

from collections.abc import Callable, Iterator, Mapping
from datetime import timedelta
from itertools import pairwise
from pathlib import Path
from typing import Any

import lance
import pyarrow as pa
import pytest
from fastapi.testclient import TestClient
from lancedb.namespace import LanceNamespaceDBConnection
from pydantic import BaseModel, ConfigDict

from tests.arrow_answer import read_table
from tests.lance_manifests import cut_short, flagged_by_a_newer_lance, in_a_newer_file_format, its_end_alone, leave_newest, overwritten
from tests.media_catalog import lakehouse_dir, lakehouse_rest, namespace_client, write_table
from tests.media_services import Clock, read_as
from tests.stand_in_lakehouse import StandInLakehouse, stand_in_lakehouse
from workbench.governed.token_exchange import LakehouseCaller
from workbench.lancekit.introspect import TableAt
from workbench.lancekit.registry import UNEXPIRING_OPEN_TTL_S


DATASET = "/api/datasets/lake~wh$ns"
ADA = LakehouseCaller(subject="keycloak~ada", token=lambda: "ada")
#: The dataset's pages are found by their words and read by their key; its notes are named by nothing.
DESCRIBED = {"identity": {"key_fields": ["id"], "doc_key": "id"}, "search": {"row_table": "pages", "fts": {"table": "pages", "column": "text"}}}
FOR_SALT = {"dataset": "lake~wh$ns", "q": "salt", "mode": "fts", "n": "5"}
ROW_B = {"dataset": "lake~wh$ns", "key": "b"}

#: How long a held dataset is answered before its namespace is listed again, and the tables it could not read asked again
#: (`docs/design/data-path.md` §6).
A_MINUTE = 60.0
#: What an open of a table asks of the catalog: its DescribeTable, and the ListTableVersions of its latest version.
AN_OPEN = 2
#: What a check asks of a table held open: the DescribeTable that says it is still that one, and its latest version.
A_CHECK = 2

#: What a person reads of such a table: what is wrong with it, and what may be asked for.
TOO_NEW = (
    "it was written by a newer version of Lance than the workbench can read: "
    "ask for the workbench to be upgraded, or for the table to be made again by an older version"
)
DAMAGED = "the file that describes its newest version is damaged or cut short: ask whoever writes the table to restore that file, or to make the table again"


class Lake(BaseModel):
    """The viewer and search over a lakehouse holding the dataset, which neither has opened yet: the tables' root, the
    catalog and the services' clock."""

    model_config = ConfigDict(arbitrary_types_allowed=True)

    viewer: TestClient
    search: TestClient
    root: Path
    catalog: StandInLakehouse
    clock: Clock

    def leave(self, table: str, as_: Callable[[bytes], bytes]) -> Callable[[], object]:
        """Leave ``table``'s newest version as ``as_`` makes it (:func:`tests.lance_manifests.leave_newest`)."""
        return leave_newest(self.root, ["wh", "ns", table], as_)

    def write(self, table: str) -> lance.LanceDataset:
        """``table`` with a newer version written, its rows twice."""
        held = lance.dataset(namespace_client=namespace_client(self.root), table_id=["wh", "ns", table])
        return lance.write_dataset(held.to_table(), held.uri, mode="append")

    def write_and_leave(self, table: str, as_: Callable[[bytes], bytes]) -> None:
        """Write a newer version of ``table`` and leave that one so, the versions before it as they were."""
        self.write(table)
        self.leave(table, as_)

    def facts(self, **params: str) -> dict[str, Any]:
        answer = self.viewer.get(DATASET, params=params)
        assert answer.status_code == 200, answer.text
        return answer.json()

    def asked(self) -> int:
        """How many calls the catalog has been asked."""
        return len(self.catalog.bearers)


class Laid(BaseModel):
    """How a test asks for the dataset: the table its description is stamped on, if any, and whether a lakehouse holds it,
    which says of each table whether it is still the one opened, or a directory of tables, which does not."""

    stamped: str | None = "pages"
    lakehouse: bool = True


@pytest.fixture
def lake(request: pytest.FixtureRequest, tmp_path: Path) -> Iterator[Lake]:
    laid = getattr(request, "param", Laid())
    rows = {"pages": {"id": ["a", "b"], "text": ["salt in the harbour", "iron"]}, "notes": {"id": ["a"], "note": ["read twice"]}}
    for name, columns in rows.items():
        write_table(tmp_path, ["wh", "ns", name], pa.table(columns), descriptor=DESCRIBED if name == laid.stamped else None)
    lance.dataset(namespace_client=namespace_client(tmp_path), table_id=["wh", "ns", "pages"]).create_scalar_index("text", "INVERTED")
    clock = Clock()
    with stand_in_lakehouse(tmp_path) as catalog:
        source = lakehouse_rest(catalog.url) if laid.lakehouse else lakehouse_dir(str(tmp_path))
        with read_as(ADA, source, clock) as (viewer, search):
            yield Lake(viewer=viewer, search=search, root=tmp_path, catalog=catalog, clock=clock)


def _versions(facts: Mapping[str, Any]) -> dict[str, str]:
    """The version each table was opened at, as its facts name it to the reads of a page."""
    return {name: f"{table['version']}@{table['committed_at']}" for name, table in facts["tables"].items()}


def _found(answer: Any) -> list[str] | str:
    """The keys of the rows a read answered, or what it was refused with."""
    return read_table(answer).column("id").to_pylist() if answer.status_code == 200 else f"{answer.status_code} {answer.json()['detail']}"


@pytest.mark.parametrize(
    ("newest", "why"),
    [
        pytest.param(flagged_by_a_newer_lance, TOO_NEW, id="a feature this Lance does not know"),
        pytest.param(in_a_newer_file_format, TOO_NEW, id="a file format this Lance does not know"),
        pytest.param(cut_short, DAMAGED, id="a manifest cut short"),
        pytest.param(its_end_alone, DAMAGED, id="a manifest's end alone"),
        pytest.param(overwritten, DAMAGED, id="a manifest overwritten"),
    ],
)
def test_a_table_lance_cannot_open_is_named_with_why_wherever_it_is_met_and_the_rest_is_read(lake: Lake, newest: Callable[[bytes], bytes], why: str) -> None:
    lake.leave("notes", newest)

    facts = lake.facts()
    schema = lake.viewer.get(f"{DATASET}/schema").json()
    listed = lake.viewer.get("/api/datasets").json()["sources"][0]["datasets"][0]["facts"]
    of_itself = [lake.viewer.get(f"{DATASET}/tables/notes/rows"), lake.viewer.get(f"{DATASET}/history", params={"table": "notes"})]

    assert [met and met["unreadable"] for met in (facts, schema, listed)] == [{"notes": why}] * 3
    assert (facts["declared_by"], facts["problem"], sorted(facts["tables"])) == ("stamp", None, ["pages"])
    assert [(answer.status_code, answer.json()["type"], answer.json()["detail"]) for answer in of_itself] == [
        (409, "about:blank#table-unreadable", f"table 'notes' cannot be read: {why}")
    ] * 2
    assert (_found(lake.search.get("/api/search", params=FOR_SALT)), _found(lake.viewer.get("/api/row", params=ROW_B))) == (["a"], ["b"])


@pytest.mark.parametrize(
    ("lake", "problem"),
    [
        pytest.param(Laid(stamped="pages"), f"it may be stamped on 'pages', which cannot be read: {DAMAGED}", id="the table its description is stamped on"),
        pytest.param(Laid(stamped="notes"), f"its descriptor names 'pages', which cannot be read: {DAMAGED}", id="a table its description names"),
    ],
    indirect=["lake"],
)
def test_a_description_that_needs_such_a_table_says_which_and_why(lake: Lake, problem: str) -> None:
    lake.leave("pages", cut_short)

    facts = lake.facts()

    assert (facts["declared_by"], facts["problem"], facts["unreadable"], sorted(facts["tables"])) == (None, problem, {"pages": DAMAGED}, ["notes"])
    refused = f"404 dataset 'lake~wh$ns' declares no workbench descriptor it can use ({problem}): it is shown as a plain table"
    assert (_found(lake.search.get("/api/search", params=FOR_SALT)), _found(lake.viewer.get("/api/row", params=ROW_B))) == (refused, refused)
    assert _found(lake.viewer.get(f"{DATASET}/tables/notes/rows")) == ["a"]


def test_a_dataset_with_such_a_table_is_held_and_finds_it_mended_at_its_next_look(lake: Lake) -> None:
    """It is held as any other: a page's facts ask nothing of it, and once a minute the namespace is listed and the table
    tried again."""
    mend = lake.leave("notes", cut_short)

    asked, met = [lake.asked()], []
    for minutes in (0, 0, 1):
        lake.clock.now += minutes * A_MINUTE
        met.append(lake.facts()["unreadable"])
        asked.append(lake.asked())
    mend()
    lake.clock.now += A_MINUTE
    mended = lake.facts()

    assert ([after - before for before, after in pairwise(asked)], met) == ([1 + 2 * AN_OPEN, 0, 1 + AN_OPEN], [{"notes": DAMAGED}] * 3)
    assert (mended["declared_by"], mended["unreadable"], sorted(mended["tables"])) == ("stamp", {}, ["notes", "pages"])


def test_a_mended_tables_own_page_shows_its_rows_at_once_and_the_dataset_with_it(lake: Lake) -> None:
    mend = lake.leave("notes", cut_short)
    assert lake.facts()["unreadable"] == {"notes": DAMAGED}
    mend()

    its_rows = lake.viewer.get(f"{DATASET}/tables/notes/rows")

    assert (_found(its_rows), lake.facts()["unreadable"], sorted(lake.facts()["tables"])) == (["a"], {}, ["notes", "pages"])


@pytest.mark.parametrize(
    ("lake", "newest", "why"),
    [
        pytest.param(Laid(), flagged_by_a_newer_lance, TOO_NEW, id="a feature this Lance does not know, in a lakehouse"),
        pytest.param(Laid(lakehouse=False), in_a_newer_file_format, TOO_NEW, id="a file format this Lance does not know, in a directory"),
        pytest.param(Laid(), cut_short, DAMAGED, id="a manifest cut short, in a lakehouse"),
        pytest.param(Laid(lakehouse=False), overwritten, DAMAGED, id="a manifest overwritten, in a directory"),
    ],
    indirect=["lake"],
)
def test_a_page_opened_on_the_version_before_goes_on_at_it(lake: Lake, newest: Callable[[bytes], bytes], why: str) -> None:
    """Whoever looks at the dataset again meanwhile, and however long the page stays open: the version it reads is still
    one Lance opens. lancedb opens a table's newest version first, so search asks it nothing new once its open has lapsed,
    and says why."""
    opened_at = _versions(lake.facts())
    page, its_pages = {"at": [f"{name}@{version}" for name, version in opened_at.items()]}, {"version": opened_at["pages"]}

    def read() -> list[list[str] | str]:
        return [
            _found(lake.search.get("/api/search", params={**FOR_SALT, **page})),
            _found(lake.viewer.get("/api/row", params={**ROW_B, **page})),
            _found(lake.viewer.get(f"{DATASET}/tables/pages/rows", params=its_pages)),
        ]

    opened = read()
    lake.write_and_leave("pages", newest)
    went_on = read()
    lake.facts(latest="true")
    beside_a_refresh = read()
    lake.clock.now += UNEXPIRING_OPEN_TTL_S
    left_a_while = read()
    new_search = _found(lake.search.get("/api/search", params={**FOR_SALT, "q": "iron", **page}))

    assert opened == went_on == beside_a_refresh == left_a_while == [["a"], ["b"], ["a", "b"]]
    assert new_search == f"409 table 'pages' cannot be read: {why}"


def test_a_version_cleanup_removed_is_said_to_be_gone_beside_a_newest_one_lance_cannot_read(lake: Lake) -> None:
    opened_at = _versions(lake.facts())
    written = lake.write("pages")
    lake.facts(latest="true")
    written.cleanup_old_versions(older_than=timedelta(0), delete_unverified=True)
    lake.write_and_leave("pages", cut_short)

    gone = lake.viewer.get("/api/row", params={**ROW_B, "at": [f"{name}@{version}" for name, version in opened_at.items()]})

    assert (gone.status_code, gone.json()["type"], gone.json()["table"]) == (410, "about:blank#version-gone", "pages")


@pytest.mark.parametrize("lapsed", [pytest.param(False, id="on an open held at the version before"), pytest.param(True, id="on an open made again")])
def test_a_page_whose_own_version_was_damaged_since_it_opened_is_refused_with_why(lake: Lake, lapsed: bool) -> None:
    """Its page was read elsewhere: this viewer read the table at the version before."""
    opened_at = _versions(lake.facts())
    assert _found(lake.viewer.get("/api/row", params=ROW_B)) == ["b"]
    opened_at["pages"] = TableAt.of(lake.write("pages")).written
    lake.leave("pages", cut_short)
    lake.clock.now += UNEXPIRING_OPEN_TTL_S if lapsed else 0

    refused = lake.viewer.get("/api/row", params={**ROW_B, "at": [f"{name}@{version}" for name, version in opened_at.items()]})

    assert _found(refused) == f"409 table 'pages' cannot be read: {DAMAGED}"


#: What the dataset says once its pages, which carry its stamp or might, cannot be read, and a read by its description.
UNREAD = f"it may be stamped on 'pages', which cannot be read: {DAMAGED}"
UNDESCRIBED = f"404 dataset 'lake~wh$ns' declares no workbench descriptor it can use ({UNREAD}): it is shown as a plain table"


@pytest.mark.parametrize("lake", [Laid(stamped=None)], indirect=True)
def test_a_plain_datasets_page_opened_before_is_told_nothing_of_a_table_it_reads(lake: Lake) -> None:
    page = {"at": [f"{name}@{version}" for name, version in _versions(lake.facts()).items()]}
    lake.write_and_leave("pages", cut_short)
    now = lake.facts(latest="true")

    as_opened = lake.viewer.get(f"{DATASET}/schema", params=page).json()

    assert (now["problem"], now["unreadable"]) == (UNREAD, {"pages": DAMAGED})
    assert (as_opened["description"]["problem"], as_opened["unreadable"]) == (None, {})


@pytest.mark.parametrize(
    ("door", "params", "answer"),
    [
        pytest.param(DATASET, {"latest": "true"}, "200", id="a Refresh"),
        pytest.param("/api/row", ROW_B, UNDESCRIBED, id="a read by the description"),
        pytest.param(f"{DATASET}/tables/pages/rows", {}, f"409 table 'pages' cannot be read: {DAMAGED}", id="the table's own rows"),
        pytest.param(DATASET, {"asof": "notes@{notes}"}, "200", id="the dataset as it was, which opens every table"),
    ],
)
def test_the_read_that_finds_a_held_table_gone_bad_is_answered_by_the_dataset_without_it(lake: Lake, door: str, params: dict[str, str], answer: str) -> None:
    opened_at = _versions(lake.facts())
    lake.write_and_leave("pages", cut_short)

    found = lake.viewer.get(door, params={name: value.format(**opened_at) for name, value in params.items()})
    asked = lake.asked()
    facts = lake.facts()

    assert " ".join([str(found.status_code), *([found.json()["detail"]] if found.status_code != 200 else [])]) == answer
    assert (facts["unreadable"], facts["problem"], lake.asked() - asked) == ({"pages": DAMAGED}, UNREAD, 0)


def test_a_check_names_a_held_table_gone_bad_and_moves_nothing_until_a_refresh(lake: Lake) -> None:
    lake.facts()
    lake.viewer.get(f"{DATASET}/versions")
    lake.write_and_leave("pages", cut_short)
    asked = lake.asked()

    checked = lake.viewer.get(f"{DATASET}/versions").json()

    assert (sorted(checked["tables"]), checked["unchecked"], lake.asked() - asked) == (["notes"], {"pages": DAMAGED}, 2 * A_CHECK)
    assert (lake.facts()["unreadable"], lake.facts(latest="true")["unreadable"]) == ({}, {"pages": DAMAGED})


def test_a_search_that_finds_its_table_gone_bad_says_why(lake: Lake) -> None:
    assert _found(lake.search.get("/api/search", params=FOR_SALT)) == ["a"]
    lake.write_and_leave("pages", cut_short)

    assert _found(lake.search.get("/api/search", params=FOR_SALT)) == UNDESCRIBED


def test_a_query_of_such_a_table_says_why_and_one_that_only_spells_its_name_is_answered(lake: Lake) -> None:
    lake.leave("notes", cut_short)

    refused, answered = (
        lake.viewer.post(f"{DATASET}/query", json={"language": "sql", "text": sql})
        for sql in ("SELECT note FROM Notes", "SELECT id, text AS notes FROM pages ORDER BY id")
    )

    problem = refused.json()
    assert (problem["type"], problem["reason"], problem["detail"]) == ("about:blank#query-refused", "table", f"Table notes cannot be read: {DAMAGED}.")
    assert _found(answered) == ["a", "b"]


def test_a_table_lancedb_alone_cannot_open_is_refused_a_search_with_why_and_read_everywhere_else(lake: Lake, monkeypatch: pytest.MonkeyPatch) -> None:
    """lancedb carries a Lance of its own, which may be older than pylance: the dataset is held with the table either way,
    so opening it again would answer nothing. No table is so while the two are one version, so lancedb's own refusal
    stands in (measured on lancedb 0.42.1)."""

    def refused(*_args: object, **_kwargs: object) -> None:
        raise RuntimeError("lance error: Not supported: This dataset cannot be read by this version of Lance. Please upgrade Lance to read this dataset.")

    monkeypatch.setattr(LanceNamespaceDBConnection, "open_table", refused)

    searches = [_found(lake.search.get("/api/search", params=FOR_SALT)) for _ in range(2)]

    assert searches == [f"409 table 'pages' cannot be read: {TOO_NEW}"] * 2
    assert (_found(lake.viewer.get("/api/row", params=ROW_B)), lake.facts()["unreadable"]) == (["b"], {})
