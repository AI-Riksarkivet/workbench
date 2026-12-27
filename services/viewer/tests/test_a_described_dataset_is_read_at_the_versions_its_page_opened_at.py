"""A described dataset's page reads every table at the versions it opened at (`at=<table>@<version>`), until it reads again.

Driven through the real viewer app over HTTP on the demo page corpus (`scripts/seed_demo_corpus.py`'s ``pages``: its
documents, pages, topic tree and knowledge graph, stamped), each of whose tables is written again after the page read
its facts:

- every described door answers what the versions the request names hold: the old content at the old versions, the new
  at the new, and today's latest where it names none (an outside client's read);
- what is kept is keyed by the versions read, so a read at the old versions is never answered from the latest's kept
  answer, nor a tag of the latest's answered 304;
- a version that cleanup removed is refused 410 naming the table and the version, on a directory catalog and on a
  lakehouse whose catalog manages the versions (`tests.stand_in_lakehouse`, through its DescribeTableVersion door);
- a malformed value is 422 by name, on every door that takes one;
- a version that is not the dataset's any more (a table dropped or no longer listed, one its description names now that
  the versions predate) is 410 by name.
"""

from __future__ import annotations

from collections.abc import Callable, Iterator
from datetime import timedelta
from pathlib import Path
from typing import Any

import httpx
import lance
import lance_namespace
import pyarrow as pa
import pytest
from fastapi.testclient import TestClient
from lance_namespace import DropTableRequest
from pydantic import BaseModel, ConfigDict

from scripts.seed_demo_corpus import DOCUMENTS, _documents_table, _page_row, _pages_table, _topics, page_image, pages_dataset, seed_dataset, thumbnail
from tests.arrow_answer import chunk_rows, meta, read_by_chunks, read_table
from tests.media_catalog import lake, lakehouse_dir, lakehouse_rest
from tests.stand_in_lakehouse import stand_in_lakehouse
from viewer.core.config import ViewerSettings
from viewer.main import create_viewer_app


DATASET = lake("wh$pages")
NAMESPACE = ["wh", "pages"]
#: The volume each table's second writing adds: its document, its one page, its place in the topic tree and an entity.
TITLE = "Zebrafinch notes"
NEW = {"doc_id": "ab00000000000001", "title": TITLE, "pages": ["The zebrafinch sings at dawn."], "topics": [("Fauna", "Birds")]}
ENTITY = "Zebrafinch Society"


def _written_again(client: lance_namespace.LanceNamespace) -> None:
    """Write each table the doors read once more: the new volume's document, its page, the topic tree with it, an entity."""

    def table(name: str) -> lance.LanceDataset:
        return lance.dataset(namespace_client=client, table_id=[*NAMESPACE, name])

    lance.write_dataset(_documents_table([NEW], [page_image(TITLE, 0)], [thumbnail(TITLE)]), table("documents").uri, mode="append")
    lance.write_dataset(_pages_table([_page_row(NEW, 0, page_image(TITLE, 0), (0.5, 0.5), 0)]), table("chunks").uri, mode="append")
    lance.write_dataset(_topics([*DOCUMENTS, NEW]), table("topics").uri, mode="overwrite")
    entities = table("kg_entities")
    row = {"entity_id": "ab0000000000e001", "name": ENTITY, "entity_type": "organization", "mention_count": 1}
    lance.write_dataset(pa.Table.from_pylist([row], schema=entities.schema), entities.uri, mode="append")


def _version_of(at: list[str], table: str) -> int:
    """The version of ``table`` that ``at`` names."""
    return int(next(v for v in at if v.startswith(f"{table}@")).split("@")[1])


def _at(facts: dict[str, Any]) -> list[str]:
    return [f"{name}@{info['version']}@{info['committed_at']}" for name, info in facts["tables"].items()]


class Read(BaseModel):
    """The viewer over the page corpus, and the versions its tables were at before and after they were written again."""

    model_config = ConfigDict(arbitrary_types_allowed=True)

    client: TestClient
    old: list[str]
    new: list[str]


