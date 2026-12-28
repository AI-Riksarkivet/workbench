"""A described hit names its row by its key, and `GET /api/row` answers that row whole, as a plain table's row door does.

Driven through the real viewer app over HTTP on the demo page corpus (`scripts/seed_demo_corpus.py`'s ``pages``), real
Lance tables whose key is a text and two integers: the row the key names is the very answer the plain door gives for its
row id (every column with its Arrow type, its cells bounded alike, its picture named by its bytes); a key that names no
row but a document names that document's; an item is named by its document first, whatever the place of the document's
column in its key, or beside it; and a key that cannot name a row is refused, each for its own reason. A key is read as
its columns' own types at every door that takes one, so a document may be named by a number or by any text, a slash in it
included, and a part by a text.
"""

from __future__ import annotations

from collections.abc import Iterator
from pathlib import Path
from typing import Any

import lance_namespace
import pyarrow as pa
import pytest
from fastapi.testclient import TestClient
from lance import blob_array, blob_field

from scripts.seed_demo_corpus import DOCUMENTS, pages_dataset, seed_dataset
from tests.arrow_answer import decoded, meta, read_table
from tests.media_catalog import lake, lakehouse_dir, write_table
from tests.openbao import WorkbenchStore
from viewer.core.config import ViewerSettings
from viewer.main import create_viewer_app


DATASET = lake("wh$pages")
DOC = DOCUMENTS[0]["doc_id"]


@pytest.fixture(scope="module")
def client(tmp_path_factory: pytest.TempPathFactory) -> Iterator[TestClient]:
    root = tmp_path_factory.mktemp("catalog")
    properties = {"root": str(root)}
    seed_dataset(lance_namespace.connect("dir", properties), ["wh", "pages"], pages_dataset())
    with TestClient(create_viewer_app(ViewerSettings.model_validate(lakehouse_dir(root)))) as viewer:
        yield viewer


def _row(client: TestClient, key: list[str], **params: Any) -> Any:
    return client.get("/api/row", params={"dataset": DATASET, "key": key, **params})


def test_a_hits_key_answers_what_the_plain_row_door_answers_for_its_row(client: TestClient) -> None:
    hit = _row(client, [DOC, "1", "1"])

    assert hit.status_code == 200, hit.text
    row = read_table(hit)
    page = meta(row, "page")
    assert (page["table"], row.column("text").to_pylist()) == ("chunks", [DOCUMENTS[0]["pages"][1]])
    assert meta(row, "media") == {"image": "image/png"}
    plain = client.get(
        f"/api/datasets/{DATASET}/tables/chunks/rows/{row.column('_rowid')[0].as_py()}",
        params={"version": f"{page['version']}@{page['committed_at']}"},
    )
    assert decoded(hit.content) == decoded(plain.content)


def test_a_selections_rows_come_in_the_order_asked_and_a_row_asked_twice_comes_once(client: TestClient) -> None:
    table = read_table(client.get(f"/api/datasets/{DATASET}/tables/chunks/rows", params={"limit": 6}))
    ids, texts = table.column("_rowid").to_pylist(), table.column("text").to_pylist()

    picked = read_table(client.post("/api/atlas/chunks", params={"dataset": DATASET}, json={"rowids": [ids[n] for n in (5, 2, 5, 0, 2)]}))

    assert picked.column("text").to_pylist() == [texts[n] for n in (5, 2, 0)]


def test_a_key_that_names_no_row_but_a_document_answers_the_documents_row(client: TestClient) -> None:
    row = read_table(_row(client, [DOC, "999", "0"]))

    assert (meta(row, "page")["table"], row.column("title").to_pylist()) == ("documents", [DOCUMENTS[0]["title"]])


