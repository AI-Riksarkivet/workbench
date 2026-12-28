"""What the person got wrong is answered 400 with the reason, and an outage is an error, never fewer hits."""

from __future__ import annotations

import io
import json
import shutil
import threading
from collections.abc import Callable, Generator
from contextlib import contextmanager
from datetime import date, datetime
from pathlib import Path
from typing import Any, Final, cast

import lance
import numpy as np
import pyarrow as pa
import pytest
from fastapi import FastAPI, Request
from fastapi.testclient import TestClient
from httpx import Response
from PIL import Image

from search.api.dependencies import get_embedder, get_reranker
from search.core.rate_limit import limiter
from search.services import frames, service
from tests.loopback import refusing
from tests.media_catalog import write_table
from tests.media_services import running
from tests.stalled_storage import stalled
from workbench import build_slots
from workbench.build_slots import BuildSlots
from workbench.lancekit import scans
from workbench.lancekit.timed_reads import SLOW_FILTER, SLOW_STORE


_DIM: Final = 8
_ROWS: Final = 40
#: A cell too long to repeat in a sentence.
_PAGE: Final = "a ship sails " * 800
_DESCRIPTOR: Final[dict[str, Any]] = {
    "identity": {"key_fields": ["doc_id"]},
    "display": {"body": "text"},
    "search": {
        "row_table": "chunks",
        "fts": {"table": "chunks", "column": "text"},
        "filterable": ["topic"],
        "vectors": {
            "semantic": {"table": "chunks", "column": "meaning", "dim": _DIM, "query_encoder": "text"},
            "visual": {"table": "frames", "column": "look", "dim": _DIM, "query_encoder": "image"},
            "scene": {"table": "frames", "column": "scene", "dim": _DIM, "query_encoder": "text", "caption_source": "caption"},
        },
    },
}

#: A request for each way that rows are found.
_WAYS: Final[dict[str, tuple[str, dict[str, str]]]] = {
    **{mode: ("/api/search", {"q": "ship", "mode": mode}) for mode in ("fts", "semantic", "hybrid", "all", "visual", "scene_fts")},
}

#: A search that no caption answers, so that there is no row to apply a filter to.
_NO_CAPTION: Final = {"q": "zebra", "mode": "scene_fts"}


class _Embedder:
    """The embedding server's client, answering one vector whatever it is asked."""

    def embed_text(self, texts: list[str], **_: object) -> np.ndarray:
        return np.ones((len(texts), _DIM), np.float32)

    embed_image = embed_text


class _Reranker:
    """The reranking server's client, which scores every text alike."""

    def rerank(self, _query: str, texts: list[str], **_: object) -> list[float]:
        return [0.0] * len(texts)


def _vectors(dim: int = _DIM) -> pa.FixedSizeListArray:
    return pa.FixedSizeListArray.from_arrays(pa.array(np.random.default_rng(0).random(_ROWS * dim), pa.float32()), dim)


def _hits(answer: Response) -> int:
    assert answer.status_code == 200, answer.text
    return pa.ipc.open_stream(answer.content).read_all().num_rows


def _told(answer: Response) -> tuple[int, str]:
    """The status, and what a refusal or a failure says."""
    return answer.status_code, "" if answer.status_code == 200 else answer.json()["detail"]


def _corpus(root: Path, *, positions: bool = False, descriptor: dict[str, Any] = _DESCRIPTOR) -> tuple[lance.LanceDataset, lance.LanceDataset]:
    """Forty rows, and a frame for each, in a catalog at ``root``; ``positions`` is what a phrase needs of the text index."""
    keys = [f"d{n}" for n in range(_ROWS)]
    rows = {
        "doc_id": keys,
        "text": ["a ship sails"] * _ROWS,
        "topic_l0": ["sea"] * _ROWS,
        "pages": pa.array([0] * _ROWS, pa.int64()),
        "page": [_PAGE] * _ROWS,
        "part": [{"name": "one"}] * _ROWS,
        "at": pa.array([datetime(2026, 1, 1)] * _ROWS, pa.timestamp("us")),
        "day": [date(2026, 1, 1)] * _ROWS,
        "meaning": _vectors(),
        "short": _vectors(4),
    }
    chunks = write_table(root, ["wh", "corpus", "chunks"], pa.table(rows), descriptor=descriptor)
    chunks.create_scalar_index("text", index_type="INVERTED", with_position=positions)
    pictures = {"doc_id": keys, "frame_idx": pa.array([0] * _ROWS, pa.int64()), "caption": ["a ship at sea"] * _ROWS}
    frames = write_table(root, ["wh", "corpus", "frames"], pa.table(pictures | {"look": _vectors(), "scene": _vectors()}))
    frames.create_scalar_index("caption", index_type="INVERTED")
    return chunks, frames


