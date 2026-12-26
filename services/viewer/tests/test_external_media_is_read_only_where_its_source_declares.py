"""A blob that names media outside its table is read only where its source declares, moved as declared, or said absent;
and a table that stores its data under a base outside its source is not read at all.

A pipeline that leaves its media in place writes each row's blob as the file's URI on the machine that wrote it
(`lance_docs/lance/format/table/blob.md` § External Resolution). Driven through the real viewer app over real tables on
the ``dir`` catalog and real files: a row naming a file outside every location the source declares (another source's
included) is refused by name at the waveform door and at signing, though the file is there and would decode, and so is
one that reaches it by a ``..`` or a percent-encoded one, or through a link as its last segment, as a directory on its
way, or as a location the source declares beneath its root, and one naming a FIFO; a socket, a file nobody may read and
a file shorter than its row records are each said to be unreadable; a row under a declared ``media`` prefix is read from
where the declaration says the media now lives, a location that is itself reached through a link (a claim's mount)
included, and read again once it is replaced; a file that is not where its row resolves to is a 404 naming that place. A table whose manifest registers a
storage base outside the source (`lance_docs/lance/format/table/layout.md` § Base Path System) is refused at its rows,
its waveform and its signed media, and one whose base lies inside the source is read. A lakehouse table in a store whose
row names another bucket is refused before the store is asked for it.
"""

from __future__ import annotations

import io
import json
import math
import os
import socket
import struct
import wave
from collections.abc import Iterator, Mapping
from pathlib import Path

import httpx
import lance
import pyarrow as pa
import pytest
from fastapi.testclient import TestClient
from lance import Blob, blob_array, blob_field
from lance_namespace import DescribeTableRequest

from tests.arrow_answer import read_table
from tests.derive_service import viewer_and_derive
from tests.identity import ServiceAccountIssuer
from tests.media_catalog import lakehouse_rest, namespace_client, write_table
from tests.openbao import WorkbenchStore
from tests.vending_catalog import VendingCatalog, keyed_store, vend
from viewer.api import security
from viewer.core.config import ViewerSettings, get_viewer_settings
from viewer.main import create_viewer_app
from workbench.governed.token_exchange import LakehouseCaller
from workbench.lancekit import walk


_DATASET = "lake~wh$corpus"
_DOCUMENTS = {"identity": {"key_fields": ["doc_id"]}, "document": {"table": "docs", "media_blob": "media", "mime": "mime"}}
#: Where the machine that wrote the table kept its media; nothing is there on this one.
_WRITTEN = "/written/elsewhere"
#: Where it kept the media that now lies on a mount reached through a link.
_MOUNTED = "/written/mounted"
#: A length past the end of every file the tests write.
_LONGER = 10_000_000
#: Why a path reached through a link below a declared location is refused.
_LINK = "is reached through a link, or lies beneath no location it declares"


def _wav(seconds: float, rate: int = 8_000) -> bytes:
    frames = b"".join(struct.pack("<h", int(8_000 * math.sin(2 * math.pi * 220 * i / rate))) for i in range(int(seconds * rate)))
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as out:
        out.setnchannels(1)
        out.setsampwidth(2)
        out.setframerate(rate)
        out.writeframes(frames)
    return buffer.getvalue()


def _docs(rows: Mapping[str, str | Blob]) -> pa.Table:
    schema = pa.schema([pa.field("doc_id", pa.string()), blob_field("media"), pa.field("mime", pa.string())])
    return pa.table({"doc_id": list(rows), "media": blob_array(list(rows.values())), "mime": ["audio/wav"] * len(rows)}, schema=schema)


