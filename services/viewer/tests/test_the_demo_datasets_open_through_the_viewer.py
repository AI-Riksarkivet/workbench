"""The local stack's demo datasets open through the real viewer, each as the player reads it.

`scripts/seed_demo_corpus.py` is what a person runs before they open the app (`make local`), so what it writes is held
to what the viewer serves: seeded into a directory catalog under ``tmp_path`` and read back through the viewer app over
HTTP (beside the `derive` its waveforms are decoded by, `tests.derive_service`), the three datasets list, the page corpus
signs and serves its frame, its cover and the thumbnail of each and answers its topic tree and its synthetic knowledge graph,
built from every row (an entity's passages and neighbours), an item's row by its key with the details only its document's
table holds, and every question the app's Query panel offers of that graph; the recordings serve their speech, their timed
segments with word alignments, their speaker turns and their waveform, and the films serve their WebM, their timed shots
and the waveform of their sound; a page's picture answers that it holds no sound. The demo's plain tables answer the
set-ups the app's browser suite draws exactly as that suite's recording says (`tests.derived_recording`), every node named
by rows it lists.
"""

from __future__ import annotations

import base64
import json
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs

import httpx
import lance_namespace
import pytest
from fastapi.testclient import TestClient

from scripts.seed_demo_corpus import PAGES, SPOKEN, add_synthetic_graph, pages_dataset, seed, seed_dataset
from tests.arrow_answer import chunk_rows, decoded, meta, read_by_chunks, read_parts, read_table
from tests.derive_service import viewer_and_derive
from tests.derived_recording import record, recorded
from tests.identity import ServiceAccountIssuer
from tests.media_catalog import lake, lakehouse_dir
from tests.openbao import WorkbenchStore
from viewer.core.config import ViewerSettings
from viewer.main import create_viewer_app


def _signed(client: httpx.Client, dataset: str, item: dict[str, object]) -> tuple[int | None, str, bytes]:
    """The one item's signed URL, fetched: its status, type and bytes; the viewer's reason in place of the type when it
    signed none."""
    [url] = client.post("/api/signed-media", json={"dataset": dataset, "items": [item]}).json()["urls"]
    if not url["url"]:
        return None, str(url["detail"]), b""
    served = client.get(str(url["url"]))
    return served.status_code, served.headers["content-type"], served.content


