"""What of a description its dataset's tables hold (`workbench.lancekit.descriptor.fit_descriptor`).

A role on a column that is gone, or of a kind its views cannot read, is left out by itself, and said by the role in words
a person reads. The table of the items, their key and their documents are what every other role rests on: without one of
them the description is not used at all. The tables are written and opened by Lance, so each type is named as a dataset's
own facts name it.
"""

from __future__ import annotations

import copy
import datetime as dt
from decimal import Decimal
from typing import Any, Final

import lance
import numpy as np
import pyarrow as pa
import pytest

from workbench.lancekit.descriptor import Declared, fit_descriptor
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

_FRAMES: Final = {"table": "frames", "column": "vector", "dim": 2, "query_encoder": "text", "caption_source": "word"}
_DESCRIPTION: Final[dict[str, Any]] = {
    "identity": {"key_fields": ["doc_id", "part_no"]},
    "document": {
        "table": "films",
        "media_blob": "picture",
        "mime": "word",
        "thumbnail": "picture",
        "thumbnail_mime": "word",
        "time_base": {"num": "part_no", "den": "part_no"},
    },
    "frames": {"thumbnail": "raw", "thumbnail_mime": "word"},
    "time": {"start": "start", "end": "end"},
    "display": {"title": ["word"], "body": "word", "caption": "word", "metadata": [{"field": "whole", "label": "Pages"}]},
    "searches": [{"row_table": "lines", "fts": {"table": "lines", "column": "word"}, "vectors": {"scene": _FRAMES}, "filterable": ["word", "topic"]}],
    "atlas": [{"name": "map", "table": "lines", "x": "real", "y": "real", "cluster": "whole", "channels": [{"name": "kind", "column": "word"}]}],
    "sampling": {"scores": {"table": "lines", "column": "real", "model": "m"}, "embeddings": {"table": "lines", "column": "vector"}},
    "capabilities": {
        "frames": "frames.picture",
        "captions": "frames.word",
        "alignments": "lines.word",
        "diarization": "turns",
        "topics": "tree.word",
    },
}
_AN_ATLAS: Final = {"name": "map", "table": "lines", "x": "whole", "y": "whole"}

type _Changes = dict[str, object]


@pytest.fixture(scope="module")
def tables(tmp_path_factory: pytest.TempPathFactory) -> dict[str, TableInfo]:
    """A table of items, of documents, of frames, of speaker turns and of a topic tree, each with a column of every kind,
    and others that lack a column, or hold one, that some view would trip on."""
    key = {"doc_id": ["d1"], "part_no": pa.array([1], pa.int32())}
    held = pa.table({**key, "start": [0.0], "end": [1.0], "topic_l0": ["a"], "layer_0": ["a"], "layer_1": [["a"]], "frame_idx": [0], **_KINDS})
    turns = {"doc_id": ["d1"], "turn_id": [0], "speaker_label": ["A"], "start": [0.0], "end": [1.0]}
    counts = {"layers": [1], "n_chunks": [1], "hierarchy": ["{}"]}
    made = {
        "lines": held,
        "films": held,
        "frames": held,
        "loose frames": held.drop_columns(["part_no"]),
        "frames of no order": held.drop_columns(["frame_idx"]),
        "ranked": held.append_column("_distance", pa.array(["near"])),
        "scored": held.append_column("_score", pa.array([0.5], pa.float32())),
        "untold": held.drop_columns(["topic_l0"]),
        "untold broadly": held.rename_columns({"topic_l0": "topic_l1"}),
        "turns": pa.table(turns),
        "turns of text": pa.table({**turns, "start": ["0.0"], "doc_id": [0.5]}),
        "turns to a half": pa.table({**turns, "end": _KINDS["half"]}),
        "tree": pa.table({**counts, **_KINDS}),
        "tree of words": pa.table({**counts, "layers": ["one"], "n_chunks": _KINDS["day"]}),
    }
    folder = tmp_path_factory.mktemp("described")
    return {name: dataset_info(lance.write_dataset(table, str(folder / f"{name}.lance"), data_storage_version="2.2"), name) for name, table in made.items()}


