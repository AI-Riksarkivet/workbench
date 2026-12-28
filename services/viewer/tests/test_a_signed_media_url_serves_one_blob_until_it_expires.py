"""A signed media URL serves the one cell it was signed for, with Range. An altered or expired one is refused: that is
`services/derive/tests/test_a_link_derive_is_given_reads_one_cell_until_it_expires.py`, through the same door as `derive`
reads it.

The person asks the signing door for a batch of URLs; a media element fetches each with no token, and the viewer reads
the cell as its own identity, so a replica that never saw the person serves it. Driven through the real viewer app over
real tables on the ``dir`` catalog (and a REST catalog that answers per bearer, ``tests.vending_catalog``), the links
signed and verified by a real OpenBao's transit key (``tests.openbao``), which the viewer logs in to as its pod does.
"""

from __future__ import annotations

import json
import os
import shutil
from collections.abc import Callable, Iterator
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from pathlib import Path

import httpx
import lance
import pyarrow as pa
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from lance import blob_array, blob_field

from tests.media_catalog import lakehouse_dir, lakehouse_rest, write_table
from tests.openbao import WorkbenchStore
from tests.stand_in_lakehouse import stand_in_lakehouse
from tests.vending_catalog import KeyedStore, VendingCatalog, keyed_store, vend
from viewer.api import security
from viewer.api.v1.endpoints.signed_media import MAX_PLAIN_CELL_BYTES
from viewer.core.config import ViewerSettings, get_viewer_settings
from viewer.main import create_viewer_app
from viewer.services import signed_media
from workbench.governed.token_exchange import LakehouseCaller, ServiceToken
from workbench.lancekit.introspect import TableAt
from workbench.lancekit.registry import UNEXPIRING_OPEN_TTL_S


_DOCUMENTS = {"identity": {"key_fields": ["doc_id"]}, "document": {"table": "docs", "media_blob": "media", "mime": "mime"}}
#: Above blob v2's 64 KiB inline threshold, so the payload is a byte range in a packed sidecar.
_PAYLOADS = {"d1": bytes(range(256)) * 800, "d2": b"\x00\x01" * 70_000}
_JPEG = b"\xff\xd8\xff\xe0\x00\x10JFIF" + b"\x2a" * 300


def _docs() -> pa.Table:
    schema = pa.schema([pa.field("doc_id", pa.string()), blob_field("media"), pa.field("mime", pa.string())])
    return pa.table({"doc_id": list(_PAYLOADS), "media": blob_array(list(_PAYLOADS.values())), "mime": ["video/mp4", "audio/wav"]}, schema=schema)


def _app(root: Path, store: WorkbenchStore, catalog: dict[str, object] | None = None) -> FastAPI:
    settings = ViewerSettings.model_validate(
        {**(catalog or {**lakehouse_dir(str(root))}), **store.settings(root, "viewer"), "VIEWER_MEDIA_LINK_TRANSIT": store.transit}
    )
    app = create_viewer_app(settings)
    app.dependency_overrides[get_viewer_settings] = lambda: settings
    return app


def _sign(client: TestClient, items: list[dict[str, object]], dataset: str | None = "lake~wh$corpus") -> list[dict[str, object]]:
    answer = client.post("/api/signed-media", json={"dataset": dataset, "items": items})
    assert answer.status_code == 200, answer.text
    return answer.json()["urls"]


def _urls(client: TestClient) -> dict[str, str]:
    urls = _sign(client, [{"role": "media", "doc_id": doc} for doc in _PAYLOADS])
    return {doc: str(url["url"]) for doc, url in zip(_PAYLOADS, urls, strict=True)}