@pytest.fixture(scope="module")
def corpus(tmp_path_factory: pytest.TempPathFactory) -> Iterator[Read]:
    root = tmp_path_factory.mktemp("catalog")
    properties = {"root": str(root)}
    client = lance_namespace.connect("dir", properties)
    seed_dataset(client, NAMESPACE, pages_dataset())
    with TestClient(create_viewer_app(ViewerSettings.model_validate(lakehouse_dir(root)))) as viewer:
        old = _at(viewer.get(f"/api/datasets/{DATASET}").json())
        _written_again(client)
        new = _at(viewer.get(f"/api/datasets/{DATASET}", params={"latest": "true"}).json())
        yield Read(client=viewer, old=old, new=new)


def _documents(client: TestClient, at: list[str] | None) -> object:
    return sorted(read_table(client.get("/api/documents", params=_params(at))).column("doc_id").to_pylist())


def _document(client: TestClient, at: list[str] | None) -> object:
    return client.get("/api/document", params={**_params(at), "key": NEW["doc_id"]}).status_code


def _row(client: TestClient, at: list[str] | None) -> object:
    return client.get("/api/row", params={**_params(at), "key": [NEW["doc_id"], "0", "0"]}).status_code


def _pages(client: TestClient, at: list[str] | None) -> object:
    return [row["text"] for row in chunk_rows(read_by_chunks(client, "/api/doc-chunks", {**_params(at), "key": NEW["doc_id"]})[1])]


def _neighbours(client: TestClient, at: list[str] | None) -> object:
    return client.get("/api/neighbours", params={**_params(at), "key": [NEW["doc_id"], "0", "0"]}).status_code


def _topic_pages(client: TestClient, at: list[str] | None) -> object:
    return client.get("/api/topics", params=_params(at)).json()["n_chunks"]


def _entities(client: TestClient, at: list[str] | None) -> object:
    return read_table(client.get("/api/graph/search", params={**_params(at), "q": "zebrafinch"})).column("name").to_pylist()


def _atlas_points(client: TestClient, at: list[str] | None) -> object:
    return meta(read_table(client.get("/api/atlas/points", params=_params(at))), "count")


def _descriptor_versions(client: TestClient, at: list[str] | None) -> object:
    tables = client.get(f"/api/datasets/{DATASET}/descriptor", params={} if at is None else {"at": at}).json()["tables"]
    return sorted(f"{name}@{info['version']}@{info['committed_at']}" for name, info in tables.items())


def _params(at: list[str] | None) -> dict[str, Any]:
    return {"dataset": DATASET} | ({} if at is None else {"at": at})


#: A commit time, as a read writes one.
COMMITTED = "2026-12-21T09:00:00.000001Z"
PAGES = sum(len(d["pages"]) for d in DOCUMENTS)
OLD_DOCUMENTS = sorted(d["doc_id"] for d in DOCUMENTS)


@pytest.mark.parametrize(
    ("door", "old", "new"),
    [
        pytest.param(_documents, OLD_DOCUMENTS, sorted([*OLD_DOCUMENTS, NEW["doc_id"]]), id="documents"),
        pytest.param(_document, 404, 200, id="document"),
        pytest.param(_row, 404, 200, id="row"),
        pytest.param(_neighbours, 404, 200, id="neighbours"),
        pytest.param(_pages, [], NEW["pages"], id="doc-chunks"),
        pytest.param(_topic_pages, PAGES, PAGES + 1, id="topics"),
        pytest.param(_entities, [], [ENTITY], id="graph"),
        pytest.param(_atlas_points, PAGES, PAGES + 1, id="atlas"),
    ],
)
def test_each_described_door_answers_the_versions_the_request_names(
    corpus: Read, door: Callable[[TestClient, list[str] | None], object], old: object, new: object
) -> None:
    latest = door(corpus.client, None)
    at_old = door(corpus.client, corpus.old)
    at_new = door(corpus.client, corpus.new)

    assert (at_old, at_new, latest) == (old, new, new)


def test_a_row_read_by_its_key_is_read_at_the_versions_named(corpus: Read) -> None:
    """A row that both versions hold is answered as the version named holds it, and says which."""
    key = {"key": [DOCUMENTS[0]["doc_id"], "0", "0"]}
    read = [meta(read_table(corpus.client.get("/api/row", params={**_params(at), **key})), "page")["version"] for at in (corpus.old, corpus.new)]

    assert read == [_version_of(corpus.old, "chunks"), _version_of(corpus.new, "chunks")]
    assert read[0] != read[1]