def _described(changes: _Changes) -> Declared:
    """`_DESCRIPTION` with the value at each path of ``changes`` in place of its own; ``...`` takes a key away."""
    description = copy.deepcopy(_DESCRIPTION)
    for path, value in changes.items():
        held: Any = description
        *steps, last = [int(step) if step.isdigit() else step for step in path.split("/")]
        for step in steps:
            held = held[step]
        if value is ...:
            del held[last]
        else:
            held[last] = copy.deepcopy(value)
    return Declared.model_validate(description)


#: Each role on a column it cannot be read from: the change, what is said, and the description without that role.
_LEFT_OUT: Final[dict[str, tuple[_Changes, dict[str, str], _Changes]]] = {
    "start": ({"time/start": "word"}, {"search.time": "the start, the column word, holds text, not numbers"}, {"time": None}),
    "end": (
        {"time/end": "half"},
        {"search.time": "the end, the column half, holds numbers of a type that cannot be read here (halffloat)"},
        {"time": None},
    ),
    "start-and-end-gone": (
        {"time": {"start": "from", "end": "to"}},
        {"search.time": "the start, the column from, is not in lines; the end, the column to, is not in lines"},
        {"time": None},
    ),
    "title": (
        {"display/title": ["part", "word"]},
        {"search.title": "the title part of lines holds values of several parts, not values that can be written out"},
        {"display/title": ["word"]},
    ),
    "titles-gone": (
        {"display/title": ["a", "word", "b"]},
        {"search.title": "the titles a and b are not in lines or films"},
        {"display/title": ["word"]},
    ),
    "body": (
        {"display/body": "tags"},
        {"search.body": "the body text, the column tags, holds lists, not single values"},
        {"display/body": None},
    ),
    "caption": (
        {"display/caption": "pairs"},
        {"search.caption": "the caption, the column pairs, holds pairs of names and values, not values that can be written out"},
        {"display/caption": None},
    ),
    "caption-gone": (
        {"display/caption": "gone", "searches/0/vectors": {}, "capabilities/captions": ...},
        {"search.caption": "the caption, the column gone, is not in lines"},
        {"display/caption": None, "searches/0/vectors": {}, "capabilities/captions": ...},
    ),
    "detail": (
        {"display/metadata": [{"field": "parts", "label": "Parts"}, {"field": "whole", "label": "Pages"}]},
        {"search.metadata": "the detail parts of lines holds lists of values of several parts, not values that can be written out"},
        {},
    ),
    "pictures-as-title": (
        {"display/title": ["pictures", "word"]},
        {"search.title": "the title pictures of lines holds lists of media, not values that can be written out"},
        {},
    ),
    "media-type": (
        {"document/mime": "whole"},
        {"document.mime": "the media type, the column whole, holds whole numbers, not text"},
        {"document/mime": None},
    ),
    "thumbnail": (
        {"document/thumbnail": "word"},
        {"document.thumbnail": "the thumbnail, the column word, holds text, not pictures"},
        {"document/thumbnail": None},
    ),
    "thumbnail-type": (
        {"document/thumbnail_mime": "gone"},
        {"document.thumbnail_mime": "the media type of the thumbnail, the column gone, is not in films"},
        {"document/thumbnail_mime": None},
    ),
    "frame-rate": (
        {"document/time_base/num": "whole"},
        {"document.time_base": "the frame or sample rate, the column whole, holds numbers of a type that cannot be read here (int64)"},
        {"document/time_base": None},
    ),
    "full-text": (
        {"searches/0/fts/column": "gone"},
        {"search.fts": "the searched text, the column gone, is not in lines"},
        {"searches/0/fts": None},
    ),
    "full-text-of-names": (
        {"searches/0/fts/column": "name"},
        {"search.fts": "the searched text, the column name, holds text from a fixed list, not plain text"},
        {"searches/0/fts": None},
    ),
    # Lance's keyword search of JSON takes a path, a type and a value, and refuses a person's words.
    "full-text-of-json": (
        {"searches/0/fts/column": "json"},
        {"search.fts": "the searched text, the column json, holds JSON, not plain text"},
        {"searches/0/fts": None},
    ),
    "full-text-elsewhere": (
        {"searches/0/fts/table": "frames"},
        {"search.fts": "the searched text is read from frames, and a search by words reads the table of the items, lines"},
        {"searches/0/fts": None},
    ),
    "full-text-scored-by-the-table-itself": (
        {"searches/0/row_table": "scored", "searches/0/fts/table": "scored", "capabilities/alignments": "scored.word"},
        {"search.fts": "the searched text is read from scored, which has a column of its own called _score, the name Lance gives what it ranks rows by"},
        {"searches/0/row_table": "scored", "searches/0/fts": None, "capabilities/alignments": "scored.word"},
    ),
    "filters": (
        {"searches/0/filterable": ["a", "tags", "b", "day", "topic"]},
        {"search.filterable": "the filters a and b are not in lines; the filter tags holds lists, not values a filter can compare"},
        {"searches/0/filterable": ["day", "topic"]},
    ),
    "filter-by-topic": (
        {"searches/0/row_table": "untold", "searches/0/fts/table": "untold", "capabilities/alignments": "untold.word"},
        {"search.filterable": "the filter by topic reads the columns topic_l0, topic_l1 and so on, and untold has none of them"},
        {"searches/0/row_table": "untold", "searches/0/fts/table": "untold", "capabilities/alignments": "untold.word", "searches/0/filterable": ["word"]},
    ),
    "filter-by-topic-with-a-layer-gone": (
        {"searches/0/row_table": "untold broadly", "searches/0/fts": None, "capabilities/alignments": "untold broadly.word"},
        {"search.filterable": "the filter by topic, the column topic_l0, is not in untold broadly"},
        {
            "searches/0/row_table": "untold broadly",
            "searches/0/fts": None,
            "capabilities/alignments": "untold broadly.word",
            "searches/0/filterable": ["word"],
        },
    ),
    "vectors": (
        {"searches/0/vectors/scene/column": "gone"},
        {"vectors.frames.gone": "the vectors, the column gone, are not in frames"},
        {"searches/0/vectors": {}},
    ),
    "vectors-of-another-length": (
        {"searches/0/vectors/scene/dim": 4},
        {"vectors.frames.vector": "the vectors, the column vector, hold vectors of 2 numbers, not of 4"},
        {"searches/0/vectors": {}},
    ),
    "vectors-of-no-item": (
        {"searches/0/vectors/scene/table": "loose frames"},
        {"vectors.loose frames.vector": "the vectors are read from loose frames, which has no column part_no (of the item key)"},
        {"searches/0/vectors": {}},
    ),
    "vectors-ranked-by-the-table-itself": (
        {"searches/0/vectors/scene/table": "ranked"},
        {
            "vectors.ranked.vector": "the vectors are read from ranked, which has a column of its own called _distance, the name Lance gives what it ranks rows by"
        },
        {"searches/0/vectors": {}},
    ),
    "captions-beside-vectors": (
        {"searches/0/vectors/scene/caption_source": "whole"},
        {"vectors.frames.vector": "the captions beside the vectors, the column whole, hold whole numbers, not plain text"},
        {"searches/0/vectors/scene/caption_source": None},
    ),
    "x": (
        {"atlas/0/x": "word"},
        {"search.atlas_x": "the x column of the atlas, word, holds text, not numbers"},
        {"atlas": []},
    ),
    "y": (
        {"atlas/0/y": "gone"},
        {"search.atlas_y": "the y column of the atlas, gone, is not in lines"},
        {"atlas": []},
    ),
    "groups": (
        {"atlas/0/cluster": "real"},
        {"search.atlas_cluster": "the cluster column of the atlas, real, holds numbers with decimals, not whole numbers"},
        {"atlas/0/cluster": None},
    ),
    "points-of-no-document": (
        {"atlas/0/table": "tree"},
        {"atlas.map": "the atlas is read from tree, which has no column doc_id (the document key)"},
        {"atlas": []},
    ),
    "colour": (
        {"atlas/0/channels": [{"name": "kind", "column": "word"}, {"name": "pair", "column": "pairs"}]},
        {"atlas.map": 'the colour "pair" of the atlas, the column pairs, holds pairs of names and values, not single values'},
        {},
    ),
    "a-topic-of-the-items": (
        {"atlas/0/channels": [{"name": "kind", "column": "word"}, {"name": "theme", "column": "gone"}], "atlas/0/topics": ["theme", "kind"]},
        {"search.atlas_topics": 'the topic "theme" of the atlas, the column gone, is not in lines'},
        {"atlas/0/topics": ["kind"]},
    ),
    "topics-that-are-no-topics": (
        {
            "atlas/0/channels": [{"name": "kind", "column": "word"}, {"name": "pages", "column": "whole"}],
            "atlas/0/topics": ["mood", "pages", "kind"],
        },
        {
            "search.atlas_topics": 'the topic "mood" of the atlas is none of its colours; the topic "pages" of the atlas, the column whole, holds whole numbers, not text'
        },
        {"atlas/0/channels": [{"name": "kind", "column": "word"}, {"name": "pages", "column": "whole"}], "atlas/0/topics": ["kind"]},
    ),
    "colour-of-tensors": (
        {"atlas/0/channels": [{"name": "kind", "column": "word"}, {"name": "grid", "column": "tensor"}]},
        {"atlas.map": 'the colour "grid" of the atlas, the column tensor, holds grids of numbers, not single values'},
        {},
    ),
    "colour-of-the-broadest-layer": (
        {
            "atlas/0/channels": [
                {"name": "kind", "column": "word"},
                {"name": "layer", "broadest_prefix": "layer_"},
                {"name": "level", "broadest_prefix": "level_"},
            ]
        },
        {
            "atlas.map": 'the colour "layer" of the atlas, the column layer_1, holds lists, not single values; the colour "level" of the atlas reads the columns level_0, level_1 and so on, and lines has none of them'
        },
        {},
    ),
    # An atlas, a colour of one and a search are each chosen by name.
    "an-atlas-twice": ({"atlas": [_DESCRIPTION["atlas"][0], _AN_ATLAS]}, {"atlas.map": "two atlases are called map, and one is chosen by its name"}, {}),
    "an-atlas-beside-another": (
        {"atlas": [_DESCRIPTION["atlas"][0], {**_AN_ATLAS, "name": "other", "y": "gone"}]},
        {"atlas.other": 'the y column of the atlas "other", gone, is not in lines'},
        {},
    ),
    "a-colour-twice": (
        {"atlas/0/channels": [{"name": "kind", "column": "word"}, {"name": "kind", "column": "day"}]},
        {"atlas.map": "two colours of the atlas are called kind, and one is chosen by its name"},
        {},
    ),
    "a-search-twice": (
        {"searches": [*_DESCRIPTION["searches"], {"row_table": "frames"}]},
        {"search.other": "two searches are called default, and one is chosen by its name"},
        {},
    ),
    "a-search-of-no-table": (
        {"searches": [*_DESCRIPTION["searches"], {"name": "pages", "row_table": "gone"}]},
        {"search.other": 'in the search "pages", the rows are read from gone, which is not in this dataset'},
        {},
    ),
    "a-search-of-no-items": (
        {"searches": [*_DESCRIPTION["searches"], {"name": "pages", "row_table": "loose frames"}]},
        {"search.other": 'in the search "pages", the rows are read from loose frames, which has no column part_no (of the item key)'},
        {},
    ),
    "the-text-of-another-search": (
        {"searches": [*_DESCRIPTION["searches"], {"name": "pages", "row_table": "frames", "fts": {"table": "frames", "column": "whole"}, "filterable": ["a"]}]},
        {
            "search.other": 'in the search "pages", the searched text, the column whole, holds whole numbers, not plain text; in the search "pages", the filter a is not in frames'
        },
        {"searches": [*_DESCRIPTION["searches"], {"name": "pages", "row_table": "frames"}]},
    ),
    "scores": (
        {"sampling/scores/column": "whole"},
        {"scores": "the model's confidence, the column whole, holds whole numbers, not numbers from 0 to 1"},
        {"sampling/scores": None},
    ),
    "embeddings": (
        {"sampling/embeddings/table": "ranked"},
        {
            "embeddings": "the vectors items are compared by are read from ranked, which has a column of its own called _distance, the name Lance gives what it ranks rows by"
        },
        {"sampling/embeddings": None},
    ),
    "compared-vectors-gone": (
        {"sampling/embeddings/column": "gone"},
        {"embeddings": "items are compared by the column gone, which is not in lines"},
        {"sampling/embeddings": None},
    ),
    "frames": (
        {"capabilities/frames": "frames.gone"},
        {"frames": "the frames, the column gone, are not in frames"},
        {"capabilities/frames": ..., "frames": None},
    ),
    "frames-of-no-item": (
        {"capabilities/frames": "loose frames.picture"},
        {"frames": "the frames are read from loose frames, which has no column part_no (of the item key)"},
        {"capabilities/frames": ..., "frames": None},
    ),
    "captions": (
        {"capabilities/captions": "frames of no order.word"},
        {"captions": "the captions of the frames are read from frames of no order, which has no column frame_idx"},
        {"capabilities/captions": ...},
    ),
    "frame-thumbnail": (
        {"frames/thumbnail": "gone"},
        {"frames.thumbnail": "the thumbnail of a frame, the column gone, is not in frames"},
        {"frames/thumbnail": None},
    ),
    "frame-thumbnail-type": (
        {"frames/thumbnail_mime": "tags"},
        {"frames.thumbnail_mime": "the media type of a frame's thumbnail, the column tags, holds lists, not text"},
        {"frames/thumbnail_mime": None},
    ),
    "thumbnail-of-no-frames": (
        {"capabilities/frames": ...},
        {"frames.thumbnail": "the thumbnail of a frame is the column raw, and no frames are named"},
        {"capabilities/frames": ..., "frames": None},
    ),
    "alignments": (
        {"capabilities/alignments": "lines.tags"},
        {"search.alignments": "the word timings, the column tags, hold lists, not lists of timed words"},
        {"capabilities/alignments": ...},
    ),
    "alignments-elsewhere": (
        {"capabilities/alignments": "frames.word"},
        {"search.alignments": "the word timings are read from frames, and only the table of the items, lines, is asked for them"},
        {"capabilities/alignments": ...},
    ),
    "turns": (
        {"capabilities/diarization": "turns of text"},
        {
            "diarization": "the speaker turns are read from turns of text, whose column doc_id holds numbers with decimals, not text or whole numbers; the speaker turns are read from turns of text, whose column start holds text, not numbers"
        },
        {"capabilities/diarization": ...},
    ),
    "turns-not-made-yet": (
        {"capabilities/diarization": "gone"},
        {"diarization": "the speaker turns are read from gone, which is not in this dataset"},
        {"capabilities/diarization": ...},
    ),
    "turns-of-another-shape": (
        {"capabilities/diarization": "tree"},
        {"diarization": "the speaker turns are read from tree, which has no columns doc_id, turn_id, speaker_label, start and end"},
        {"capabilities/diarization": ...},
    ),
    "topics": (
        {"capabilities/topics": "tree.vector"},
        {"topics": "the topic tree, the column vector, holds vectors of 2 numbers, not JSON"},
        {"capabilities/topics": ...},
    ),
    "topics-counted-in-words": (
        {"capabilities/topics": "tree of words"},
        {
            "topics": "the topic tree is read from tree of words, whose column layers holds text, not numbers; the topic tree is read from tree of words, whose column n_chunks holds dates, not numbers"
        },
        {"capabilities/topics": ...},
    ),
}