@pytest.mark.parametrize(
    ("identity", "key"),
    [
        pytest.param({"key_fields": ["letter"], "doc_key": "volume"}, {"volume": "v2", "letter": "a"}, id="the-document-beside-its-key"),
        pytest.param({"key_fields": ["letter", "volume"], "doc_key": "volume"}, {"volume": "v2", "letter": "a"}, id="the-document-last-in-its-key"),
        pytest.param({"key_fields": ["register"]}, {"register": "Ada's, no 2/1712"}, id="a-text-of-spaces-a-quote-and-a-slash"),
    ],
)
def test_an_item_is_named_by_its_document_first_and_by_the_texts_of_its_key(tmp_path: Path, identity: dict[str, Any], key: dict[str, str]) -> None:
    letters = {"volume": ["v1", "v2"], "letter": ["b", "a"], "register": ["Bo, no 1/1712", "Ada's, no 2/1712"], "text": ["Ada sails.", "Ada and Bo."]}
    write_table(tmp_path, ["wh", "letters", "letters"], pa.table(letters), descriptor={"identity": identity, "search": {"row_table": "letters"}})
    asked = {"dataset": lake("wh$letters")}
    doc_id, *rest = key.values()
    # A task sent before the dataset was described so names no row of it, and takes no other's row away.
    wanted = [{"doc_id": doc_id, "keys": rest}, {"doc_id": doc_id, "keys": [*rest, "0"]}]

    with TestClient(create_viewer_app(ViewerSettings.model_validate(lakehouse_dir(tmp_path)))) as client:
        listed = read_table(client.get("/api/rows", params=asked))
        row = read_table(client.get("/api/row", params={**asked, "key": list(key.values())}))
        by_key = read_table(client.post("/api/atlas/chunks/by-key", params=asked, json={"keys": wanted}))

    assert row.column("text").to_pylist() == ["Ada and Bo."]
    assert meta(by_key, "key_fields") == list(key)
    for rows in (listed.slice(1), by_key):
        assert [{field: item[field] for field in key} for item in rows.to_pylist()] == [key]


def test_two_searches_of_one_table_each_name_themselves_on_the_rows_they_list(tmp_path: Path) -> None:
    searches = [{"name": name, "row_table": "letters"} for name in ("lines", "titles")]
    described = {"identity": {"key_fields": ["n"]}, "searches": searches, "display": {"body": "text"}}
    write_table(tmp_path, ["wh", "letters", "letters"], pa.table({"n": ["1"], "text": ["salt"]}), descriptor=described)
    with TestClient(create_viewer_app(ViewerSettings.model_validate(lakehouse_dir(tmp_path)))) as client:
        listed = [client.get("/api/rows", params={"dataset": lake("wh$letters"), "table": name}) for name in ("lines", "titles")]

    assert [read_table(answer).column("_table").to_pylist() for answer in listed] == [["lines"], ["titles"]]
    assert listed[0].headers["etag"] != listed[1].headers["etag"]


def test_an_items_row_is_read_from_the_table_the_item_records_and_from_no_table_its_searches_do_not_list(tmp_path: Path) -> None:
    searches = [{"name": name, "row_table": name} for name in ("letters", "replies")]
    described = {"identity": {"key_fields": ["n"]}, "searches": searches, "display": {"body": "text"}}
    write_table(tmp_path, ["wh", "letters", "letters"], pa.table({"n": [1, 2], "text": ["Ada sails.", "Bo waits."]}), descriptor=described)
    write_table(tmp_path, ["wh", "letters", "replies"], pa.table({"n": [2, 3], "text": ["Come home.", "Not yet."]}))
    write_table(tmp_path, ["wh", "letters", "drafts"], pa.table({"n": [3], "text": ["Never sent."]}))

    with TestClient(create_viewer_app(ViewerSettings.model_validate(lakehouse_dir(tmp_path)))) as client:

        def by_key(table: str | None) -> Any:
            keys = [{"doc_id": n, "keys": []} for n in ("2", "3")]
            named = {} if table is None else {"table": f"{lake('wh$letters')}${table}"}
            return client.post("/api/atlas/chunks/by-key", params={"dataset": lake("wh$letters")}, json={"keys": keys, **named})

        read = {table: sorted(read_table(by_key(table)).select(["text", "_table"]).to_pylist(), key=str) for table in (None, "letters", "replies")}
        unlisted = by_key("drafts")

    assert read == {
        None: [{"text": "Bo waits.", "_table": "letters"}],
        "letters": [{"text": "Bo waits.", "_table": "letters"}],
        "replies": [{"text": "Come home.", "_table": "replies"}, {"text": "Not yet.", "_table": "replies"}],
    }
    assert (unlisted.status_code, "drafts" in unlisted.json()["detail"]) == (404, True), unlisted.text