@pytest.fixture
def client(tmp_path: Path, secret_store: WorkbenchStore, cluster: ServiceAccountIssuer) -> Iterator[httpx.Client]:
    """The viewer, beside the `derive` its waveforms are decoded by (`tests.derive_service`), over documents tables whose every media cell is an External blob, its source declaring that what the
    tables name under ``/written/elsewhere`` now lies under ``<tmp>/moved``, and under ``/written/mounted`` at
    ``<tmp>/mounted``, a link to ``<tmp>/real-mount``."""
    for directory in ("moved", "outside", "real-mount"):
        (tmp_path / directory).mkdir()
    (tmp_path / "moved" / "clip.wav").write_bytes(_wav(2.0))
    (tmp_path / "real-mount" / "clip.wav").write_bytes(_wav(3.0))
    (tmp_path / "outside" / "secret.wav").write_bytes(_wav(1.0))
    (tmp_path / "mounted").symlink_to(tmp_path / "real-mount")
    (tmp_path / "moved" / "link.wav").symlink_to(tmp_path / "outside" / "secret.wav")
    (tmp_path / "moved" / "linked-dir").symlink_to(tmp_path / "outside")
    os.mkfifo(tmp_path / "moved" / "fifo.wav")
    (tmp_path / "moved" / "locked.wav").write_bytes(_wav(1.0))
    (tmp_path / "moved" / "locked.wav").chmod(0)
    listening = socket.socket(socket.AF_UNIX)
    listening.bind(str(tmp_path / "moved" / "socket.wav"))
    (tmp_path / "other-source").mkdir()
    (tmp_path / "other-source" / "clip.wav").write_bytes(_wav(1.0))
    catalog = tmp_path / "catalog"
    (catalog / "input").mkdir(parents=True)
    # A location the source declares beneath its own root, replaced by a link out of it.
    (catalog / "input" / "sv").symlink_to(tmp_path / "outside")
    rows = {
        "outside": f"file://{tmp_path}/outside/secret.wav",
        "dot-dot": f"file://{tmp_path}/moved/../outside/secret.wav",
        "encoded-dot-dot": f"file://{tmp_path}/moved/%2e%2e/outside/secret.wav",
        "final-link": f"file://{tmp_path}/moved/link.wav",
        "parent-link": f"file://{tmp_path}/moved/linked-dir/secret.wav",
        "fifo": f"file://{tmp_path}/moved/fifo.wav",
        "moved": f"file://{_WRITTEN}/clip.wav",
        "mounted": f"file://{_MOUNTED}/clip.wav",
        "gone-moved": f"file://{_WRITTEN}/gone.wav",
        "gone-as-written": f"file://{tmp_path}/moved/gone.wav",
        "nested-link": f"file://{catalog}/input/sv/secret.wav",
        "sibling": f"file://{tmp_path}/other-source/clip.wav",
        "locked": f"file://{tmp_path}/moved/locked.wav",
        "socket": f"file://{tmp_path}/moved/socket.wav",
        "short": Blob.from_uri(f"file://{tmp_path}/moved/clip.wav", position=0, size=_LONGER),
    }
    write_table(catalog, ["wh", "corpus", "docs"], _docs(rows), descriptor=_DOCUMENTS, external=True)
    clip = {"clip": f"file://{_WRITTEN}/clip.wav"}
    write_table(catalog, ["wh", "based-outside", "docs"], _docs(clip), descriptor=_DOCUMENTS, external=True, base=f"file://{tmp_path}/elsewhere")
    write_table(catalog, ["wh", "based-inside", "docs"], _docs(clip), descriptor=_DOCUMENTS, external=True, base=f"file://{catalog}/shared")
    # A base inside the root whose name decodes to a NUL, which no kernel path holds.
    nul = write_table(catalog, ["wh", "based-nul", "docs"], _docs(clip), descriptor=_DOCUMENTS, external=True)
    lance.dataset(nul.uri).add_bases([lance.DatasetBasePath(f"file://{catalog}/a%00b", name="nul", is_dataset_root=True)])
    # A base through a link inside a directory the process may search and not list: walked, so the link is found.
    (catalog / "xo").mkdir()
    (catalog / "xo" / "link").symlink_to(tmp_path / "outside")
    (catalog / "xo").chmod(0o111)
    hidden = write_table(catalog, ["wh", "based-execute-only", "docs"], _docs(clip), descriptor=_DOCUMENTS, external=True)
    lance.dataset(hidden.uri).add_bases([lance.DatasetBasePath(f"file://{catalog}/xo/link", name="hidden", is_dataset_root=True)])
    # A base registered where nothing is yet: nothing there was verified, so nothing there is read.
    absent = write_table(catalog, ["wh", "based-absent", "docs"], _docs(clip), descriptor=_DOCUMENTS, external=True)
    lance.dataset(absent.uri).add_bases([lance.DatasetBasePath(f"file://{catalog}/not-yet", name="absent", is_dataset_root=True)])
    source = {"kind": "sjobod", "name": "lake", "dir": str(catalog), "identity": "none"}
    media = [
        {"prefix": _WRITTEN, "location": str(tmp_path / "moved")},
        {"prefix": _MOUNTED, "location": str(tmp_path / "mounted")},
        {"prefix": str(catalog / "input" / "sv"), "location": str(catalog / "input" / "sv")},
    ]
    other = {"kind": "tables", "name": "other", "uri": str(tmp_path / "other-source")}
    try:
        with viewer_and_derive({"WORKBENCH_SOURCES": [{**source, "media": media}, other], **secret_store.viewer(tmp_path)}, cluster, tmp_path) as pair:
            yield pair.viewer
    finally:
        listening.close()
        (catalog / "xo").chmod(0o755)