def test_a_signed_url_streams_its_blob_with_range(tmp_path: Path, secret_store: WorkbenchStore) -> None:
    write_table(tmp_path, ["wh", "corpus", "docs"], _docs(), descriptor=_DOCUMENTS)
    with TestClient(_app(tmp_path, secret_store)) as client:
        url = _urls(client)["d1"]
        ranged = client.get(url, headers={"Range": "bytes=100-399"})
        whole = client.get(url)

    assert ranged.status_code == 206, ranged.text
    assert ranged.content == _PAYLOADS["d1"][100:400]
    assert ranged.headers["content-range"] == f"bytes 100-399/{len(_PAYLOADS['d1'])}"
    assert (whole.status_code, whole.content, whole.headers["content-type"]) == (200, _PAYLOADS["d1"], "video/mp4")
    assert whole.headers["etag"] == ranged.headers["etag"]
    assert whole.headers["cache-control"].startswith("private, max-age=")
    assert whole.headers["cache-control"].endswith(", immutable")


@pytest.fixture
def on_a_store(tmp_path: Path, secret_store: WorkbenchStore) -> Iterator[tuple[KeyedStore, Callable[..., httpx.Response]]]:
    """A store that lists what it is asked, and a read of 1,000 bytes from a place in ``d1``'s media there, by one link: the
    document's, which states the media type its row does, or the cell's, which states none."""
    own_token = tmp_path / "token"
    own_token.write_text("viewer\n")
    described = {**_DOCUMENTS, "document": {**_DOCUMENTS["document"], "table": "chunks"}}
    with keyed_store({"KEY"}, _docs().replace_schema_metadata({"lance_media.descriptor": json.dumps(described)})) as (store, location):
        catalog = VendingCatalog(location, {"viewer": vend(store.url, "KEY")})
        app = _app(tmp_path, secret_store, lakehouse_rest(catalog.url))
        app.dependency_overrides[security._deps.lakehouse_caller] = lambda: LakehouseCaller(subject="keycloak~ada", token=lambda: "viewer")
        app.state.service_token = ServiceToken(path=own_token)
        try:
            with TestClient(app, raise_server_exceptions=False) as client:
                docs = client.get("/api/datasets/lake~wh$corpus").json()["tables"]["chunks"]
                cell = {"role": "cell", "table": "lake~wh$corpus$chunks", "column": "media", "row": 0}
                signed = _sign(client, [{"role": "media", "doc_id": "d1"}, {**cell, "version": f"{docs['version']}@{docs['committed_at']}"}])
                urls = dict(zip(("media", "cell"), (str(answer["url"]) for answer in signed), strict=True))
                yield store, lambda start, link="media": client.get(urls[link], headers={"Range": f"bytes={start}-{start + 999}"})
        finally:
            catalog.close()


@pytest.mark.parametrize("link", [pytest.param("media", id="a link stating its type"), pytest.param("cell", id="a link stating none")])
def test_a_second_range_of_a_cell_asks_the_store_for_its_bytes_alone(on_a_store: tuple[KeyedStore, Callable[..., httpx.Response]], link: str) -> None:
    store, ranged = on_a_store
    asked = []
    for start in (0, 100_000, 5_000):
        store.paths.clear()
        answer = ranged(start, link)
        assert (answer.status_code, answer.content) == (206, _PAYLOADS["d1"][start : start + 1000])
        asked.append([Path(path).suffix for path in store.paths])

    assert ".lance" in asked[0]
    assert asked[1:] == [[".blob"], [".blob"]]


def test_a_range_after_its_tables_open_was_replaced_opens_the_cell_again(
    on_a_store: tuple[KeyedStore, Callable[..., httpx.Response]], monkeypatch: pytest.MonkeyPatch
) -> None:
    store, ranged = on_a_store
    ranged(100)
    lapsed = signed_media.elapsed() + UNEXPIRING_OPEN_TTL_S + 1
    monkeypatch.setattr(signed_media, "elapsed", lambda: lapsed)
    store.paths.clear()
    answer = ranged(100)

    assert (answer.status_code, answer.content) == (206, _PAYLOADS["d1"][100:1100])
    assert ".lance" in [Path(path).suffix for path in store.paths]