def test_the_descriptor_names_its_tables_at_the_versions_asked(corpus: Read) -> None:
    assert _descriptor_versions(corpus.client, corpus.old) == sorted(corpus.old)
    assert _descriptor_versions(corpus.client, corpus.new) == sorted(corpus.new)


def test_a_tag_of_the_latest_answer_is_no_304_for_a_read_at_older_versions(corpus: Read) -> None:
    latest = corpus.client.get("/api/documents", params=_params(None))
    old = corpus.client.get("/api/documents", params=_params(corpus.old), headers={"If-None-Match": latest.headers["etag"]})
    again = corpus.client.get("/api/documents", params=_params(corpus.new), headers={"If-None-Match": latest.headers["etag"]})

    assert (old.status_code, again.status_code) == (200, 304)
    assert old.headers["etag"] != latest.headers["etag"]


@pytest.mark.parametrize(
    ("at", "named"),
    [
        pytest.param(["documents@1"], "documents@1", id="no commit time"),
        pytest.param(["documents@1@2026-13-01T09:00:00Z"], "documents@1@2026-13", id="a time no calendar has"),
        pytest.param([f"documents@{'9' * 4400}@{COMMITTED}"], "documents@999", id="a number past the longest version"),
        pytest.param([f"documents@0@{COMMITTED}"], "documents@0", id="version zero"),
        pytest.param([f"documents@1@{COMMITTED}", f"documents@2@{COMMITTED}"], "documents", id="named twice"),
        pytest.param([f"documents$x@1@{COMMITTED}"], "documents$x@1", id="a name no catalog takes"),
    ],
)
def test_versions_a_read_cannot_use_are_refused_422_by_name(corpus: Read, at: list[str], named: str) -> None:
    refused = corpus.client.get("/api/documents", params=_params(at))

    assert refused.status_code == 422, refused.text
    assert named in refused.text


def test_versions_that_predate_a_table_the_description_names_are_refused_410_by_name(corpus: Read) -> None:
    """A page opened before the dataset's description named a table (stamped again since) names no version of it: the
    page reads the dataset again, as for a version gone, and nothing the request could fix by itself is asked of it."""
    predating = [version for version in corpus.old if not version.startswith("documents@")]

    gone = corpus.client.get("/api/documents", params=_params(predating))

    assert gone.status_code == 410, gone.text
    problem = gone.json()
    assert (problem["type"], problem["table"]) == ("about:blank#version-gone", "documents")
    assert "predate table 'documents'" in problem["detail"]


#: What a door with a body is sent: enough for it to read the dataset.
BODIES: dict[str, dict[str, Any]] = {
    "/api/atlas/chunks": {"rowids": [0]},
    "/api/atlas/chunks/by-key": {"keys": []},
    "/api/atlas/distribution": {"rowids": [0], "like": {"column": "text", "kind": "category", "counts": [], "others": 0, "missing": 0, "read": 0, "rows": 0}},
    "/api/graph/neighbours": {"entity_id": "0" * 16},
    "/api/graph/rows": {"entity_ids": ["0" * 16]},
    "/api/datasets/{dataset_id}/query": {"language": "sql", "text": "SELECT count(*) FROM documents"},
    "/api/datasets/{dataset_id}/query/items": {"language": "sql", "text": "SELECT doc_id FROM documents"},
    "/api/datasets/{dataset_id}/query/graph": {"language": "cypher", "text": "MATCH (e:Entity) RETURN e"},
}
#: Doors whose `at=` refusal another test holds, and why not here.
ELSEWHERE = {
    # It answers 503 before it reads anything where the viewer signs no link, as this corpus's does not;
    # `test_a_signed_media_url_serves_one_blob_until_it_expires.py` signs at a version.
    ("post", "/api/signed-media"),
}


#: A value of each required parameter whose type alone does not make one a door takes.
NAMED_VALUES = {"chunk": "0" * 32, "keys": "0", "version": f"1@{COMMITTED}", "from": "0" * 16, "to": "1" * 16, "column": "text"}


