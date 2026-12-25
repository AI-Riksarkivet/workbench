"""What a column must be for each role a description gives it (`workbench.lancekit.descriptor.validate_descriptor`).

A column of another type fails the view that reads it, so the description is refused when it is loaded, by the role, the
column, what it is and what it must be. A column a view reads, if oddly, is let be: a refusal takes every view of the
dataset away. The tables are written and opened by Lance, so each type is named as a dataset's own facts name it.
"""

from __future__ import annotations

import copy
import datetime as dt
from decimal import Decimal
from pathlib import Path
from typing import Any, Final

import lance
import numpy as np
import pyarrow as pa
import pytest

from workbench.lancekit.descriptor import DatasetDescriptor, Declared, validate_descriptor
from workbench.lancekit.introspect import TableInfo, dataset_info


#: A column of each kind, one value in each.
_KINDS: Final[dict[str, pa.Array]] = {
    "word": pa.array(["a"]),
    "name": pa.array(["a"]).dictionary_encode(),
    "whole": pa.array([1], pa.int64()),
    "real": pa.array([0.5], pa.float64()),
    "half": pa.array([np.float16(0.5)], pa.float16()),
    "money": pa.array([Decimal("1.50")]),
    "day": pa.array([dt.date(2026, 1, 31)]),
    "moment": pa.array([dt.datetime(2026, 1, 31, 12, tzinfo=dt.UTC)]),
    "hour": pa.array([dt.time(12)]),
    "length": pa.array([dt.timedelta(seconds=1)]),
    "yes": pa.array([True]),
    "tags": pa.array([["a"]]),
    "part": pa.array([{"a": 1}]),
    "parts": pa.array([[{"a": 1}]]),
    "pairs": pa.array([[("a", 1)]], pa.map_(pa.string(), pa.int64())),
    "raw": pa.array([b"a"]),
    "json": pa.array(['{"a": 1}'], pa.json_()),
    "vector": pa.array([[0.0, 1.0]], pa.list_(pa.float32(), 2)),
    "picture": lance.blob_array([b"a"]),
    "tensor": pa.FixedShapeTensorArray.from_numpy_ndarray(np.zeros((1, 2, 2), np.float32)),
    "pictures": pa.ListArray.from_arrays(pa.array([0, 1], pa.int32()), lance.blob_array([b"a"]), type=pa.list_(lance.blob_field("item"))),
}

_DESCRIPTION: Final[dict[str, Any]] = {
    "identity": {"key_fields": ["doc_id", "part_no"]},
    "document": {"table": "films", "media_blob": "picture", "mime": "word", "thumbnail": "picture", "thumbnail_mime": "word"},
    "frames": {"thumbnail": "raw", "thumbnail_mime": "word"},
    "time": {"start": "start", "end": "end"},
    "display": {"title": ["word"], "body": "word", "caption": "word", "metadata": [{"field": "whole", "label": "Pages"}]},
    "search": {"row_table": "lines", "fts": {"table": "lines", "column": "word"}, "filterable": ["word", "topic"]},
    "atlas": [{"name": "map", "table": "lines", "x": "real", "y": "real", "cluster": "whole", "channels": [{"name": "kind", "column": "word"}]}],
    "capabilities": {
        "frames": "frames.picture",
        "captions": "frames.word",
        "alignments": "lines.word",
        "diarization": "turns",
        "topics": "tree.word",
    },
}


def _facts(folder: Path, name: str, table: pa.Table) -> TableInfo:
    return dataset_info(lance.write_dataset(table, str(folder / f"{name}.lance"), data_storage_version="2.2"), name)