def test_a_range_the_store_refuses_is_refused_before_a_byte_is_promised_and_the_next_opens_the_cell_again(
    on_a_store: tuple[KeyedStore, Callable[..., httpx.Response]], monkeypatch: pytest.MonkeyPatch
) -> None:
    store, ranged = on_a_store
    before = ranged(100)
    store.admitted.clear()
    refused = ranged(100)
    lapsed = signed_media.elapsed() + UNEXPIRING_OPEN_TTL_S + 1
    with monkeypatch.context() as later:
        later.setattr(signed_media, "elapsed", lambda: lapsed)
        unopened = ranged(100)
    store.admitted.add("KEY")
    store.paths.clear()
    after = ranged(100)

    # As a cell no range had opened is answered, never a 206 that ends short; and by who refused, not that nothing is there.
    assert [(answer.status_code, answer.json()["type"]) for answer in (refused, unopened)] == [(502, "about:blank#store-refused")] * 2
    assert (before.status_code, after.status_code) == (206, 206)
    assert before.content == after.content == _PAYLOADS["d1"][100:1100]
    assert ".lance" in {Path(path).suffix for path in store.paths}


def test_a_replica_that_never_saw_the_person_serves_the_url_as_itself(tmp_path: Path, secret_store: WorkbenchStore, monkeypatch: pytest.MonkeyPatch) -> None:
    descriptor = {**_DOCUMENTS, "document": {**_DOCUMENTS["document"], "table": "chunks"}}
    location = write_table(tmp_path, ["wh", "corpus", "chunks"], _docs(), descriptor=descriptor).uri
    written = TableAt.of(lance.dataset(location)).written
    catalog = VendingCatalog(location, {"person-token": {}, "service-token": {}})
    # The other replica's pod token, as its projection mounts it: the viewer's own identity, and no person's.
    own_token = tmp_path / "identity" / "token"
    own_token.parent.mkdir()
    own_token.write_text("service-token\n")
    signer, other_replica = (_app(tmp_path, secret_store, lakehouse_rest(catalog.url)) for _ in range(2))
    signer.state.service_token = ServiceToken(path=own_token)
    signer.dependency_overrides[security._deps.lakehouse_caller] = lambda: LakehouseCaller(subject="keycloak~ada", token=lambda: "person-token")
    other_replica.state.service_token = ServiceToken(path=own_token)
    try:
        with TestClient(signer) as client:
            url = str(_sign(client, [{"role": "media", "doc_id": "d1"}])[0]["url"])
            # The lakehouse lets the viewer read it no more, where the person still may, and says so as it signs.
            catalog.answers["service-token"] = "refuse"
            lapsed = signed_media.elapsed() + UNEXPIRING_OPEN_TTL_S + 1
            with monkeypatch.context() as later:
                later.setattr(signed_media, "elapsed", lambda: lapsed)
                [refused] = _sign(client, [{"role": "media", "doc_id": "d1"}])
                # A lakehouse that does not answer is asked once a batch, whoever the open is made as.
                items: list[dict[str, object]] = [{"role": "media", "doc_id": doc} for doc in ("d1", "d2")] * 2
                cells: list[dict[str, object]] = [{"role": "cell", "table": "lake~wh$corpus$chunks", "column": "media", "row": 0, "version": written}] * 4
                catalog.answers["service-token"] = "fail"
                before = len(catalog.calls)
                unanswered = _sign(client, items)
                asked_as_itself = [bearer for _op, bearer, _trace in catalog.calls[before:]].count("Bearer service-token")
                catalog.answers["person-token"] = "fail"
                before = len(catalog.calls)
                unopened = _sign(client, cells)
                asked_as_the_person = len(catalog.calls) - before
                catalog.answers["person-token"] = {}
            catalog.answers["service-token"] = {}
        signed_calls = len(catalog.calls)
        with TestClient(other_replica) as client:
            served = client.get(url)
    finally:
        catalog.close()

    assert (served.status_code, served.content) == (200, _PAYLOADS["d1"]), served.text
    assert (refused["url"], "You may read the table chunks, but the workbench may not" in str(refused["detail"])) == (None, True)
    assert [url["url"] for url in (*unanswered, *unopened)] == [None] * 8
    assert (asked_as_itself, asked_as_the_person) == (1, 1), unanswered
    assert {bearer for _op, bearer, _trace in catalog.calls[signed_calls:]} == {"Bearer service-token"}