@pytest.mark.parametrize(
    ("key", "params", "status", "why"),
    [
        pytest.param(["ffffffffffffffff", "0", "0"], {}, 404, "holds no row by the key", id="nothing by that key"),
        pytest.param(["' OR ''='", "0", "0"], {}, 404, "holds no row by the key", id="a text that is SQL"),
        pytest.param([DOC], {}, 422, "doc_id, speech_id, chunk_id", id="a part missing"),
        pytest.param([DOC, "one", "0"], {}, 422, "speech_id", id="text for an integer"),
        pytest.param([DOC, "0", "0"], {"table": "lines"}, 404, "'lines'", id="a search it does not declare"),
    ],
)
def test_a_key_that_cannot_name_a_row_is_refused_with_why(client: TestClient, key: list[str], params: dict[str, str], status: int, why: str) -> None:
    refused = _row(client, key, **params)

    assert refused.status_code == status, refused.text
    assert why in refused.json()["detail"]


#: Films, and their parts, frames and speakers' turns.
_FILMS_DESCRIBED: dict[str, Any] = {
    "identity": {"key_fields": ["film no", "part"], "doc_key": "film no"},
    "document": {"table": "films", "media_blob": "film", "thumbnail": "still"},
    "search": {"row_table": "parts"},
    "time": {"start": "start", "end": "end"},
    "display": {"title": ["title"], "body": "text"},
    "capabilities": {"frames": "frames.frame", "alignments": "parts.words", "diarization": "turns"},
}


@pytest.mark.parametrize(
    ("films", "unknown", "refused"),
    [
        # Numbered by hashes, the second past what 32 bits hold.
        pytest.param([7, 2**61 + 1], "seven", (422, "film no is an integer, not 'seven'"), id="a number"),
        # What an address's path cannot carry, or reads as its own.
        pytest.param(["reel 1/1912", "reel 2/1912, 50%?a=b&c"], "reel 2", (404, "no document by that key"), id="a text with a slash"),
    ],
)
def test_a_document_is_found_by_its_key_at_every_door_that_takes_it(
    tmp_path: Path, secret_store: WorkbenchStore, films: list[int] | list[str], unknown: str, refused: tuple[int, str]
) -> None:
    film, numbered = films[1], pa.array(films).type
    blobs = pa.schema([pa.field("film no", numbered), pa.field("title", pa.string()), blob_field("film"), blob_field("still")])
    # A part is called by a name held in a dictionary, as a column of few values is written.
    names = pa.array(["reel b", "reel a"]).dictionary_encode()
    words = '[{"start": 0, "end": 1, "words": [{"text": "salt"}]}]'
    parts = pa.table({"film no": [film] * 2, "part": names, "start": [1.0, 1.0], "end": [2.0, 2.0], "text": ["salt", "iron"], "words": [words] * 2})
    frame = pa.schema([("film no", numbered), ("part", pa.string()), ("frame_idx", pa.int64()), blob_field("frame")])
    held = {"film no": films, "title": ["Quay", "Harbour"], "film": blob_array([b"other", b"film"]), "still": blob_array([b"other", b"still"])}
    tables = {
        "films": pa.table(held, schema=blobs),
        "parts": parts,
        "frames": pa.table({"film no": [film], "part": ["reel a"], "frame_idx": [0], "frame": blob_array([b"frame"])}, schema=frame),
        "turns": pa.table({"doc_id": [film], "turn_id": [0], "speaker_label": ["A"], "start": [0.0], "end": [2.0]}),
    }
    for name, table in tables.items():
        write_table(tmp_path, ["wh", "films", name], table, descriptor=_FILMS_DESCRIBED if name == "parts" else None)
    dataset = {"dataset": lake("wh$films")}
    asked = {**dataset, "key": str(film)}
    items = [{"role": role, "doc_id": str(film)} for role in ("media", "thumbnail")] + [{"role": "frame", "doc_id": str(film), "keys": ["reel a"]}]

    with TestClient(create_viewer_app(ViewerSettings.model_validate({**lakehouse_dir(tmp_path), **secret_store.viewer(tmp_path)}))) as client:
        document = client.get("/api/document", params=asked)
        [chunk] = read_table(client.get("/api/doc-chunks", params=asked)).to_pylist()
        listed = client.get(f"/api/doc-chunks/{chunk['id']}", params={**dataset, **{name: chunk[name] for name in ("fragment", "start", "end")}})
        signed = [client.get(str(item["url"])).content for item in client.post("/api/signed-media", json={**dataset, "items": items}).json()["urls"]]
        turns = read_table(client.get("/api/diarization", params=asked))
        row = read_table(client.get("/api/row", params={**dataset, "key": [str(film), "reel a"]}))
        no_document = client.get("/api/document", params={**dataset, "key": unknown})

    assert read_table(document).column("title").to_pylist() == ["Harbour"]
    # Of one start, in the order of their names.
    assert read_table(listed).column("part").to_pylist() == ["reel a", "reel b"]
    assert signed == [b"film", b"still", b"frame"]
    assert (turns.column("speaker_label").to_pylist(), row.column("text").to_pylist()) == (["A"], ["iron"])
    assert (no_document.status_code, no_document.json()["detail"]) == refused