@pytest.fixture(scope="module")
def tables(tmp_path_factory: pytest.TempPathFactory) -> dict[str, TableInfo]:
    """A table of items, of documents, of frames, of speaker turns and of a topic tree, each with a column of every kind."""
    layers = {"layer_0": ["a"], "layer_1": [["a"]]}
    held = pa.table({"doc_id": ["d1"], "part_no": pa.array([1], pa.int32()), "start": [0.0], "end": [1.0], **layers, **_KINDS})
    turns = {"doc_id": ["d1"], "turn_id": [0], "speaker_label": ["A"], "start": [0.0], "end": [1.0]}
    counts = {"layers": [1], "n_chunks": [1], "hierarchy": ["{}"]}
    folder = tmp_path_factory.mktemp("described")
    made = {
        "lines": held,
        "films": held,
        "frames": held,
        "turns": pa.table(turns),
        "turns of text": pa.table({**turns, "start": ["0.0"], "doc_id": [0.5]}),
        "turns to a half": pa.table({**turns, "end": _KINDS["half"]}),
        "tree": pa.table({**counts, **_KINDS}),
        "tree of words": pa.table({**counts, "layers": ["one"], "n_chunks": _KINDS["day"]}),
    }
    return {name: _facts(folder, name, table) for name, table in made.items()}


def _changed(path: str, value: object) -> Declared:
    description = copy.deepcopy(_DESCRIPTION)
    held: Any = description
    *steps, last = [int(step) if step.isdigit() else step for step in path.split("/")]
    for step in steps:
        held = held[step]
    held[last] = value
    return Declared.model_validate(description)