@pytest.mark.parametrize(
    "fields",
    [pytest.param(["doc_id", "group_id", "chunk_id"], id="three-fields"), pytest.param(["doc_id", "chunk_id"], id="two-fields")],
)
def test_an_items_frame_is_served_by_a_signed_url_however_many_fields_its_key_has(tmp_path: Path, secret_store: WorkbenchStore, fields: list[str]) -> None:
    descriptor = {"identity": {"key_fields": fields}, "capabilities": {"frames": "frames.frame"}}
    keys = {"group_id": [0, 0], "chunk_id": [1, 1]}
    schema = pa.schema([("doc_id", pa.string()), *((f, pa.int64()) for f in fields[1:]), ("frame_idx", pa.int64()), blob_field("frame")])
    frames = pa.table({"doc_id": ["d1", "d1"], **{f: keys[f] for f in fields[1:]}, "frame_idx": [0, 1], "frame": blob_array([b"first", _JPEG])}, schema=schema)
    write_table(tmp_path, ["wh", "corpus", "frames"], frames, descriptor=descriptor)
    named = [str(keys[f][0]) for f in fields[1:]]

    with TestClient(_app(tmp_path, secret_store)) as client:
        [signed] = _sign(client, [{"role": "frame", "doc_id": "d1", "keys": named, "frame_idx": 1}])
        served = client.get(str(signed["url"]))

    assert (served.status_code, served.content, served.headers["content-type"]) == (200, _JPEG, "image/jpeg")


@pytest.mark.parametrize(
    ("described", "role", "refused"),
    [
        pytest.param({}, "frame", None, id="undeclared-frame"),
        pytest.param({"kind": "image"}, "frame", None, id="image-frame"),
        pytest.param({"kind": "image"}, "thumbnail", None, id="image-thumbnail"),
        pytest.param({"kind": "video"}, "frame", "frame not extracted yet", id="film-frame"),
        pytest.param({"kind": "video"}, "thumbnail", "the dataset declares no thumbnails", id="film-thumbnail"),
        pytest.param({"time": {"start": "began", "end": "ended"}}, "frame", "frame not extracted yet", id="film-whose-times-are-gone"),
    ],
)
def test_a_still_picture_whose_dataset_declares_no_frames_is_its_own_frame_and_thumbnail(
    tmp_path: Path, secret_store: WorkbenchStore, described: dict[str, object], role: str, refused: str | None
) -> None:
    schema = pa.schema([("scan", pa.string()), blob_field("image"), ("mime", pa.string())])
    scans = pa.table({"scan": ["s1", "s2"], "image": blob_array([b"other", _JPEG]), "mime": ["image/png", "image/webp"]}, schema=schema)
    document = {"table": "scans", "media_blob": "image", "mime": "mime", "kind": described.get("kind")}
    timed = {"search": {"row_table": "scans"}, "time": described["time"]} if "time" in described else {}
    write_table(tmp_path, ["wh", "corpus", "scans"], scans, descriptor={"identity": {"key_fields": ["scan"]}, "document": document, **timed})

    with TestClient(_app(tmp_path, secret_store)) as client:
        [signed] = _sign(client, [{"role": role, "doc_id": "s2"}])
        served = client.get(str(signed["url"])) if signed["url"] else None

    assert signed["detail"] == refused
    assert (served and (served.content, served.headers["content-type"])) == (None if refused else (_JPEG, "image/webp"))


