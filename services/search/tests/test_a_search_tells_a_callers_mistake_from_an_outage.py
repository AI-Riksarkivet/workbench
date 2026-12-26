"""What the person got wrong is answered 400 with the reason, and an outage is an error, never fewer hits."""

from __future__ import annotations

import io
import shutil
from collections.abc import Callable, Generator
from contextlib import contextmanager
from datetime import date, datetime
from pathlib import Path
from typing import Any, Final, cast

import lance
import numpy as np
import pyarrow as pa
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from httpx import Response
from PIL import Image

from search.api.dependencies import get_embedder
from search.core.rate_limit import limiter
from search.services.filter_mistakes import mistakes_refused
from tests.loopback import refusing
from tests.media_catalog import write_table
from tests.media_services import running
from workbench.exceptions import DomainError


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
    "browse": ("/api/search", {"topic": "sea"}),
}

#: A search that no caption answers, so that there is no row to apply a filter to.
_NO_CAPTION: Final = {"q": "zebra", "mode": "scene_fts"}

#: Filters that no search can use, each with what the person is told.
_REFUSED: Final = {
    # It does not parse.
    "text = = 'a'": "the filter does not parse at = (expected a column or a value)",
    "pages =": "the filter ends too soon (expected a column or a value)",
    "(pages = 1": "the filter ends too soon (expected AND, OR or a closing bracket)",
    "pages = 1 ORDER BY pages": "the filter does not parse at ORDER (expected AND, OR or a closing bracket)",
    "pages = 1) OR (pages = 0": "the filter closes a bracket that it never opened",
    f"{'(' * 100}pages = 1{')' * 100}": "the filter has too many brackets inside one another",
    "text = 'a": "a text in the filter has no closing quote",
    "`text = 'a'": "a column's name in the filter has no closing quote",
    "regexp_like(text, '(')": "a pattern in the filter does not parse: unclosed group",
    "regexp_replace(text, '(', 'a') = 'a'": "a pattern in the filter does not parse: unclosed group",
    "regexp_count(text, '(') = 1": "a pattern in the filter does not parse",
    # It names what is not there.
    "nosuch = 1": "the filter names a column that is not there: nosuch",
    '`the "2nd" page` = 1': 'the filter names a column that is not there: the "2nd" page',
    "part.nosuch = 1": "the filter names a field that is not there: nosuch",
    "topic_l0.x = 1": "the filter asks for a field of a column that has none",
    "nosuch(text) = 1": "the filter calls a function that is not there: nosuch",
    "lower(pages) = 'a'": "the filter calls lower with values it does not take",
    "arrow_cast(pages, 'Nosuch') = 1": "the filter names a type it cannot use: Nosuch",
    "CAST(pages AS nosuch) = 1": "the filter names a type it cannot use: nosuch",
    # It is no condition on a row.
    "pages + 1": "the filter is not a condition, true or false for each row",
    "count(*) > 1": "the filter asks for more than one row holds, such as a sum or a count",
    "pages IN (SELECT 1)": "a filter cannot hold pages IN (SELECT 1)",
    "text SIMILAR TO 'a'": "a filter cannot hold text SIMILAR TO 'a'",
    "text & 1 = 1": "a filter cannot hold &",
    "pages = $1": "a filter cannot hold $1",
    # It compares values of two kinds.
    "pages = 'a'": "the filter compares 'a' with a column that holds a whole number",
    "text = 1": "the filter compares 1 with a column that holds text, which a filter writes as 'like this'",
    "at > '2026-01-01'": "the filter compares '2026-01-01' with a column that holds a date and time, which a filter writes as timestamp '2026-01-31 12:00:00'",
    "day > '2026-01-01'": "the filter compares '2026-01-01' with a column that holds a date, which a filter writes as date '2026-01-31'",
    "meaning = 1": "the filter compares 1 with a column that holds a list",
    "text - 1 = 1": "the filter puts together values of different kinds",
    # It fails on a value.
    "CAST('abc' AS BIGINT) = pages": "the filter reads 'abc' as a whole number, which it is not",
    "CAST(text AS BIGINT) = 1": "the filter reads 'a ship sails' as a whole number, which it is not",
    "CAST(page AS BIGINT) = 1": f"the filter reads '{_PAGE[:60]}…' as a whole number, which it is not",
    "CAST(text AS TIMESTAMP) = at": "the filter reads 'a ship sails' as a date and time, which it is not",
    "to_date(text) = day": "the filter reads a text as a date, which it is not",
    "1 / pages = 1": "the filter divides by zero",
    "date_trunc('nosuch', at) = at": (
        "the filter cannot be worked out: Unsupported date_trunc granularity: 'nosuch'. Supported values are: "
        "microsecond, millisecond, second, minute, hour, day, week, month, quarte…"
    ),
    "date_part('nosuch', at) = 1": "the filter cannot be worked out: Date part 'nosuch' not supported",
    "decode(text, 'nosuch') = 'a'": (
        "the filter cannot be worked out: There is no built-in encoding named 'nosuch', currently supported encodings are: base64, base64pad, hex"
    ),
    "encode(text, 'nosuch') = 'a'": (
        "the filter cannot be worked out: There is no built-in encoding named 'nosuch', currently supported encodings are: base64, base64pad, hex"
    ),
    "chr(-1) = 'a'": "the filter cannot be worked out: invalid Unicode scalar value: -1",
    "chr(99999999) = 'a'": "the filter cannot be worked out: invalid Unicode scalar value: 99999999",
}