def _value(name: str, schema: dict[str, Any]) -> object:
    if name in NAMED_VALUES:
        return NAMED_VALUES[name]
    return 1 if schema.get("type") == "integer" else OLD_DOCUMENTS[0]


#: What a door that needs something asked of it, and no one parameter, is asked.
ASKING = {"/api/atlas/matches": {"q": "salt"}}


#: The doors that name a dataset and read none of its tables at a page's versions, each with why.
UNPINNED = {
    # What a page's versions come from, and what it compares them with.
    ("get", "/api/datasets/{dataset_id}"),
    ("get", "/api/datasets/{dataset_id}/versions"),
    # Every version of a table, whichever one a page reads.
    ("get", "/api/datasets/{dataset_id}/history"),
    # The list's own facts of a dataset, which no page of it shows.
    ("get", "/api/datasets/{dataset_id}/summary"),
    # Whether the services behind the viewer answer.
    ("get", "/api/health"),
}
#: Where a plain table's doors lie, each of which reads the one table its path names, at ``version=``.
PLAIN = "/api/datasets/{dataset_id}/tables/{table}/"


def _published() -> dict[tuple[str, str], list[dict[str, Any]]]:
    """Every door the viewer publishes, with its parameters."""
    with TestClient(create_viewer_app(ViewerSettings.model_validate(lakehouse_dir(Path("/nonexistent"))))) as viewer:
        paths = viewer.app.openapi()["paths"]
    return {(method, path): operation.get("parameters", []) for path, operations in paths.items() for method, operation in operations.items()}


def _naming(name: str) -> set[tuple[str, str]]:
    return {door for door, parameters in _published().items() if any(p["name"] == name for p in parameters)}


def _doors_taking_at() -> list[Any]:
    """Every door the viewer publishes that takes ``at=``, with a value for each parameter it requires."""
    published, taking = _published(), _naming("at")
    return [
        pytest.param(method, path, {p["name"]: _value(p["name"], p["schema"]) for p in published[method, path] if p.get("required")}, id=f"{method} {path}")
        for method, path in sorted(taking - ELSEWHERE)
    ]


def test_every_door_that_reads_a_dataset_takes_the_versions_to_read_it_at() -> None:
    pinned, plain = _naming("at"), {door for door in _published() if door[1].startswith(PLAIN)}

    assert plain
    assert plain <= _naming("version")
    assert (_naming("dataset") | _naming("dataset_id")) - pinned - plain == UNPINNED
    assert pinned >= ELSEWHERE
    assert {param.values[1] for param in _doors_taking_at() if param.values[0] != "get"} <= BODIES.keys()


@pytest.mark.parametrize(("method", "path", "values"), _doors_taking_at())
def test_every_door_taking_at_hands_it_to_the_dataset_it_reads(corpus: Read, method: str, path: str, values: dict[str, Any]) -> None:
    """A door that took ``at=`` and read at the latest would refuse nothing: this refusal is the dataset's, after the door
    handed its versions on."""
    address = path.format(**({name: DATASET if name == "dataset_id" else value for name, value in values.items()}))
    query = {name: value for name, value in values.items() if f"{{{name}}}" not in path}
    refused = corpus.client.request(method.upper(), address, params={**query, **ASKING.get(path, {}), **_params(["documents@0"])}, json=BODIES.get(path))

    assert refused.status_code == 422, refused.text
    assert "documents@0" in refused.text


class Changing(BaseModel):
    """The viewer over a page corpus of its own, and the catalog its tables are changed through."""

    model_config = ConfigDict(arbitrary_types_allowed=True)

    viewer: TestClient
    catalog: Any


@pytest.fixture(scope="module")
def changing(tmp_path_factory: pytest.TempPathFactory) -> Iterator[Changing]:
    root = tmp_path_factory.mktemp("changing")
    properties = {"root": str(root)}
    catalog = lance_namespace.connect("dir", properties)
    seed_dataset(catalog, NAMESPACE, pages_dataset())
    with TestClient(create_viewer_app(ViewerSettings.model_validate(lakehouse_dir(root)))) as viewer:
        yield Changing(viewer=viewer, catalog=catalog)