@pytest.mark.parametrize("stored", [pytest.param(pa.field("thumb", pa.binary()), id="inline bytes"), pytest.param(blob_field("thumb"), id="a blob column")])
def test_a_frames_thumbnail_is_served_where_its_row_holds_one_and_the_frame_where_it_does_not(
    tmp_path: Path, secret_store: WorkbenchStore, stored: pa.Field
) -> None:
    small = pa.schema([("thumb_mime", pa.string()), stored])
    thumbs = [b"RIFF small", None, b""]
    schema = pa.schema([("doc_id", pa.string()), ("chunk_id", pa.int64()), ("frame_idx", pa.int64()), *small, blob_field("frame"), ("frame_mime", pa.string())])
    pages = pa.table(
        {
            "doc_id": ["d1"] * 3,
            "chunk_id": [0, 1, 2],
            "frame_idx": [0] * 3,
            "thumb_mime": ["image/webp", None, None],
            "thumb": thumbs if stored.type == pa.binary() else blob_array(thumbs),
            "frame": blob_array([_JPEG] * 3),
            "frame_mime": ["image/png"] * 3,
        },
        schema=schema,
    )
    capable = {"identity": {"key_fields": ["doc_id", "chunk_id"]}, "capabilities": {"frames": "pages.frame"}}
    declaring = {**capable, "frames": {"thumbnail": "thumb", "thumbnail_mime": "thumb_mime"}}
    write_table(tmp_path, ["wh", "corpus", "pages"], pages, descriptor=declaring)
    write_table(tmp_path, ["wh", "undeclared", "pages"], pages, descriptor=capable)

    with TestClient(_app(tmp_path, secret_store)) as client:
        asked: list[dict[str, object]] = [{"role": "frame_thumbnail", "doc_id": "d1", "keys": [str(page)]} for page in range(3)]
        signed = _sign(client, [*asked, {"role": "frame", "doc_id": "d1", "keys": ["0"]}])
        served = [client.get(str(url["url"])) for url in signed]
        undeclared, frame = _sign(client, [asked[0], {**asked[0], "role": "frame"}], "lake~wh$undeclared")
        typed = client.get(str(frame["url"])).headers["content-type"]

    assert [(answer.status_code, answer.headers["content-type"], answer.content) for answer in served] == [
        (200, "image/webp", b"RIFF small"),
        (200, "image/png", _JPEG),
        (200, "image/png", _JPEG),
        (200, "image/png", _JPEG),
    ]
    assert (undeclared["url"], undeclared["detail"]) == (None, "the dataset declares no frame thumbnails")
    # The thumbnail's media type, first in the table, is not taken for the frame's.
    assert typed == "image/png"


@pytest.mark.parametrize("stored", [pytest.param("text/html", id="html"), pytest.param("image/svg+xml", id="svg")])
def test_a_type_a_browser_would_run_is_served_as_an_inert_attachment(tmp_path: Path, secret_store: WorkbenchStore, stored: str) -> None:
    schema = pa.schema([pa.field("doc_id", pa.string()), blob_field("media"), pa.field("mime", pa.string())])
    script = b"<svg xmlns='http://www.w3.org/2000/svg' onload='alert(document.cookie)'/><script>alert(1)</script>"
    write_table(
        tmp_path, ["wh", "corpus", "docs"], pa.table({"doc_id": ["d1"], "media": blob_array([script]), "mime": [stored]}, schema=schema), descriptor=_DOCUMENTS
    )

    with TestClient(_app(tmp_path, secret_store)) as client:
        url = str(_sign(client, [{"role": "media", "doc_id": "d1"}])[0]["url"])
        served = client.get(url)
        revalidated = client.get(url, headers={"If-None-Match": served.headers["etag"]})

    assert (served.status_code, served.headers["content-type"], served.headers["content-disposition"]) == (200, "application/octet-stream", "attachment")
    for answer in (served, revalidated):
        assert answer.headers["x-content-type-options"] == "nosniff"
        assert answer.headers["content-security-policy"] == "sandbox; default-src 'none'"