@pytest.mark.parametrize(("changes", "said", "stands"), [pytest.param(*role, id=name) for name, role in _LEFT_OUT.items()])
def test_a_role_its_views_cannot_read_is_left_out_by_itself_and_said(
    tables: dict[str, TableInfo], changes: _Changes, said: dict[str, str], stands: _Changes
) -> None:
    fitted = fit_descriptor(_described(changes), tables)

    assert (fitted.left_out, fitted.unusable) == (said, {})
    assert fitted.declared is not None
    assert fitted.declared.model_dump() == _described(stands).model_dump()


@pytest.mark.parametrize(
    ("changes", "said"),
    [
        pytest.param({"searches/0/row_table": "gone"}, {"search": "the items are read from gone, which is not in this dataset"}, id="items"),
        pytest.param(
            {"identity/key_fields": ["doc_id", "real", "a", "b"]},
            {
                "search.key_fields": "the item key, the columns a and b, is not in lines; the item key, the column real, holds numbers with decimals, not text or whole numbers"
            },
            id="item key",
        ),
        pytest.param(
            {"identity/doc_key": "gone"},
            {"search.doc_key": "the document key, the column gone, is not in lines or films"},
            id="document key",
        ),
        pytest.param(
            {"document/table": "turns", "document/media_blob": "turn_id"},
            {"document": "the media, the column turn_id, holds whole numbers, not media (a blob column)"},
            id="media that are none",
        ),
        pytest.param({"document/table": "gone"}, {"document": "the documents are read from gone, which is not in this dataset"}, id="documents"),
    ],
)
def test_a_description_is_not_used_without_what_its_every_role_rests_on(tables: dict[str, TableInfo], changes: _Changes, said: dict[str, str]) -> None:
    fitted = fit_descriptor(_described(changes), tables)

    assert (fitted.declared, fitted.unusable, fitted.left_out) == (None, said, {})