@pytest.mark.parametrize(("method", "path", "values"), _doors_taking_at())
def test_every_door_reads_a_dataset_whose_tables_changed_since_as_it_stands(changing: Changing, method: str, path: str, values: dict[str, Any]) -> None:
    """A pipeline gives every table one more column between two reads: the second finds the dataset it was opened by
    described anew, and is answered as the first was."""
    address = path.format(**({name: DATASET if name == "dataset_id" else value for name, value in values.items()}))
    query = {**{name: value for name, value in values.items() if f"{{{name}}}" not in path}, "dataset": DATASET}

    def asked() -> tuple[int, str]:
        answer = changing.viewer.request(method.upper(), address, params=query, json=BODIES.get(path))
        return answer.status_code, "" if answer.is_success else answer.text

    before = asked()
    for name in changing.viewer.get(f"/api/datasets/{DATASET}").json()["tables"]:
        table = lance.dataset(namespace_client=changing.catalog, table_id=[*NAMESPACE, name])
        table.add_columns({f"more_{len(table.schema.names)}": "1"})

    assert asked() == before


def _cleaned(client: lance_namespace.LanceNamespace) -> None:
    lance.dataset(namespace_client=client, table_id=[*NAMESPACE, "documents"]).cleanup_old_versions(older_than=timedelta(0), delete_unverified=True)


@pytest.mark.parametrize(
    ("door", "params"),
    [
        pytest.param("/api/documents", {"dataset": DATASET}, id="documents"),
        # The page's own load reads its descriptor at the versions its facts named: a 410 there is the page's note.
        pytest.param(f"/api/datasets/{DATASET}/descriptor", {}, id="descriptor"),
    ],
)
def test_a_version_cleanup_removed_is_refused_410_by_name_on_a_directory_catalog(tmp_path: Path, door: str, params: dict[str, str]) -> None:
    properties = {"root": str(tmp_path)}
    client = lance_namespace.connect("dir", properties)
    seed_dataset(client, NAMESPACE, pages_dataset())
    with TestClient(create_viewer_app(ViewerSettings.model_validate(lakehouse_dir(tmp_path)))) as viewer:
        old = _at(viewer.get(f"/api/datasets/{DATASET}").json())
        _written_again(client)
        # Another page of the same person read the latest since, so the facts this one opened at are no longer held.
        assert viewer.get(f"/api/datasets/{DATASET}", params={"latest": "true"}).status_code == 200
        _cleaned(client)
        gone = viewer.get(door, params={**params, "at": old})

    _assert_gone(gone, old)


@pytest.mark.parametrize(
    "door",
    [
        pytest.param("/api/documents", id="documents"),
        # A document's waveform opens its documents table at the version named before it asks `derive` anything.
        pytest.param(f"/api/datasets/{DATASET}/documents/peaks", id="peaks"),
    ],
)
def test_a_version_cleanup_removed_is_refused_410_by_name_on_a_lakehouse_that_manages_versions(tmp_path: Path, door: str) -> None:
    properties = {"root": str(tmp_path)}
    # Written beside the lakehouse, on its directory, as a pipeline's own writer; read through its doors.
    directory = lance_namespace.connect("dir", properties)
    seed_dataset(directory, NAMESPACE, pages_dataset())
    with stand_in_lakehouse(tmp_path) as lakehouse, TestClient(create_viewer_app(ViewerSettings.model_validate(lakehouse_rest(lakehouse.url)))) as viewer:
        old = _at(viewer.get(f"/api/datasets/{DATASET}").json())
        _written_again(directory)
        _cleaned(directory)
        gone = viewer.get(door, params={**_params(old), "key": OLD_DOCUMENTS[0]})

    _assert_gone(gone, old)


def _assert_gone(gone: httpx.Response, old: list[str]) -> None:
    assert gone.status_code == 410, gone.text
    version = int(next(v for v in old if v.startswith("documents@")).split("@")[1])
    problem = gone.json()
    assert (problem["type"], problem["table"], problem["version"]) == ("about:blank#version-gone", "documents", version)
    assert f"version {version}" in problem["detail"]