def test_a_plain_binary_cell_is_served_named_by_its_bytes_unless_too_large_to_read_whole(tmp_path: Path, secret_store: WorkbenchStore) -> None:
    """Lance reads a plain binary cell only whole, so the signing reads none (it checks the row is there), and the serve,
    which has to read it, serves none past the cap."""
    payloads = pa.array([_JPEG, _JPEG + b"\x00" * MAX_PLAIN_CELL_BYTES], pa.large_binary())
    pages = write_table(tmp_path, ["wh", "scans", "pages"], pa.table({"payload": payloads}))
    cells: list[dict[str, object]] = [
        {"role": "cell", "table": "lake~wh$scans$pages", "column": "payload", "row": row, "version": TableAt.of(pages).written} for row in (0, 1, 9)
    ]

    with TestClient(_app(tmp_path, secret_store)) as client:
        small, large, absent = _sign(client, cells, dataset=None)
        served, refused = (client.get(str(signed["url"])) for signed in (small, large))

    assert (served.status_code, served.content, served.headers["content-type"]) == (200, _JPEG, "image/jpeg")
    assert (refused.status_code, refused.json()["detail"]) == (404, f"this payload is plain binary over {MAX_PLAIN_CELL_BYTES} bytes, too large to serve whole")
    assert absent["detail"] == "row 9 of 'lake~wh$scans$pages' holds no 'payload' payload"


def test_twenty_pictures_in_a_plain_binary_column_are_all_served_when_asked_for_at_once(tmp_path: Path, secret_store: WorkbenchStore) -> None:
    pictures = [_JPEG + os.urandom(2 * 1024 * 1024) for _ in range(20)]
    app = _app(tmp_path, secret_store)
    table = write_table(tmp_path, ["wh", "scans", "photos"], pa.table({"payload": pa.array(pictures, pa.large_binary())}))
    at = {"role": "cell", "table": "lake~wh$scans$photos", "column": "payload", "version": TableAt.of(table).written}
    with TestClient(app) as client, ThreadPoolExecutor(len(pictures)) as readers:
        urls = [signed["url"] for signed in _sign(client, [{**at, "row": row} for row in range(len(pictures))], dataset=None)]
        answers = list(readers.map(client.get, urls))

    assert [answer.status_code for answer in answers] == [200] * len(pictures)
    assert [answer.content for answer in answers] == pictures


@pytest.mark.parametrize(
    ("binding", "media", "thumbnail"),
    [
        pytest.param({"mime": "image/png", "kind": "video"}, "application/octet-stream", "the dataset declares no thumbnails", id="mime-names-a-type"),
        pytest.param(
            {"mime": "mime", "thumbnail": "thumb"},
            "video/mp4",
            "the thumbnail, the column thumb, is not in docs",
            id="thumbnail-names-no-column",
        ),
        pytest.param({"mime": "mime", "thumbnail": "media", "thumbnail_mime": "thumb_mime"}, "video/mp4", "image/jpeg", id="thumbnail-mime-names-no-column"),
    ],
)
def test_a_document_binding_naming_no_column_costs_what_it_names_alone(
    tmp_path: Path, secret_store: WorkbenchStore, binding: dict[str, str], media: str, thumbnail: str
) -> None:
    """Each of `document.mime`, `thumbnail` and `thumbnail_mime` names a column of the documents table: where one names none,
    the media is still linked, a type nobody states is the default one, and a thumbnail there is no column of says why."""
    descriptor = {**_DOCUMENTS, "document": {"table": "docs", "media_blob": "media", **binding}}
    write_table(tmp_path, ["wh", "corpus", "docs"], _docs(), descriptor=descriptor)

    with TestClient(_app(tmp_path, secret_store)) as client:
        links = _sign(client, [{"role": role, "doc_id": "d1"} for role in ("media", "thumbnail")])
        served = [client.get(str(link["url"])).headers["content-type"] if link["url"] else link["detail"] for link in links]

    assert served == [media, thumbnail]