def test_the_seeded_pages_recordings_and_films_open_as_the_player_reads_them(
    tmp_path: Path, secret_store: WorkbenchStore, cluster: ServiceAccountIssuer
) -> None:
    properties = {"root": str(tmp_path / "catalog")}
    pages, recordings, films, letters = (lake(d) for d in seed(lance_namespace.connect("dir", properties), "demo"))
    with viewer_and_derive({**lakehouse_dir(properties["root"]), **secret_store.viewer(tmp_path)}, cluster, tmp_path) as pair:
        client = pair.viewer
        listed = sorted(d["id"] for source in client.get("/api/datasets").json()["sources"] for d in source["datasets"])
        described = {d: client.get(f"/api/datasets/{d}/descriptor") for d in (pages, recordings, films, letters)}
        shown = {d: client.get(f"/api/datasets/{d}/summary").json()["facts"]["shown"] for d in (pages, recordings, films, letters)}
        frame = _signed(client, pages, {"role": "frame", "doc_id": "fe00cd746463ad2c", "keys": ["1", "1"], "frame_idx": 0})
        cover = _signed(client, pages, {"role": "media", "doc_id": "fe00cd746463ad2c"})
        thumb = _signed(client, pages, {"role": "thumbnail", "doc_id": "fe00cd746463ad2c"})
        sheet = _signed(client, pages, {"role": "frame", "doc_id": "c5d17e0a3f9b2864", "keys": ["0", "0"], "frame_idx": 0})
        page_small, sheet_small = (
            _signed(client, pages, {"role": "frame_thumbnail", "doc_id": doc, "keys": [page, page]})
            for doc, page in (("fe00cd746463ad2c", "1"), ("c5d17e0a3f9b2864", "0"))
        )
        sheet_cover = _signed(client, pages, {"role": "media", "doc_id": "c5d17e0a3f9b2864"})
        audio = _signed(client, recordings, {"role": "media", "doc_id": "c41f0e2a9b7d3e15"})
        chunks = chunk_rows(read_by_chunks(client, "/api/doc-chunks", {"dataset": recordings, "key": "c41f0e2a9b7d3e15"})[1])
        turns = read_table(client.get("/api/diarization", params={"dataset": recordings, "key": "c41f0e2a9b7d3e15"}))
        [sound] = read_table(client.get(f"/api/datasets/{recordings}/documents/peaks?key=c41f0e2a9b7d3e15")).to_pylist()
        video = _signed(client, films, {"role": "media", "doc_id": "f1a07c3e9d2b4e68"})
        shots = chunk_rows(read_by_chunks(client, "/api/doc-chunks", {"dataset": films, "key": "f1a07c3e9d2b4e68"})[1])
        [soundtrack] = read_table(client.get(f"/api/datasets/{films}/documents/peaks?key=f1a07c3e9d2b4e68")).to_pylist()
        [silent_page] = read_table(client.get(f"/api/datasets/{pages}/documents/peaks?key=fe00cd746463ad2c")).to_pylist()
        topics = client.get("/api/topics", params={"dataset": pages}).json()
        graph = client.get("/api/graph/status", params={"dataset": pages}).json()
        [archive] = read_table(client.get("/api/graph/search", params={"dataset": pages, "q": "arkivet"})).to_pylist()
        entity = {
            name: part.to_pylist() for name, part in read_parts(client.get("/api/graph/entity", params={"dataset": pages, "id": archive["entity_id"]})).items()
        }
        paragraphs = [read_table(client.get("/api/rows", params={"dataset": letters, "page": page, "per_page": 2})) for page in (1, 2)]
        no_documents = read_table(client.get("/api/documents", params={"dataset": letters}))
        film_gallery = read_table(client.get("/api/documents", params={"dataset": films})).to_pylist()
        one_film = client.get("/api/document", params={"dataset": films, "key": "a93e5d1f0c7b2846"})
        no_film = client.get("/api/document", params={"dataset": films, "key": "0000000000000000"})
        items = read_table(
            client.post("/api/atlas/chunks/by-key", params={"dataset": pages}, json={"keys": [{"doc_id": "fe00cd746463ad2c", "keys": ["1", "1"]}]})
        ).to_pylist()

    assert listed == ["lake~demo$corpus", "lake~demo$films", "lake~demo$letters", "lake~demo$recordings"]
    kinds = {d: (r.status_code, (r.json().get("declared", {}).get("document") or {}).get("kind")) for d, r in described.items()}
    # The letters declare no document: an item of theirs is its text.
    assert kinds == {pages: (200, "image"), recordings: (200, "audio"), films: (200, "video"), letters: (200, None)}
    # The list says what each holds, by which column its pictures are signed where it has any, and whether it has an atlas.
    assert shown == {
        pages: {"kind": "image", "pictures_by": "doc_id", "atlas": True},
        recordings: {"kind": "audio", "pictures_by": None, "atlas": False},
        films: {"kind": "video", "pictures_by": None, "atlas": False},
        letters: {"kind": "text", "pictures_by": None, "atlas": False},
    }
    # Each picture is a PNG of its own size (its IHDR's width and height), the large sheet's past the GPU's 16384 a side.
    sizes = [
        (status, media_type, body[:8], int.from_bytes(body[16:20]), int.from_bytes(body[20:24]))
        for status, media_type, body in (frame, cover, thumb, page_small, sheet, sheet_small, sheet_cover)
    ]
    png = (200, "image/png", b"\x89PNG\r\n\x1a\n")
    assert sizes == [
        (*png, 900, 1200),
        (*png, 900, 1200),
        (*png, 180, 240),
        (*png, 600, 800),
        (*png, 20000, 14000),
        (*png, 800, 560),
        (*png, 20000, 14000),
    ]
    assert audio == (200, "audio/flac", (SPOKEN / "harbour-1952.flac").read_bytes())
    # Each turn between the moments it is spoken at, and each of its words within it, in the order they are said.
    assert [(c["chunk_id"], round(c["start"], 2), round(c["end"], 2)) for c in chunks] == [(0, 0.3, 4.12), (1, 4.52, 9.35), (2, 9.75, 12.92)]
    for chunk in chunks:
        [said] = json.loads(chunk["alignments"])
        moments = [moment for word in said["words"] for moment in (word["start"], word["end"])]
        assert "".join(word["text"] for word in said["words"]) == chunk["text"]
        assert moments == sorted(moments) and chunk["start"] <= moments[0] and moments[-1] <= chunk["end"]
    assert (meta(turns, "built"), turns.column("speaker_label").to_pylist()) == (True, ["Speaker A", "Speaker B", "Speaker A"])
    # Its 211,561 samples in buckets of 16, a thousand a second, each its three levels: loud where a word is said, and
    # under -50 dBFS (a level of 42 on the scale from -60) in the pause between the first two turns.
    heard = sound["levels"]
    assert (sound["duration"], sound["decoded"], sound["sample_rate"], sound["samples_per_bucket"], sound["audio"], sound["cut"], len(heard)) == (
        # The file states its length in whole microseconds.
        pytest.approx(211_561 / 16_000, abs=1e-6),
        211_561 / 16_000,
        16_000,
        16,
        True,
        None,
        3 * 13_223,
    )
    assert max(heard[3 * 330 : 3 * 900]) > 128 and max(heard[3 * 4_150 : 3 * 4_500]) < 42
    assert (video[0], video[1], video[2][:4]) == (200, "video/webm", b"\x1aE\xdf\xa3")
    assert [(c["chunk_id"], c["start"], c["end"]) for c in shots] == [(0, 0.0, 3.0), (1, 3.0, 6.0)]
    assert (round(soundtrack["duration"]), soundtrack["decoded"], soundtrack["audio"], soundtrack["cut"]) == (6, 6.0, True, None)
    assert (silent_page["audio"], silent_page["sample_rate"], silent_page["samples_per_bucket"], silent_page["levels"]) == (False, 0, 0, b"")
    assert (topics["built"], topics["layers"], topics["n_chunks"]) == (True, 2, 11)
    assert [t["name"] for t in topics["hierarchy"]["children"]] == ["Förvaltning", "Rättskipning", "Sjöfart"]
    # The synthetic graph, built from every row within the viewer's bounds.
    assert graph == {"built": True, "entities": 3000, "relations": 4968, "mentions": 7901, "videos": 4, "cut": None}
    assert [(c["doc_id"], c["title"]) for c in entity["passages"]] == [
        ("b2c8e5417d90a6f4", "Domboksregister 1688"),
        ("fe00cd746463ad2c", "Landskapshandlingar 1663"),
    ]
    # Arkivet is a hub: its neighbours are listed to the door's 30, most of them what it keeps.
    kept = [n for n in entity["neighbors"] if n["direction"] == "out"]
    assert [n["name"] for n in entity["neighbors"] if n["direction"] == "in"] == ["Landshövdingen", "Möngvald Därström"]
    assert (len(kept), sum(n["description"] == f"Arkivet keeps {n['name']}." for n in kept)) == (30, 29)
    # The letters hold no document to list: an item of theirs is a paragraph, and their rows are browsed as hits.
    assert meta(no_documents, "page")["total"] == 0
    # A document is listed by the title its descriptor names, though no detail names it, with the details it is given.
    assert film_gallery == [
        {"doc_id": "f1a07c3e9d2b4e68", "title": "Lastbåten lägger till 1958", "duration": 6.0},
        {"doc_id": "a93e5d1f0c7b2846", "title": "Vagnen över bron 1964", "duration": 6.0},
    ]
    # One document by its key, as a link opens it, with the fields the gallery lists it by; a key it holds none by is 404.
    assert (one_film.status_code, read_table(one_film).to_pylist()) == (200, [film_gallery[1]])
    assert no_film.status_code == 404
    # An item's row carries what its descriptor shows it by though only its document's table holds it (the pages' count).
    assert [(r["title"], r["n_chunks"]) for r in items] == [("Landskapshandlingar 1663", 4)]
    assert [(meta(p, "page")["total"], [(r["doc_id"], r["chunk_id"], r["text"][:24]) for r in p.to_pylist()]) for p in paragraphs] == [
        (3, [("a7e3c19d04b25f86", 0, "Landshövdingen Erik Spar"), ("a7e3c19d04b25f86", 1, "Han ber att tullen i Kal")]),
        (3, [("5d0b8f2e6c1a9437", 0, "Brukspatron Anna Lind me")]),
    ]