def test_a_steady_read_at_the_versions_a_page_opened_at_asks_the_lakehouse_only_to_prove_the_open_it_holds(tmp_path: Path) -> None:
    """The documents door opens one table: its held open is proved by one DescribeTable, as a read at the latest proves
    it, and the version it checked out of that open before is not asked of the catalog again (DescribeTableVersion)."""
    properties = {"root": str(tmp_path)}
    directory = lance_namespace.connect("dir", properties)
    seed_dataset(directory, NAMESPACE, pages_dataset())
    with stand_in_lakehouse(tmp_path) as lakehouse, TestClient(create_viewer_app(ViewerSettings.model_validate(lakehouse_rest(lakehouse.url)))) as viewer:
        old = _at(viewer.get(f"/api/datasets/{DATASET}").json())
        _written_again(directory)
        # The status bar's check moves the caller's facts to the latest, as the page's first check does.
        assert viewer.get(f"/api/datasets/{DATASET}/versions").status_code == 200

        def asked(at: list[str] | None) -> int:
            before = len(lakehouse.bearers)
            assert viewer.get("/api/documents", params=_params(at)).status_code == 200
            return len(lakehouse.bearers) - before

        asked(old)
        asked(None)
        pinned, latest = asked(old), asked(None)

    assert pinned == 1, (pinned, latest)
    assert pinned <= latest, (pinned, latest)


@pytest.mark.parametrize(
    "dropped",
    [
        pytest.param("chunks", id="a table the read opens"),
        pytest.param("letters", id="a table the dataset no longer lists"),
    ],
)
def test_a_table_gone_while_a_page_reads_it_at_a_version_is_refused_410_by_name(tmp_path: Path, dropped: str) -> None:
    properties = {"root": str(tmp_path)}
    client = lance_namespace.connect("dir", properties)
    seed_dataset(client, NAMESPACE, pages_dataset())
    with TestClient(create_viewer_app(ViewerSettings.model_validate(lakehouse_dir(tmp_path)))) as viewer:
        at = _at(viewer.get(f"/api/datasets/{DATASET}").json())
        if dropped == "letters":
            # A page that opened when the dataset held a table it holds no more names it still.
            at = [*at, f"letters@3@{COMMITTED}"]
        else:
            assert viewer.get("/api/doc-chunks", params={**_params(at), "key": OLD_DOCUMENTS[0]}).status_code == 200
            client.drop_table(DropTableRequest(id=[*NAMESPACE, dropped]))
        gone = viewer.get("/api/doc-chunks", params={**_params(at), "key": OLD_DOCUMENTS[0]})

    assert gone.status_code == 410, gone.text
    problem = gone.json()
    assert (problem["type"], problem["table"]) == ("about:blank#version-gone", dropped)


def test_a_table_dropped_from_a_source_that_names_no_identity_is_refused_410_by_name(tmp_path: Path) -> None:
    """A namespace source gives its tables no identity to prove an open held of one by: a table dropped is refused as the
    table's, not the version's."""
    properties = {"root": str(tmp_path)}
    client = lance_namespace.connect("dir", properties)
    seed_dataset(client, NAMESPACE, pages_dataset())
    dataset = "archive~wh$pages"
    settings = {"WORKBENCH_SOURCES": [{"kind": "namespace", "name": "archive", "impl": "dir", "properties": properties}]}
    with TestClient(create_viewer_app(ViewerSettings.model_validate(settings))) as viewer:
        old = _at(viewer.get(f"/api/datasets/{dataset}").json())
        assert viewer.get("/api/doc-chunks", params={"dataset": dataset, "key": OLD_DOCUMENTS[0], "at": old}).status_code == 200
        _written_again(client)
        new = _at(viewer.get(f"/api/datasets/{dataset}", params={"latest": "true"}).json())
        client.drop_table(DropTableRequest(id=[*NAMESPACE, "chunks"]))
        gone = viewer.get("/api/doc-chunks", params={"dataset": dataset, "key": OLD_DOCUMENTS[0], "at": new})

    assert gone.status_code == 410, gone.text
    problem = gone.json()
    assert (problem["type"], problem["table"]) == ("about:blank#version-gone", "chunks")
    assert "the table was dropped" in problem["detail"]