@pytest.mark.parametrize(
    "changes",
    [
        pytest.param({}, id="every role on a column its views read"),
        pytest.param({"identity/key_fields": ["name", "part_no"], "identity/doc_key": "doc_id"}, id="a key of names"),
        pytest.param({"time/start": "whole"}, id="a start in whole seconds"),
        # Written out as the app writes them, if oddly.
        pytest.param({"display/title": ["whole", "tags", "vector", "moment", "json"]}, id="a title that is no text"),
        # A cell of plain bytes is answered as none, and named, by every list of rows.
        pytest.param({"display/metadata": [{"field": "raw", "label": "x"}]}, id="a detail that is bytes"),
        pytest.param({"display/body": "whole"}, id="a body that is a number"),
        # A search and the atlas answer each item with its frame's caption, whatever the table of the items holds.
        pytest.param({"display/caption": "caption"}, id="a caption the frames give"),
        pytest.param({"searches/0/filterable": ["day", "yes", "hour"]}, id="filters of other kinds"),
        pytest.param({"searches/0/fts/column": "tags"}, id="a list of texts searched"),
        pytest.param({"document/thumbnail": "raw"}, id="a thumbnail in a plain binary column"),
        pytest.param({"atlas/0/x": "whole", "atlas/0/y": "money"}, id="a point of a whole number and a decimal"),
        pytest.param({"atlas/0/x": "half", "atlas/0/channels": [{"name": "kind", "column": "moment"}]}, id="an x of half floats and a colour by moments"),
        pytest.param({"capabilities/alignments": "lines.parts"}, id="timed words as a list of structs"),
        # Turns are ordered by their start alone, which no half float can be.
        pytest.param({"capabilities/diarization": "turns to a half"}, id="turns that end at half floats"),
        pytest.param({"capabilities/topics": "tree.json"}, id="a topic tree in a JSON column"),
        pytest.param({"capabilities/topics": "tree.part"}, id="a topic tree as a struct"),
        pytest.param({"capabilities/voices": "turns.speaker_label"}, id="a capability no view reads"),
    ],
)
def test_a_role_its_views_read_if_oddly_is_let_be(tables: dict[str, TableInfo], changes: _Changes) -> None:
    described = _described(changes)

    fitted = fit_descriptor(described, tables)

    assert (fitted.left_out, fitted.unusable, fitted.declared) == ({}, {}, described)