def test_every_question_the_query_panel_offers_of_the_demo_graph_is_answered_by_it(tmp_path: Path) -> None:
    """The questions are the app's own, written from the graph as it is described here, and the app's suite holds the file
    to both (`frontend/app/src/lib/query/cypher-text.test.ts`)."""
    offered = json.loads((Path(__file__).parents[3] / "frontend/app/src/lib/query/demo-questions.json").read_text())
    properties = {"root": str(tmp_path)}
    catalog = lance_namespace.connect("dir", properties)
    seed_dataset(catalog, ["demo", PAGES], pages_dataset())
    add_synthetic_graph(catalog, ["demo", PAGES])
    corpus = f"/api/datasets/{lake(f'demo${PAGES}')}"
    given = {"name": {"type": "text", "value": "Arkivet"}, "word": {"type": "text", "value": "arkiv"}}
    with TestClient(create_viewer_app(ViewerSettings.model_validate(lakehouse_dir(tmp_path)))) as client:
        described = client.get(f"{corpus}/descriptor").json()["declared"]["graph"]
        answers = {
            question["title"]: client.post(f"{corpus}/query", json={"language": "cypher", "text": question["text"], "parameters": given})
            for question in offered["questions"]
        }

    assert described == offered["graph"]
    assert {title: answer.status_code for title, answer in answers.items()} == dict.fromkeys(answers, 200)
    assert [title for title, answer in answers.items() if meta(read_table(answer), "page")["total"] == 0] == []