def _folder(table: lance.LanceDataset) -> Path:
    return Path(table.uri.removeprefix("file:"))


def _lose(table: lance.LanceDataset) -> None:
    """Delete what ``table`` holds, and leave the manifest that says it is there."""
    for part in ("data", "_indices"):
        shutil.rmtree(_folder(table) / part)


def _damage(table: lance.LanceDataset) -> None:
    """Overwrite each of ``table``'s data files with noise."""
    noise = np.random.default_rng(0)
    for file in (_folder(table) / "data").iterdir():
        file.write_bytes(noise.bytes(file.stat().st_size))


def _serve_a_web_page_for_the_deletions(table: lance.LanceDataset) -> None:
    """Put a gateway's error page where ``table``'s list of deleted rows is, which Lance keeps as an Arrow file."""
    table.delete("doc_id = 'd39'")
    for file in (_folder(table) / "_deletions").iterdir():
        file.write_bytes(b"<html>502 Bad Gateway</html>")


@pytest.fixture(scope="module")
def corpus(tmp_path_factory: pytest.TempPathFactory) -> Path:
    root = tmp_path_factory.mktemp("catalog")
    _corpus(root)
    return root


@contextmanager
def _search(root: Path, monkeypatch: pytest.MonkeyPatch) -> Generator[TestClient]:
    """The service over the catalog at ``root``, asked as often as a test likes."""
    monkeypatch.setattr(limiter, "enabled", False)
    source = {"kind": "namespace", "name": "src", "impl": "dir", "properties": {"root": str(root)}}
    with running("search", {"WORKBENCH_SOURCES": [source], "WORKBENCH_DEFAULT_DATASET": "src~wh$corpus"}, monkeypatch) as client:
        app = cast("FastAPI", client.app)
        app.dependency_overrides[get_embedder] = lambda: _Embedder
        yield TestClient(app, raise_server_exceptions=False)


def _filter(column: str, value: str) -> str:
    return json.dumps({"column": column, "op": "eq", "value": value})