def test_what_no_view_reads_goes_without_a_word(tables: dict[str, TableInfo]) -> None:
    """A pipeline may name what it has yet to make for tools of its own: nothing a person sees here is lost with it."""
    fitted = fit_descriptor(_described({"capabilities/voices": "voices.vector"}), tables)

    assert (fitted.left_out, fitted.declared) == ({}, _described({}))


def test_a_fault_is_said_beside_its_role_by_its_columns_and_in_the_past_of_older_versions(tables: dict[str, TableInfo]) -> None:
    """A place that names the role says only what is wrong with the tables; of versions newer ones have followed, both are said
    of then."""
    described = _described({"display/title": ["word", "a", "b", "parts"], "capabilities/topics": "gone.tree"})

    now, then = fit_descriptor(described, tables), fit_descriptor(described, tables, then=True)

    title = now.faults["search.title"]
    assert (title.columns, title.text) == (
        ["a", "b", "parts"],
        "a and b are not in lines or films; parts holds lists of values of several parts, not values that can be written out",
    )
    assert (now.faults["topics"].columns, now.faults["topics"].text) == ([], "gone is not in this dataset")
    assert then.left_out == {
        "search.title": "the titles a and b were not in lines or films; "
        "the title parts of lines held lists of values of several parts, not values that can be written out",
        "topics": "the topic tree was read from gone, which was not in this dataset",
    }