def test_the_plain_tables_answer_the_set_ups_the_browser_suite_draws_as_its_recording_says(
    tmp_path: Path, secret_store: WorkbenchStore, cluster: ServiceAccountIssuer
) -> None:
    answers = {key: _read(answer) for key, answer in record(tmp_path, secret_store.viewer(tmp_path), cluster).items() if _compared(key, answer)}
    pages = {(key.split("?")[0], parse_qs(key.split("?")[1])["key"][0]): page[0] for key, page in answers.items() if "/rows?" in key and "key=" in key}
    # Each drawn node lists rows: its count, its first row and the rows its key lists are the same rows, a node only
    # pointed at (a port no cargo leaves, a scan cited and not held) as much as any.
    listed = {
        node["id"]: (node["rows"], page["metadata"]["page"]["total"], node["first"] in [row["_rowid"] for row in page["rows"]])
        for key, graph in answers.items()
        if key.split("?")[0].endswith("/graph")
        for node in graph[0]["rows"]
        for page in [pages[(f"{key.split('?')[0]}/rows", node["id"])]]
    }

    assert {node: (rows == total, first) for node, (rows, total, first) in listed.items()} == dict.fromkeys(listed, (True, True))
    assert listed["s:Lübeck"] == (12, 12, True)
    said = _by_place({key: _read(answer) for key, answer in recorded().items() if _compared(key, answer)})
    answers = _by_place(answers)
    stale = "the recording is not what the viewer answers: uv run python -m scripts.record_derived_answers"
    assert {key: _beside_its_waveform(body) for key, body in answers.items()} == {key: _beside_its_waveform(body) for key, body in said.items()}, stale
    # A waveform is the levels a decoder heard, and a spectrogram the cells its transform rounded. A film's sound is a
    # lossy codec's, whose decoded samples differ in the last step between processor architectures (measured 2026-11-20:
    # the film's levels recorded on aarch64 are not byte-equal on x86-64), and a transform's floating point may round a
    # cell the other way, so each byte is held to one step of 255 and their count exactly.
    for key in said:
        heard, kept = _levels(answers[key]), _levels(said[key])
        assert len(heard) == len(kept), f"{key}: {stale}"
        assert max((abs(a - b) for a, b in zip(heard, kept, strict=True)), default=0) <= 1, f"{key}: {stale}"


def _compared(key: str, answer: dict[str, object]) -> bool:
    """Whether the recording holds the answer to what it is: every JSON and Arrow answer but an atlas's points, which a
    projection computes and the suite draws as it is."""
    return ("json" in answer or "arrow" in answer) and not key.split("?")[0].endswith("/atlas")


def _read(answer: dict[str, object]) -> Any:
    """A recorded answer as values: a JSON answer as it is, an Arrow one as its streams (`tests.arrow_answer.decoded`)."""
    return answer["json"] if "json" in answer else decoded(base64.b64decode(str(answer["arrow"])))


def _by_place(answers: dict[str, Any]) -> dict[str, Any]:
    """``answers`` with each chunk id put as its place in its manifest: an id is a digest of where the table lies and its
    data files' names, which every seed writes anew (`viewer.services.find_fetch.chunk_id`)."""

    def manifest(body: object) -> bool:
        return isinstance(body, list) and bool(body) and {"id", "fragment", "group"} <= {name for name, _ in body[0]["schema"]}

    places: dict[str, str] = {}
    for body in answers.values():
        if manifest(body):
            for at, row in enumerate(body[0]["rows"]):
                places[row["id"]] = f"chunk-{at}"
    placed: dict[str, Any] = {}
    for key, body in answers.items():
        for chunk, place in places.items():
            key = key.replace(chunk, place)
        if manifest(body):
            body = [{**body[0], "rows": [{**row, "id": places[row["id"]]} for row in body[0]["rows"]]}]
        placed[key] = body
    return placed


#: The columns a decoder's numbers are rounded into: a waveform's levels and a spectrogram's cells, each a byte.
_DECODED = ("levels", "cells")


def _decoded_bytes(row: dict[str, Any]) -> bool:
    return any(isinstance(row.get(name), bytes) for name in _DECODED)


def _beside_its_waveform(body: object) -> object:
    """An answer without its decoded bytes, which :func:`_levels` reads."""
    if isinstance(body, list) and body and any(_decoded_bytes(row) for row in body[0]["rows"]):
        return [{**body[0], "rows": [{k: v for k, v in row.items() if not (k in _DECODED and isinstance(v, bytes))} for row in body[0]["rows"]]}]
    return body


def _levels(body: object) -> list[int]:
    """The decoded bytes of an answer (a waveform's levels, a spectrogram's cells), none where it carries none."""
    if isinstance(body, list) and body and body[0]["rows"]:
        row = body[0]["rows"][0]
        return [byte for name in _DECODED if isinstance(row.get(name), bytes) for byte in row[name]]
    return []