def _peaks(client: httpx.Client | TestClient, doc: str, dataset: str = _DATASET) -> tuple[int, str, dict[str, object]]:
    """The waveform door's status, media type and body: its one row where it answered, its problem where it refused."""
    answer = client.get(f"/api/datasets/{dataset}/documents/peaks", params={"key": doc})
    body = read_table(answer).to_pylist()[0] if answer.status_code == 200 else answer.json()
    return answer.status_code, answer.headers["content-type"], body


def _signed(client: httpx.Client, doc: str, dataset: str = _DATASET) -> dict[str, object]:
    answer = client.post("/api/signed-media", json={"dataset": dataset, "items": [{"role": "media", "doc_id": doc}]})
    assert answer.status_code == 200, answer.text
    return answer.json()["urls"][0]


@pytest.mark.parametrize(
    ("doc", "why"),
    [
        pytest.param("outside", "{tmp}/outside/secret.wav lies outside the locations it declares", id="outside"),
        pytest.param("dot-dot", "{tmp}/outside/secret.wav lies outside the locations it declares", id="dot-dot"),
        pytest.param("encoded-dot-dot", "{tmp}/outside/secret.wav lies outside the locations it declares", id="encoded-dot-dot"),
        pytest.param("final-link", "{tmp}/moved/link.wav " + _LINK, id="link-as-the-last-segment"),
        pytest.param("parent-link", "{tmp}/moved/linked-dir/secret.wav " + _LINK, id="link-in-a-parent"),
        pytest.param("nested-link", "{tmp}/catalog/input/sv/secret.wav " + _LINK, id="a-declared-location-replaced-by-a-link"),
        pytest.param("sibling", "{tmp}/other-source/clip.wav lies outside the locations it declares", id="another-sources-file"),
        pytest.param("fifo", "{tmp}/moved/fifo.wav is not a regular file", id="fifo"),
    ],
)
def test_media_outside_every_declared_location_is_refused_by_name_and_never_read(client: httpx.Client, tmp_path: Path, doc: str, why: str) -> None:
    refusal = f"source 'lake' does not admit this item's media: {why.format(tmp=tmp_path)}"

    status, kind, body = _peaks(client, doc)
    signed = _signed(client, doc)

    assert (status, kind, body["detail"]) == (403, "application/problem+json", refusal)
    assert (signed["url"], signed["detail"]) == (None, refusal)


@pytest.mark.parametrize(
    ("doc", "file", "seconds"),
    [pytest.param("moved", "moved/clip.wav", 2.0, id="rewritten"), pytest.param("mounted", "real-mount/clip.wav", 3.0, id="rewritten-to-a-linked-mount")],
)
def test_media_under_a_declared_prefix_is_read_where_the_source_says_it_now_lives(
    client: TestClient, tmp_path: Path, doc: str, file: str, seconds: float
) -> None:
    clip = (tmp_path / file).read_bytes()

    status, _kind, body = _peaks(client, doc)
    url = str(_signed(client, doc)["url"])
    whole, ranged = client.get(url), client.get(url, headers={"Range": "bytes=4-11"})

    assert (status, body["duration"], body["cut"]) == (200, seconds, None)
    assert (whole.status_code, whole.content, whole.headers["content-type"]) == (200, clip, "audio/wav")
    assert (ranged.status_code, ranged.content) == (206, clip[4:12])