def test_a_table_a_reader_is_kept_from_costs_the_roles_read_from_it(tables: dict[str, TableInfo]) -> None:
    """Each with why; one that reader may not know is there is left out without a word, since a word would name it."""
    without: _Changes = {"searches/0/vectors": {}, "capabilities/frames": ..., "capabilities/captions": ..., "frames": None}
    why = "cannot be read: the catalog does not let you read its rows"

    told = fit_descriptor(_described({}), tables, {"frames": why})
    untold = fit_descriptor(_described({}), tables, {"frames": None})
    kept_from_the_items = fit_descriptor(_described({}), tables, {"lines": None})

    assert told.left_out == {
        "vectors.frames.vector": f"the vectors are read from frames, which {why}",
        "frames": f"the frames are read from frames, which {why}",
        "captions": f"the captions of the frames are read from frames, which {why}",
    }
    assert (told.declared, untold.declared, untold.left_out) == (_described(without), _described(without), {})
    assert (kept_from_the_items.declared, kept_from_the_items.unusable) == (None, {})


def test_a_column_named_twice_as_a_detail_or_in_the_key_is_read_once() -> None:
    """What lists an item's details, or its key, holds each by its column."""
    pages, leaves = {"field": "whole", "label": "Pages"}, {"field": "whole", "label": "Leaves"}

    details = _described({"display/metadata": [pages, {"field": "word", "label": "Word"}, leaves]}).display.metadata
    key = _described({"identity/key_fields": ["doc_id", "part_no", "doc_id"]}).identity.key_fields

    assert ([detail.label for detail in details], key) == (["Pages", "Word"], ["doc_id", "part_no"])