class _Embedder:
    """The embedding server's client, answering one vector whatever it is asked."""

    def embed_text(self, texts: list[str], **_: object) -> np.ndarray:
        return np.ones((len(texts), _DIM), np.float32)

    embed_image = embed_text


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


@pytest.mark.parametrize("way", _WAYS)
def test_a_filter_no_search_can_use_is_refused_with_what_is_wrong_with_it(way: str, corpus: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    path, asked = _WAYS[way]
    with _search(corpus, monkeypatch) as client:
        answers = {where: client.get(path, params={**asked, "where": where}) for where in _REFUSED}

    assert {where: _told(answer) for where, answer in answers.items()} == {where: (400, why) for where, why in _REFUSED.items()}


def test_a_mistaken_filter_is_refused_though_no_caption_is_found_to_apply_it_to(corpus: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    with _search(corpus, monkeypatch) as client:
        right, mistaken = (client.get("/api/search", params=_NO_CAPTION | {"where": where}) for where in ("pages = 0", "nosuch = 1"))

    assert _hits(right) == 0
    assert _told(mistaken) == (400, _REFUSED["nosuch = 1"])


@pytest.mark.parametrize("mode", ["fts", "semantic", "hybrid"])
def test_a_filter_that_fails_on_the_hits_it_is_applied_to_is_refused_too(mode: str, corpus: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Lance words the failure otherwise where a filter runs after the ranking."""
    where = "CAST(text AS BIGINT) = 1"
    with _search(corpus, monkeypatch) as client:
        answer = client.get("/api/search", params={"q": "ship", "mode": mode, "where": where, "prefilter": "false"})

    assert _told(answer) == (400, _REFUSED[where])


@pytest.mark.parametrize(("mode", "score"), [("fts", "_score"), ("semantic", "_distance")])
def test_only_a_filter_applied_to_the_hits_may_name_their_score(mode: str, score: str, corpus: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    asked = {"q": "ship", "mode": mode, "where": f"{score} >= 0"}
    with _search(corpus, monkeypatch) as client:
        of_the_hits, of_the_rows = (client.get("/api/search", params=asked | {"prefilter": prefilter}) for prefilter in ("false", "true"))

    assert _hits(of_the_hits) == 20
    assert _told(of_the_rows) == (400, f"the filter names a column that is not there: {score}")


@pytest.mark.parametrize("rerank", ["false", "true"])
def test_a_search_that_finds_nothing_answers_no_row(rerank: str, corpus: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    ways = _WAYS | {"no caption": ("/api/search", _NO_CAPTION)}
    with _search(corpus, monkeypatch) as client:
        found = {way: _hits(client.get(path, params={**asked, "where": "pages = 99", "rerank": rerank})) for way, (path, asked) in ways.items()}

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
    "narrowed": ("/api/search", {"q": "ship", "mode": "semantic", "kind": "letter"}),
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
            dict.fromkeys(("semantic", "hybrid", "narrowed"), f"{_NO_WAY}: {_NO_MEANING}"),
            id="the texts' vectors",
        ),
        pytest.param(
            _described(vectors=_vectors_with(scene={"caption_source": "said"})),
            {"scene_fts": f"{_NO_WAY}: the captions beside the vectors, the column said, are not in frames"},
            id="the captions beside the vectors",
        ),
        pytest.param(
            _described(filterable=["topic", "kind"]),
            {"narrowed": "the search cannot be narrowed by kind: the filter kind is not in chunks"},
            id="a filter",
        ),
        pytest.param(
            _described(fts=None, vectors=_vectors_with(semantic={"column": "sense"}, visual={"column": "view"}, scene={"column": "place"})),
            dict.fromkeys(("semantic", "hybrid", "narrowed"), f"{_NO_WAY}: {_NO_MEANING}")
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
def test_a_table_whose_files_are_gone_or_damaged_is_an_outage(
    harm: Callable[[lance.LanceDataset], None], tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The filter is right, so nobody is told to mend it."""
    for table in _corpus(tmp_path):
        harm(table)
    with _search(tmp_path, monkeypatch) as client:
        answers = {way: client.get(path, params={**asked, "where": "pages = 0"}).status_code for way, (path, asked) in _WAYS.items()}

    assert answers == dict.fromkeys(_WAYS, 500) | dict.fromkeys(("visual", "scene_fts"), 503)


def test_a_right_filter_is_not_refused_where_planning_it_meets_a_store_that_is_away(tmp_path: Path) -> None:
    """Planning reads the table's list of indexes, where a manifest of many fragments left it out of the open."""
    uri = str(tmp_path / "many.lance")
    lance.write_dataset(pa.table({"pages": range(400)}), uri, max_rows_per_file=2).create_scalar_index("pages", index_type="BTREE")
    rows = lance.dataset(uri, session=lance.Session())
    shutil.rmtree(uri)

    with pytest.raises(Exception, match="Not found") as failed, mistakes_refused(rows, "pages = 1"):
        pytest.fail("the search was run")

    assert not isinstance(failed.value, DomainError)


def test_an_all_search_that_loses_one_ranking_is_an_error(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Its other rankings would answer hits that look complete."""
    _chunks, frames = _corpus(tmp_path)
    _lose(frames)
    with _search(tmp_path, monkeypatch) as client:
        answer = client.get("/api/search", params={"q": "ship", "mode": "all"})

    assert _told(answer) == (503, "the frames could not be ranked")


def test_a_vector_space_declared_at_another_length_is_the_datasets_fault(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    search = _DESCRIPTOR["search"]
    spaces = search["vectors"] | {"short": {"table": "chunks", "column": "short", "dim": 4, "query_encoder": "text"}}
    _corpus(tmp_path, descriptor=_DESCRIPTOR | {"search": search | {"vectors": spaces}})
    with _search(tmp_path, monkeypatch) as client:
        answer = client.get("/api/search", params={"q": "ship", "mode": "all", "where": "pages = 0"})

    assert _told(answer) == (500, "Internal Server Error")


def test_a_filter_on_a_column_that_only_the_rows_have_narrows_a_search_by_picture(corpus: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    with _search(corpus, monkeypatch) as client:
        hits = [_hits(client.get("/api/search", params={"q": "ship", "mode": "visual", "where": f"topic_l0 = '{topic}'"})) for topic in ("sea", "land")]

    assert hits[0] > 0
    assert hits[1] == 0


def test_an_empty_picture_is_no_picture(corpus: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """What the form answered is kept for everyone who lists the topic after it."""
    with _search(corpus, monkeypatch) as client:
        with_an_empty_file = client.post("/api/search", data={"topic": "sea"}, files={"image": ("empty.png", b"", "image/png")})
        after_it = client.get("/api/search", params={"topic": "sea"})

    assert (_hits(with_an_empty_file), _hits(after_it)) == (20, 20)


def _picture(kind: str, side: int) -> bytes:
    sink = io.BytesIO()
    Image.new("L", (side, side)).save(sink, format=kind)
    return sink.getvalue()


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