@pytest.mark.parametrize("way", _WAYS)
def test_every_way_of_searching_ranks_only_what_a_filter_admits_and_refuses_one_it_cannot_ask(way: str, corpus: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """A topic is a name, whichever topic layer holds it; the frames hold none of these columns, and their rows do."""
    path, asked = _WAYS[way]
    wanted = {"right": _filter("topic", "sea"), "wrong": _filter("topic", "land"), "gone": _filter("nosuch", "1"), "no number": _filter("pages", "many")}
    with _search(corpus, monkeypatch) as client:
        answers = {name: client.get(path, params={**asked, "filter": one}) for name, one in wanted.items()}
        right_and_wrong = client.get(path, params={**asked, "filter": [wanted["right"], _filter("pages", "99")]})

    assert _hits(answers["right"]) > 0
    assert (_hits(answers["wrong"]), _hits(right_and_wrong)) == (0, 0)
    assert _told(answers["gone"]) == (422, "the table has no column 'nosuch' to filter by")
    assert _told(answers["no number"]) == (422, "column 'pages' holds whole numbers, and 'many' is not one")


@pytest.mark.parametrize("rerank", ["false", "true"])
def test_a_search_that_finds_nothing_answers_no_row(rerank: str, corpus: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    ways = _WAYS | {"no caption": ("/api/search", _NO_CAPTION)}
    with _search(corpus, monkeypatch) as client:
        found = {way: _hits(client.get(path, params={**asked, "filter": _filter("pages", "99"), "rerank": rerank})) for way, (path, asked) in ways.items()}

    assert found == dict.fromkeys(ways, 0)


@pytest.mark.parametrize("mode", ["fts", "hybrid", "all"])
def test_a_phrase_is_found_where_the_text_index_keeps_positions_and_else_refused(
    mode: str, corpus: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _corpus(tmp_path, positions=True)
    phrase = {"q": "ship sails", "mode": mode, "phrase": "true"}
    with _search(corpus, monkeypatch) as client:
        refused = client.get("/api/search", params=phrase)
    with _search(tmp_path, monkeypatch) as client:
        found = client.get("/api/search", params=phrase)

    assert _told(refused) == (400, "this dataset's text index keeps no word positions, so it cannot find a phrase")
    assert _hits(found) > 0


def _described(**search: Any) -> dict[str, Any]:
    """The corpus's description, with ``search`` said of its search in place of what it says."""
    return _DESCRIPTOR | {"search": _DESCRIPTOR["search"] | search}


def _vectors_with(**changed: dict[str, str]) -> dict[str, Any]:
    """What the corpus's description says of its vectors, with ``changed`` said of some, by their mode."""
    vectors = _DESCRIPTOR["search"]["vectors"]
    return vectors | {mode: vectors[mode] | said for mode, said in changed.items()}


#: Each way of :data:`_WAYS`, and the ones only a description that names more offers.
_ASKED: Final = _WAYS | {
    "scene": ("/api/search", {"q": "ship", "mode": "scene"}),
}
_NO_WORDS: Final = "the searched text, the column words, is not in chunks"
_NO_MEANING: Final = "the vectors, the column sense, are not in chunks"
_NO_LOOK: Final = "the vectors, the column view, are not in frames"
_NO_SCENE: Final = "the vectors, the column place, are not in frames"
_NO_WAY: Final = "this dataset cannot be searched this way"


@pytest.mark.parametrize(
    ("descriptor", "refused"),
    [
        pytest.param(
            _described(fts={"table": "chunks", "column": "words"}), dict.fromkeys(("fts", "hybrid"), f"{_NO_WAY}: {_NO_WORDS}"), id="the text searched"
        ),
        pytest.param(
            _described(vectors=_vectors_with(semantic={"column": "sense"})),
            dict.fromkeys(("semantic", "hybrid"), f"{_NO_WAY}: {_NO_MEANING}"),
            id="the texts' vectors",
        ),
        pytest.param(
            _described(vectors=_vectors_with(scene={"caption_source": "said"})),
            {"scene_fts": f"{_NO_WAY}: the captions beside the vectors, the column said, are not in frames"},
            id="the captions beside the vectors",
        ),
        pytest.param(
            _described(fts=None, vectors=_vectors_with(semantic={"column": "sense"}, visual={"column": "view"}, scene={"column": "place"})),
            dict.fromkeys(("semantic", "hybrid"), f"{_NO_WAY}: {_NO_MEANING}")
            | {"visual": f"{_NO_WAY}: {_NO_LOOK}"}
            | dict.fromkeys(("scene", "scene_fts"), f"{_NO_WAY}: {_NO_SCENE}")
            | {"all": f"{_NO_WAY}: {_NO_MEANING}; {_NO_LOOK}; {_NO_SCENE}", "fts": "keyword search is not configured for this dataset"},
            id="all it ranks by",
        ),
    ],
)
def test_a_way_of_searching_whose_column_is_gone_is_refused_with_why_and_every_other_finds_the_rows(
    descriptor: dict[str, Any], refused: dict[str, str], tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _corpus(tmp_path, descriptor=descriptor)
    with _search(tmp_path, monkeypatch) as client:
        answers = {way: client.get(path, params=asked) for way, (path, asked) in _ASKED.items()}

    assert {way: _told(answer) for way, answer in answers.items()} == {way: (400, refused[way]) if way in refused else (200, "") for way in _ASKED}
    assert [way for way, answer in answers.items() if way not in refused and _hits(answer) == 0] == []


@pytest.mark.parametrize("door", ["GET", "POST"])
def test_a_text_too_long_to_search_for_is_refused_by_name(door: str, corpus: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    with _search(corpus, monkeypatch) as client:
        answers = [client.request(door, "/api/search", **{"params" if door == "GET" else "data": {"q": "x" * n, "mode": "fts"}}) for n in (4096, 4097)]

    assert [_told(answer) for answer in answers] == [(200, ""), (400, "the text to search for is longer than 4096 characters")]


@pytest.mark.parametrize("harm", [_lose, _damage, _serve_a_web_page_for_the_deletions])
def test_a_table_whose_files_are_gone_or_damaged_is_a_failure_that_asking_again_does_not_mend(
    harm: Callable[[lance.LanceDataset], None], tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    for table in _corpus(tmp_path):
        harm(table)
    with _search(tmp_path, monkeypatch) as client:
        answers = {
            (way, *narrowed): client.get(path, params={**asked, **narrowed}).status_code
            for way, (path, asked) in _WAYS.items()
            for narrowed in ({}, {"filter": _filter("pages", "0")})
        }

    assert answers == dict.fromkeys(answers, 500)


def test_a_ranking_whose_store_does_not_answer_is_asked_for_again_later(corpus: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    def away(*_asked: object, **_options: object) -> pa.Table:
        raise OSError("LanceError(IO): Generic S3 error: Error performing GET http://store/look in 2.1s - HTTP error: error sending request")

    monkeypatch.setattr(service, "keyword_search", away)
    monkeypatch.setattr(service, "vector_search", away)
    monkeypatch.setattr(frames, "keyword_search", away)
    monkeypatch.setattr(frames, "vector_search", away)
    with _search(corpus, monkeypatch) as client:
        answers = {way: client.get(path, params=asked).status_code for way, (path, asked) in _WAYS.items()}

    assert answers == dict.fromkeys(_WAYS, 503)


def test_an_all_search_that_loses_one_ranking_is_an_error(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Its other rankings would answer hits that look complete."""
    _chunks, frames = _corpus(tmp_path)
    _lose(frames)
    with _search(tmp_path, monkeypatch) as client:
        answer = client.get("/api/search", params={"q": "ship", "mode": "all"})

    assert _told(answer) == (500, "Internal Server Error")


def test_a_vector_space_declared_at_another_length_is_the_datasets_fault(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    search = _DESCRIPTOR["search"]
    spaces = search["vectors"] | {"short": {"table": "chunks", "column": "short", "dim": 4, "query_encoder": "text"}}
    _corpus(tmp_path, descriptor=_DESCRIPTOR | {"search": search | {"vectors": spaces}})
    with _search(tmp_path, monkeypatch) as client:
        answer = client.get("/api/search", params={"q": "ship", "mode": "all"})

    assert _told(answer) == (500, "Internal Server Error")


def test_an_empty_picture_is_no_picture_and_a_search_for_nothing_finds_nothing(corpus: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    empty = {"image": ("empty.png", b"", "image/png")}
    with _search(corpus, monkeypatch) as client:
        words = client.post("/api/search", data={"q": "ship", "mode": "fts"}, files=empty)
        nothing = client.post("/api/search", data={"mode": "visual"}, files=empty)
        a_filter_alone = client.get("/api/search", params={"filter": _filter("topic", "sea")})

    assert (_hits(words), _hits(nothing), _hits(a_filter_alone)) == (20, 0, 0)


def _picture(kind: str, side: int) -> bytes:
    sink = io.BytesIO()
    Image.new("L", (side, side)).save(sink, format=kind)
    return sink.getvalue()


def test_a_search_by_picture_ranks_the_frames_a_filter_admits_and_not_the_nearest_of_all(corpus: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    with _search(corpus, monkeypatch) as client:
        found = [
            _hits(
                client.post(
                    "/api/search",
                    params={"filter": _filter("doc_id", f"d{n}")},
                    data={"mode": "visual", "n": "1"},
                    files={"image": ("it.png", _picture("PNG", 64), "image/png")},
                )
            )
            for n in range(3)
        ]

    assert found == [1, 1, 1]


def test_a_picture_is_searched_with_though_a_table_was_given_a_column_since_the_last_search(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    chunks, _frames = _corpus(tmp_path)
    with _search(tmp_path, monkeypatch) as client:

        def found() -> int:
            return _hits(client.post("/api/search", data={"mode": "visual"}, files={"image": ("it.png", _picture("PNG", 64), "image/png")}))

        before = found()
        chunks.add_columns({"pier": "'north'"})
        after = found()

    assert (before, after) == (20, 20)


def test_a_file_that_is_no_picture_is_told_from_a_model_server_that_is_away(corpus: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """The picture is read first. One of 64 million pixels is a file of 100 KB: a JPEG can be read at an eighth of its size."""
    picture = _picture("PNG", 64)
    sent = [picture, _picture("JPEG", 8000), b"no picture", picture[: len(picture) // 2], _picture("EPS", 64), _picture("PNG", 13_400)]
    source = {"kind": "namespace", "name": "src", "impl": "dir", "properties": {"root": str(corpus)}}
    with refusing() as port:
        settings = {"WORKBENCH_SOURCES": [source], "WORKBENCH_DEFAULT_DATASET": "src~wh$corpus", "WORKBENCH_EMBED_URL": f"http://127.0.0.1:{port}"}
        with running("search", settings, monkeypatch) as client:
            answers = [client.post("/api/search", data={"mode": "visual"}, files={"image": ("it.png", file, "image/png")}) for file in sent]

    away = (503, "embedding service unavailable")
    no_picture = (400, "the file is not a picture that can be read: use a JPEG, PNG, WebP, AVIF, GIF, BMP or TIFF")
    damaged = (400, "the picture could not be read: it is damaged, or it needs more memory than a search may use. Try a smaller copy of it")
    too_large = (400, "the picture has too many pixels to search with: make it smaller and try again")
    assert [_told(answer) for answer in answers] == [away, away, no_picture, damaged, no_picture, too_large]


def test_a_filter_past_its_bound_is_refused_whichever_way_is_searched_and_before_a_model_is_asked(corpus: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(scans, "FILTER_READ_BYTES", 1)
    asked_of: list[str] = []
    with _search(corpus, monkeypatch) as client:
        cast("FastAPI", client.app).dependency_overrides[get_embedder] = lambda: lambda: asked_of.append("embedder")
        told = {way: _told(client.get(path, params={**asked, "filter": _filter("doc_id", "d1")})) for way, (path, asked) in _WAYS.items()}
        unfiltered = client.get("/api/search", params={"q": "ship", "mode": "fts"})

    assert {status for status, _ in told.values()} == {400}
    assert all("filtering reads 'doc_id' whole" in said and "past the 1 byte a filter may read" in said for _, said in told.values())
    assert (asked_of, _hits(unfiltered)) == ([], 20)


def test_a_filtered_search_ranks_in_the_pods_one_slot_until_its_time_is_up(corpus: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """A taken slot is asked for again for a moment, the query embedded once; a search with no filter takes none."""
    embedded: list[str] = []

    class Counted(_Embedder):
        def embed_text(self, texts: list[str], **asked: object) -> np.ndarray:
            embedded.extend(texts)
            return super().embed_text(texts, **asked)

    let_go = threading.Event()
    filtered = {"q": "ship", "mode": "hybrid", "filter": _filter("pages", "0")}
    monkeypatch.setattr(build_slots, "TURN_SECONDS", 0.2)
    with _search(corpus, monkeypatch) as client:
        app = cast("FastAPI", client.app)
        app.dependency_overrides[get_embedder] = lambda: Counted
        slots = app.state.resources.sort_slots = BuildSlots("sort or filter", scans.SCAN_SLOTS)
        with slots.acquire():
            busy, unfiltered = client.get("/api/search", params=filtered), client.get("/api/search", params={"q": "ship", "mode": "fts"})
        once = list(embedded)
        # A filtered search holds its slot until its memory is given back: held there, it runs past its time.
        monkeypatch.setattr(scans, "release_memory", lambda: let_go.wait(30))
        monkeypatch.setattr(scans, "FILTER_SECONDS", 0.05)
        late = client.get("/api/search", params=filtered)
        let_go.set()

    assert (busy.status_code, busy.headers.get("retry-after"), once, _hits(unfiltered)) == (503, "5", ["ship"], 20)
    assert _told(late) == (503, "this filtered search took longer than 0.05 s and was given up; filter by a column with an index")


def test_a_filtered_search_nobody_waits_for_ends_before_its_next_ranking(corpus: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    left, ended, ranked = threading.Event(), threading.Event(), list[str]()
    by_keyword, by_vector = service.keyword_search, service.vector_search

    def first(*asked: Any, **options: Any) -> pa.Table:
        ranked.append("keyword")
        assert left.wait(30)
        return by_keyword(*asked, **options)

    def second(*asked: Any, **options: Any) -> pa.Table:
        ranked.append("vector")
        return by_vector(*asked, **options)

    async def gone(_request: Request) -> bool:
        return True

    monkeypatch.setattr(service, "keyword_search", first)
    monkeypatch.setattr(service, "vector_search", second)
    monkeypatch.setattr(scans, "release_memory", ended.set)
    monkeypatch.setattr(Request, "is_disconnected", gone)
    with _search(corpus, monkeypatch) as client:
        answer = client.get("/api/search", params={"q": "ship", "mode": "all", "filter": _filter("pages", "0")})
        left.set()
        assert ended.wait(30)

    assert (answer.status_code, ranked) == (503, ["keyword"])


_STALLED: Final = "this search took longer than 0.2 s and was given up; "


@pytest.mark.parametrize("opens", [pytest.param(True, id="opening"), pytest.param(False, id="reading")])
@pytest.mark.parametrize(
    ("asked", "form"),
    [
        *(pytest.param({"q": "ship", "mode": mode}, None, id=mode) for mode in ("fts", "hybrid", "all")),
        pytest.param({"q": "ship", "mode": "fts", "corpus": "src~wh$corpus"}, None, id="datasets-together"),
        pytest.param({}, {"q": "ship", "mode": "fts"}, id="a-form"),
    ],
)
def test_a_search_of_storage_that_stopped_answering_is_given_up_in_time(
    corpus: Path, monkeypatch: pytest.MonkeyPatch, asked: dict[str, str], form: dict[str, str] | None, opens: bool
) -> None:
    with _search(corpus, monkeypatch) as client:

        def ask() -> Response:
            return client.get("/api/search", params=asked) if form is None else client.post("/api/search", params=asked, data=form)

        with stalled(monkeypatch, opens=opens):
            late = ask()
        after = ask()

    status, told = _told(late)
    assert (status, told.removeprefix("src~wh$corpus: ")) == (503, _STALLED + SLOW_STORE)
    assert _hits(after) == 20


@pytest.mark.parametrize(
    "asked",
    [
        pytest.param({"mode": "fts"}, id="their-captions"),
        pytest.param({"mode": "scene_fts", "rerank": "true"}, id="their-ranking-before-the-reranker"),
        pytest.param({"mode": "fts", "rerank": "true"}, id="their-captions-after-the-reranker"),
    ],
)
def test_a_search_whose_frames_stopped_answering_is_given_up_in_time(corpus: Path, monkeypatch: pytest.MonkeyPatch, asked: dict[str, str]) -> None:
    """The rows are read of one table, and what a scene search ranks and what completes a hit of another."""
    with _search(corpus, monkeypatch) as client, stalled(monkeypatch, table="frames"):
        cast("FastAPI", client.app).dependency_overrides[get_reranker] = lambda: _Reranker
        late = client.get("/api/search", params={"q": "ship", **asked})

    assert _told(late) == (503, _STALLED + SLOW_STORE)


@pytest.mark.parametrize("judged", [pytest.param(False, id="as-its-filter-is-judged"), pytest.param(True, id="as-it-ranks")])
def test_a_filtered_search_given_up_is_told_that_an_index_on_its_column_would_help(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, judged: bool) -> None:
    """A column's width, which a filter is judged by, is read of its table once."""
    _corpus(tmp_path)
    asked = {"q": "ship", "mode": "fts", "filter": _filter("topic", "sea")}
    with _search(tmp_path, monkeypatch) as client:
        if judged:
            assert client.get("/api/search", params=asked).status_code == 200
        with stalled(monkeypatch):
            late = client.get("/api/search", params=asked | {"n": "5"})

    assert _told(late) == (503, _STALLED + SLOW_FILTER)