def test_a_link_signed_with_the_previous_key_version_serves_until_that_version_is_retired(
    tmp_path: Path, secret_store: WorkbenchStore, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The store's operator rotates the key: new links name the new version, a link signed before still serves; once the
    operator retires the old version, that link is refused when the viewer next reads the key's versions, and the new
    one serves on, with no restart of the viewer."""
    write_table(tmp_path, ["wh", "corpus", "docs"], _docs(), descriptor=_DOCUMENTS)
    with TestClient(_app(tmp_path, secret_store)) as before:
        old = _urls(before)["d1"]
    secret_store.rotate("media-links")
    with TestClient(_app(tmp_path, secret_store)) as client:
        new = _urls(client)["d1"]
        rotated = client.get(old)
        secret_store.retire("media-links", below=2)
        later = signed_media.now() + signed_media.KEYS_MAX_AGE_SECONDS
        monkeypatch.setattr(signed_media, "now", lambda: later)
        retired = client.get(old)
        current = client.get(new)

    assert (old.split(".")[1], new.split(".")[1]) == ("1", "2")
    assert (rotated.status_code, rotated.content) == (200, _PAYLOADS["d1"]), rotated.text
    assert retired.status_code == 403, retired.text
    assert (current.status_code, current.content) == (200, _PAYLOADS["d1"]), current.text


def test_a_link_signed_at_the_versions_its_page_reads_serves_the_cell_of_that_version(tmp_path: Path, secret_store: WorkbenchStore) -> None:
    location = write_table(tmp_path, ["wh", "corpus", "docs"], _docs(), descriptor=_DOCUMENTS).uri
    with TestClient(_app(tmp_path, secret_store)) as client:
        docs = client.get("/api/datasets/lake~wh$corpus").json()["tables"]["docs"]
        stamped = _docs().schema.with_metadata(lance.dataset(location).schema.metadata)
        rewritten = pa.table({"doc_id": ["d1"], "media": blob_array([b"\x07" * 70_000]), "mime": ["video/mp4"]}, schema=stamped)
        lance.write_dataset(rewritten, location, mode="overwrite")
        at_open = client.post(
            "/api/signed-media",
            params={"at": f"docs@{docs['version']}@{docs['committed_at']}"},
            json={"dataset": "lake~wh$corpus", "items": [{"role": "media", "doc_id": "d1"}]},
        )
        latest = _sign(client, [{"role": "media", "doc_id": "d1"}])

        assert at_open.status_code == 200, at_open.text
        assert client.get(str(at_open.json()["urls"][0]["url"])).content == _PAYLOADS["d1"]
        assert client.get(str(latest[0]["url"])).content == b"\x07" * 70_000


def test_a_link_to_a_version_cleanup_removed_on_a_lakehouse_that_manages_versions_is_refused_410_by_name(tmp_path: Path, secret_store: WorkbenchStore) -> None:
    written = write_table(tmp_path, ["wh", "corpus", "docs"], _docs(), descriptor=_DOCUMENTS)
    location, signed_at = written.uri, int(written.version)
    own_token = tmp_path / "identity" / "token"
    own_token.parent.mkdir()
    own_token.write_text("service-token\n")
    with stand_in_lakehouse(tmp_path) as lakehouse:
        app = _app(tmp_path, secret_store, lakehouse_rest(lakehouse.url))
        app.state.service_token = ServiceToken(path=own_token)
        with TestClient(app) as client:
            url = str(_sign(client, [{"role": "media", "doc_id": "d1"}])[0]["url"])
            lance.write_dataset(_docs(), location, mode="append")
            lance.dataset(location).cleanup_old_versions(older_than=timedelta(0), delete_unverified=True)
            gone = client.get(url)

    assert gone.status_code == 410, gone.text
    problem = gone.json()
    assert (problem["type"], problem["table"], problem["version"]) == ("about:blank#version-gone", "docs", signed_at)


def test_a_link_to_a_table_made_again_since_serves_nothing_of_the_new_one(tmp_path: Path, secret_store: WorkbenchStore) -> None:
    location = write_table(tmp_path, ["wh", "corpus", "docs"], _docs(), descriptor=_DOCUMENTS).uri
    with TestClient(_app(tmp_path, secret_store)) as client:
        url = str(_sign(client, [{"role": "media", "doc_id": "d1"}])[0]["url"])
        shutil.rmtree(location.removeprefix("file://"))
        remade = pa.table({"doc_id": ["d1"], "media": blob_array([b"\x07" * 70_000]), "mime": ["video/mp4"]}, schema=_docs().schema)
        lance.write_dataset(remade, location, data_storage_version="2.2", enable_stable_row_ids=True)
        gone = client.get(url)

    assert gone.status_code == 410, gone.text
    assert (gone.json()["type"], gone.json()["table"]) == ("about:blank#version-gone", "docs")