#: Each role on a column it cannot be read from, and what is said of it.
_REFUSED: Final[dict[str, tuple[str, object, str]]] = {
    "item-key": ("identity/key_fields", ["doc_id", "real"], "identity: lines.real, an item key, is double, not text or a whole number"),
    "document-key": ("identity/doc_key", "day", "identity: lines.day, the document key, is date32[day], not text or a whole number"),
    "no-document-key": ("identity/doc_key", "gone", "document key 'gone' missing from 'films'"),
    "no-document-of-an-item": ("identity/doc_key", "gone", "document key 'gone' missing from 'lines'"),
    "start": ("time/start", "word", "time: lines.word, the start, is string, not a whole number, a float or a double"),
    "end": ("time/end", "half", "time: lines.half, the end, is halffloat, not a whole number, a float or a double"),
    "start-of-digits": ("time/start", "money", "time: lines.money, the start, is decimal128(3, 2), not a whole number, a float or a double"),
    "no-start": ("time/start", "gone", "time.start 'gone' is not a column of 'lines'"),
    "title": ("display/title", ["part"], "display: lines.part, a title, is struct<a: int64>, not a value that reads as text"),
    "body": ("display/body", "tags", "display: lines.tags, the body, is list<item: string>, not a single value that reads as text"),
    "caption": ("display/caption", "pairs", "display: lines.pairs, the caption, is map<string, int64>, not a value that reads as text"),
    "detail": (
        "display/metadata",
        [{"field": "parts", "label": "x"}],
        "display: films.parts, a detail, is list<item: struct<a: int64>>, not a value that reads as text",
    ),
    "picture-as-detail": ("display/metadata", [{"field": "picture", "label": "x"}], "display: films.picture, a detail, is"),
    "pictures-as-title": ("display/title", ["pictures"], "display: lines.pictures, a title, is list<item: extension<"),
    "media-type": ("document/mime", "whole", "document: films.whole, the media type, is int64, not text"),
    "thumbnail": ("document/thumbnail", "word", "document: films.word, the thumbnail, is string, not a blob or a binary column"),
    "thumbnail-type": ("document/thumbnail_mime", "tags", "document: films.tags, the thumbnail's media type, is list<item: string>, not text"),
    "full-text": ("search/fts/column", "whole", "search 'default': lines.whole, the text searched, is int64, not plain text"),
    "full-text-of-names": (
        "search/fts/column",
        "name",
        "search 'default': lines.name, the text searched, is dictionary<values=string, indices=int32, ordered=0>, not plain text",
    ),
    "frame-caption": (
        "search/vectors",
        {"scene": {"table": "frames", "column": "vector", "dim": 2, "query_encoder": "image", "caption_source": "whole"}},
        "search 'default': frames.whole, the caption of 'scene', is int64, not plain text",
    ),
    "no-frame-caption": (
        "search/vectors",
        {"scene": {"table": "frames", "column": "vector", "dim": 2, "query_encoder": "image", "caption_source": "gone"}},
        "vector binding 'scene': frames.gone missing",
    ),
    "filter": ("search/filterable", ["tags"], "search 'default': lines.tags, a filter, is list<item: string>, not a value a filter compares"),
    "x": ("atlas/0/x", "word", "atlas space 'map': lines.word, the x, is string, not a number"),
    "x-of-moments": ("atlas/0/x", "moment", "atlas space 'map': lines.moment, the x, is timestamp[us, tz=UTC], not a number"),
    "y": ("atlas/0/y", "vector", "atlas space 'map': lines.vector, the y, is fixed_size_list<item: float>[2], not a number"),
    "groups": ("atlas/0/cluster", "real", "atlas space 'map': lines.real, the groups, is double, not a whole number"),
    "points-of-no-document": ("atlas/0/table", "tree", "atlas space 'map': column 'doc_id' missing from 'tree'"),
    "colour": (
        "atlas/0/channels",
        [{"name": "kind", "column": "pairs"}],
        "atlas space 'map': lines.pairs, the colour 'kind', is map<string, int64>, not a single value that reads as text",
    ),
    "colour-of-tensors": (
        "atlas/0/channels",
        [{"name": "kind", "column": "tensor"}],
        "atlas space 'map': lines.tensor, the colour 'kind', is extension<arrow.fixed_shape_tensor",
    ),
    "colour-of-the-broadest-layer": (
        "atlas/0/channels",
        [{"name": "topic", "broadest_prefix": "layer_"}],
        "atlas space 'map': lines.layer_1, the colour 'topic', is list<item: string>, not a single value that reads as text",
    ),
    # A map, and a colour of one, is chosen by its name.
    "a-map-twice": (
        "atlas",
        [{"name": "map", "table": "lines", "x": "real", "y": "real"}, {"name": "map", "table": "lines", "x": "whole", "y": "whole"}],
        "atlas space 'map' is declared twice",
    ),
    "a-colour-twice": (
        "atlas/0/channels",
        [{"name": "kind", "column": "word"}, {"name": "kind", "column": "day"}],
        "atlas space 'map': the colour 'kind' is declared twice",
    ),
    "frames": ("capabilities/frames", "frames.word", "frames: frames.word, a frame's picture, is string, not a blob or a binary column"),
    "frame-thumbnail": ("frames/thumbnail", "word", "frames: frames.word, a frame's thumbnail, is string, not a blob or a binary column"),
    "frame-thumbnail-type": ("frames/thumbnail_mime", "tags", "frames: frames.tags, the thumbnail's media type, is list<item: string>, not text"),
    "no-frame-thumbnail": ("frames/thumbnail", "gone", "frames.thumbnail 'gone' is not a column of 'frames'"),
    "thumbnail-of-no-frames": ("capabilities", {}, "frames.thumbnail 'raw' is of no table: the frames capability names none"),
    "captions": ("capabilities/captions", "frames.part", "captions: frames.part, a frame's caption, is struct<a: int64>, not a value that reads as text"),
    "alignments": (
        "capabilities/alignments",
        "lines.tags",
        "alignments: lines.tags, the word timings, is list<item: string>, not JSON or a list of timed words",
    ),
    "turns": (
        "capabilities/diarization",
        "turns of text",
        "diarization: turns of text.start, the start of a turn, is string, not a whole number, a float or a double",
    ),
    "turns-of": (
        "capabilities/diarization",
        "turns of text",
        "diarization: turns of text.doc_id, the document of a turn, is double, not text or a whole number",
    ),
    "topics": ("capabilities/topics", "tree.vector", "topics: tree.vector, the topic tree, is fixed_size_list<item: float>[2], not JSON"),
    "topic-layers": ("capabilities/topics", "tree of words", "topics: tree of words.layers, how many layers it has, is string, not a number"),
    "topic-chunks": ("capabilities/topics", "tree of words", "topics: tree of words.n_chunks, how many chunks it counts, is date32[day], not a number"),
}