@pytest.mark.parametrize(
    ("kind", "in_the_rows"),
    [
        (pa.large_string(), None),
        (pa.dictionary(pa.int32(), pa.string()), None),
        (pa.uint32(), None),
        (pa.uint32(), pa.string()),
        (pa.int64(), pa.large_string()),
    ],
    ids=str,
)
def test_an_items_title_and_caption_are_its_documents_however_their_tables_keep_the_key(
    tmp_path: Path, kind: pa.DataType, in_the_rows: pa.DataType | None
) -> None:
    letters = [7, 8] if pa.types.is_integer(kind) else ["Ada's", "Bo's"]
    keys = pa.array(letters).cast(pa.uint32()) if pa.types.is_integer(kind) else pa.array(letters)
    keys = keys.dictionary_encode() if pa.types.is_dictionary(kind) else keys.cast(kind)
    scans = pa.table({"letter": keys, "scan": blob_array([b"1", b"2"])}, schema=pa.schema([pa.field("letter", kind), blob_field("scan")]))
    held = {
        "letters": scans.append_column("title", pa.array(["To the mayor", "To the bailiff"])),
        "lines": pa.table({"letter": pa.array(letters).cast(in_the_rows) if in_the_rows else letters, "line": [0, 0], "text": ["Honoured sir", "Good man"]}),
        "pages": pa.table({"letter": keys, "line": [0, 0], "frame_idx": [0, 0], "caption": ["a seal", "a stamp"]}),
    }
    described = {
        "identity": {"key_fields": ["letter", "line"]},
        "document": {"table": "letters", "media_blob": "scan"},
        "display": {"title": ["title"]},
        "search": {"row_table": "lines"},
        "capabilities": {"captions": "pages.caption"},
    }
    for name, table in held.items():
        write_table(tmp_path, ["wh", "letters", name], table, descriptor=described if name == "lines" else None)

    with TestClient(create_viewer_app(ViewerSettings.model_validate(lakehouse_dir(tmp_path)))) as client:
        wanted = [{"doc_id": str(letters[1]), "keys": ["0"]}]
        rows = read_table(client.post("/api/atlas/chunks/by-key", params={"dataset": lake("wh$letters")}, json={"keys": wanted}))

    assert [(row["title"], row["caption"]) for row in rows.to_pylist()] == [("To the bailiff", "a stamp")]