def test_a_replaced_media_file_is_asked_for_again_and_never_joined_to_the_one_before(client: httpx.Client, tmp_path: Path) -> None:
    """The row still names it, while a browser holds the one before by its tag, which a later version of the table leaves."""
    clip = tmp_path / "moved" / "clip.wav"
    before = clip.read_bytes()
    signed = _signed(client, "moved")
    url = str(signed["url"])
    first = client.get(url)
    docs = lance.dataset(namespace_client(tmp_path / "catalog").describe_table(DescribeTableRequest(id=["wh", "corpus", "docs"])).location)
    docs.delete("doc_id = 'mounted'")
    of_a_later_table = str(_signed(client, "moved")["url"])
    unchanged = client.get(of_a_later_table, headers={"If-None-Match": first.headers["etag"]})
    after = before[:44] + bytes(len(before) - 44)
    (tmp_path / "moved" / "next.wav").write_bytes(after)
    (tmp_path / "moved" / "next.wav").replace(clip)

    replaced = client.get(url, headers={"If-None-Match": first.headers["etag"]})
    rest_of_the_first, rest = (client.get(url, headers={"Range": "bytes=40-", "If-Range": held.headers["etag"]}) for held in (first, replaced))

    assert (signed["size"], first.content, first.headers["cache-control"], unchanged.status_code) == (len(before), before, "private, no-cache", 304)
    assert (replaced.status_code, replaced.content) == (200, after)
    assert (rest_of_the_first.status_code, rest_of_the_first.content) == (200, after)
    assert (rest.status_code, rest.content) == (206, after[40:])


def test_a_waveform_and_a_spectrogram_are_of_the_media_that_is_there_now(client: httpx.Client, tmp_path: Path) -> None:
    def asked(tag: str = "") -> list[httpx.Response]:
        headers = {"If-None-Match": tag} if tag else {}
        return [client.get(f"/api/datasets/{_DATASET}/documents/{made}", params={"key": "moved"}, headers=headers) for made in ("peaks", "spectrogram")]

    first = asked()
    unchanged = [asked(answer.headers["etag"])[at].status_code for at, answer in enumerate(first)]
    (tmp_path / "moved" / "next.wav").write_bytes(_wav(4.0))
    (tmp_path / "moved" / "next.wav").replace(tmp_path / "moved" / "clip.wav")
    replaced = [asked(answer.headers["etag"])[at] for at, answer in enumerate(first)]

    assert unchanged == [304, 304]
    assert [answer.status_code for answer in replaced] == [200, 200]
    assert [read_table(answers[0]).column("duration").to_pylist() for answers in (first, replaced)] == [[2.0], [4.0]]