def _made_again(client: lance_namespace.LanceNamespace, namespace: list[str], versions: int) -> None:
    """Drop the pages table and make another under its name, of ``versions`` versions, each adding the page of a volume
    the corpus never had, stamped as its pipeline stamped the first."""
    stamped = lance.dataset(namespace_client=client, table_id=[*namespace, "chunks"]).schema.metadata
    row = _pages_table([_page_row(NEW, 0, page_image(TITLE, 0), (0.5, 0.5), 0)]).replace_schema_metadata(stamped)
    client.drop_table(DropTableRequest(id=[*namespace, "chunks"]))
    lance.write_dataset(row, namespace_client=client, table_id=[*namespace, "chunks"], mode="create", data_storage_version="2.2", enable_stable_row_ids=True)
    for _ in range(versions - 1):
        lance.write_dataset(row, lance.dataset(namespace_client=client, table_id=[*namespace, "chunks"]).uri, mode="append")


@pytest.mark.parametrize("versions", [pytest.param(1, id="fewer versions"), pytest.param(6, id="more versions")])
@pytest.mark.parametrize(
    ("source", "namespace"),
    [
        pytest.param("directory", NAMESPACE, id="directory, made again at another location"),
        # A catalog's root holds a table at `<name>.lance`, where an open held of the old one goes on answering from its caches.
        pytest.param("directory", [], id="directory, made again in place"),
        pytest.param("lakehouse", NAMESPACE, id="lakehouse"),
    ],
)
def test_a_table_made_again_under_its_name_is_never_read_for_the_one_a_page_opened(tmp_path: Path, source: str, namespace: list[str], versions: int) -> None:
    """The new table's own version of the same number is another table's: the page is told to read again, by the replica
    that held its open and by one that did not, and the check of newer versions tells the two apart."""
    properties = {"root": str(tmp_path)}
    client = lance_namespace.connect("dir", properties)
    seed_dataset(client, namespace, pages_dataset())
    dataset = f"archive~{'$'.join(namespace)}"

    def read(viewer: TestClient, door: str, facts: dict[str, Any]) -> httpx.Response:
        path, _, document = door.partition("?key=")
        return viewer.get(path, params={"dataset": dataset, "at": _at(facts), **({"key": document} if document else {})})

    pages, before = f"/api/doc-chunks?key={NEW['doc_id']}", f"/api/doc-chunks?key={OLD_DOCUMENTS[0]}"
    with stand_in_lakehouse(tmp_path) as lakehouse:
        declared = (
            {"kind": "sjobod", "name": "archive", "uri": lakehouse.url}
            if source == "lakehouse"
            else {"kind": "namespace", "name": "archive", "impl": "dir", "properties": properties}
        )
        settings = ViewerSettings.model_validate({"WORKBENCH_SOURCES": [declared]})
        with TestClient(create_viewer_app(settings)) as viewer:
            opened = viewer.get(f"/api/datasets/{dataset}").json()
            held = read(viewer, before, opened)
            _made_again(client, namespace, versions)
            with TestClient(create_viewer_app(settings)) as replica:
                elsewhere = read(replica, before, opened)
            gone = [read(viewer, door, opened) for door in (before, pages, "/api/topics", "/api/atlas/points")]
            checked = viewer.get(f"/api/datasets/{dataset}/versions").json()["tables"]["chunks"]
            latest = viewer.get(f"/api/datasets/{dataset}", params={"latest": "true"}).json()
            again = read(viewer, pages, latest)

    assert held.status_code == 200, held.text
    assert elsewhere.status_code == 410, elsewhere.text
    assert [answer.status_code for answer in gone] == [410, 410, 200, 410], [answer.text for answer in gone]
    was = opened["tables"]["chunks"]
    assert (gone[0].json()["table"], gone[0].json()["version"]) == ("chunks", was["version"])
    assert "made again" in gone[0].json()["detail"]
    assert (checked["version"], checked["committed_at"] == was["committed_at"]) == (versions, False)
    assert latest["tables"]["chunks"]["row_count"] == versions
    assert again.status_code == 200, again.text