@pytest.mark.parametrize(("path", "value", "why"), [pytest.param(*said, id=role) for role, said in _REFUSED.items()])
def test_a_role_on_a_column_its_view_cannot_read_is_refused_by_name(tables: dict[str, TableInfo], path: str, value: object, why: str) -> None:
    problems = validate_descriptor(_changed(path, value), tables)

    assert [problem[: len(why)] for problem in problems if problem.startswith(why)] == [why], problems


@pytest.mark.parametrize(
    ("path", "value"),
    [
        pytest.param("identity/key_fields", ["name", "part_no"], id="a key of names"),
        pytest.param("time/start", "whole", id="a start in whole seconds"),
        # Written out as the app writes them, if oddly.
        pytest.param("display/title", ["whole", "tags", "vector", "moment", "json"], id="a title that is no text"),
        # A cell of plain bytes is answered as none, and named, by every list of rows.
        pytest.param("display/metadata", [{"field": "raw", "label": "x"}], id="a detail that is bytes"),
        pytest.param("display/body", "whole", id="a body that is a number"),
        pytest.param("display/caption", "day", id="a caption that is a date"),
        # A title, a detail and a filter are read in the tables that hold them, and left out where none does.
        pytest.param("display/title", ["gone"], id="a title no table holds"),
        pytest.param("display/metadata", [{"field": "gone", "label": "x"}], id="a detail no table holds"),
        pytest.param("search/filterable", ["gone", "day", "yes", "hour"], id="a filter the table lacks, and filters of other kinds"),
        pytest.param("search/fts/column", "tags", id="a list of texts searched"),
        pytest.param("document/thumbnail", "raw", id="a thumbnail in a plain binary column"),
        pytest.param("atlas/0/x", "whole", id="an x of whole numbers"),
        pytest.param("atlas/0/y", "money", id="a y of decimals"),
        pytest.param("atlas/0/x", "half", id="an x of half floats"),
        pytest.param("atlas/0/channels", [{"name": "kind", "column": "moment"}], id="a colour by moments"),
        pytest.param("capabilities/alignments", "lines.parts", id="timed words as a list of structs"),
        # Turns are ordered by their start alone, which no half float can be.
        pytest.param("capabilities/diarization", "turns to a half", id="turns that end at half floats"),
        pytest.param("capabilities/topics", "tree.json", id="a topic tree in a JSON column"),
        pytest.param("capabilities/topics", "tree.part", id="a topic tree as a struct"),
        # A capability's table or column that is not there yet is a capability not offered, and no fault.
        pytest.param("capabilities/frames", "frames.gone", id="frames not extracted yet"),
        pytest.param("capabilities/diarization", "gone", id="speaker turns not made yet"),
    ],
)
def test_a_role_a_view_reads_if_oddly_is_let_be(tables: dict[str, TableInfo], path: str, value: object) -> None:
    assert validate_descriptor(_changed(path, value), tables) == []


def test_a_column_named_twice_as_a_detail_or_in_the_key_is_read_once() -> None:
    """What lists an item's details, or its key, holds each by its column."""
    pages, leaves = {"field": "whole", "label": "Pages"}, {"field": "whole", "label": "Leaves"}

    details = _changed("display/metadata", [pages, {"field": "word", "label": "Word"}, leaves]).display.metadata
    key = _changed("identity/key_fields", ["doc_id", "part_no", "doc_id"]).identity.key_fields

    assert ([detail.label for detail in details], key) == (["Pages", "Word"], ["doc_id", "part_no"])


def test_a_capability_whose_table_lacks_a_column_its_view_reads_is_not_offered(tables: dict[str, TableInfo]) -> None:
    """The speakers' lane and the topic tree each read columns of their own beside the one a description names."""
    named = {"diarization": "turns", "topics": "tree.word", "captions": "frames.word"}
    elsewhere = {"diarization": "tree", "topics": "turns.speaker_label", "captions": "frames.gone"}

    def offered(capabilities: dict[str, str]) -> dict[str, bool]:
        described = DatasetDescriptor(id="d", source="s", kind="rask", tables=tables, declared=_changed("capabilities", capabilities))
        return {name: described.capability_available(name) for name in capabilities}

    assert (offered(named), offered(elsewhere)) == (dict.fromkeys(named, True), dict.fromkeys(elsewhere, False))