def test_a_platform_without_o_path_refuses_a_local_media_file_and_reads_none(client: httpx.Client, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(walk, "_O_PATH", None)

    status, kind, body = _peaks(client, "moved")

    assert (status, kind) == (422, "application/problem+json")
    assert "O_PATH, which this platform does not offer" in str(body["detail"])


@pytest.mark.parametrize(
    ("doc", "why"),
    [pytest.param("locked", "Permission denied", id="unreadable-file"), pytest.param("socket", "No such device or address", id="socket")],
)
def test_media_that_is_there_and_cannot_be_read_is_said_so(client: httpx.Client, tmp_path: Path, doc: str, why: str) -> None:
    refusal = f"this item's media file at {tmp_path}/moved/{doc}.wav cannot be read: {why}"

    status, kind, body = _peaks(client, doc)
    signed = _signed(client, doc)

    assert (status, kind, body["detail"]) == (422, "application/problem+json", refusal)
    assert (signed["url"], signed["detail"]) == (None, refusal)


def test_a_file_shorter_than_its_row_records_is_said_so(client: httpx.Client, tmp_path: Path) -> None:
    held = (tmp_path / "moved" / "clip.wav").stat().st_size

    status, _kind, body = _peaks(client, "short")

    assert (status, body["detail"]) == (
        422,
        f"this item's media file at {tmp_path}/moved/clip.wav cannot be read: it holds {held} bytes, short of the {_LONGER} its row records",
    )


@pytest.mark.parametrize("doc", [pytest.param("gone-moved", id="rewritten"), pytest.param("gone-as-written", id="as-written")])
def test_a_media_file_that_is_not_there_is_said_absent_where_it_was_looked_for(client: httpx.Client, tmp_path: Path, doc: str) -> None:
    absent = f"this item's media file is not at {tmp_path}/moved/gone.wav"

    status, kind, body = _peaks(client, doc)
    signed = _signed(client, doc)

    assert (status, kind, body["detail"]) == (404, "application/problem+json", absent)
    assert (signed["url"], signed["detail"]) == (None, absent)


@pytest.mark.parametrize(
    "dataset",
    [
        pytest.param("lake~wh$based-outside", id="outside"),
        pytest.param("lake~wh$based-nul", id="a-nul-in-its-path"),
        pytest.param("lake~wh$based-execute-only", id="a-link-in-an-execute-only-directory"),
        pytest.param("lake~wh$based-absent", id="not-there-yet"),
    ],
)
def test_a_table_storing_data_under_a_base_outside_its_source_is_refused_at_every_door(client: httpx.Client, dataset: str) -> None:
    refusal = "source 'lake' does not admit table 'docs': it registers a storage base outside the locations it declares"

    rows = client.get(f"/api/datasets/{dataset}/tables/docs/rows")
    status, _kind, body = _peaks(client, "clip", dataset)
    signed = _signed(client, "clip", dataset)

    # The descriptor is stamped on the refused table, so the dataset's roles are not read: the doors that need them say
    # why as the reason the dataset is a plain table.
    assert (rows.status_code, refusal in rows.json()["detail"]) == (403, True), rows.text
    assert (status, refusal in str(body["detail"])) == (404, True), body
    assert (signed["url"], refusal in str(signed["detail"])) == (None, True), signed


def test_a_table_storing_data_under_a_base_inside_its_source_is_read(client: httpx.Client) -> None:
    dataset = "lake~wh$based-inside"

    rows = client.get(f"/api/datasets/{dataset}/tables/docs/rows")
    status, _kind, body = _peaks(client, "clip", dataset)

    assert (rows.status_code, [row["doc_id"] for row in read_table(rows).to_pylist()]) == (200, ["clip"]), rows.text
    assert (status, body["duration"]) == (200, 2.0)


def test_a_store_object_outside_the_table_is_refused_before_the_store_is_asked_for_it(tmp_path: Path, secret_store: WorkbenchStore) -> None:
    """A lakehouse table in a store whose row names an object in another bucket: refused by name, and the store never
    sees a request for that bucket."""
    docs = _docs({"elsewhere": "s3://other-bucket/secret.wav"})
    docs = docs.replace_schema_metadata({"lance_media.descriptor": json.dumps({**_DOCUMENTS, "document": {**_DOCUMENTS["document"], "table": "chunks"}})})
    with keyed_store({"person-key"}, docs, external=True) as (store, location):
        catalog = VendingCatalog(location, {"person-token": vend(store.url, "person-key")})
        settings = ViewerSettings.model_validate({**lakehouse_rest(catalog.url), **secret_store.viewer(tmp_path)})
        app = create_viewer_app(settings)
        app.dependency_overrides[get_viewer_settings] = lambda: settings
        app.dependency_overrides[security._deps.lakehouse_caller] = lambda: LakehouseCaller(subject="keycloak~ada", token=lambda: "person-token")
        try:
            with TestClient(app) as test_client:
                status, kind, body = _peaks(test_client, "elsewhere")
        finally:
            catalog.close()

    assert (status, kind, body["detail"]) == (
        403,
        "application/problem+json",
        "source 'lake' does not admit this item's media: s3://other-bucket/secret.wav lies outside the locations it declares",
    )
    assert [path for path in store.paths if "other-bucket" in path] == []
