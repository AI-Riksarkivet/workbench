"""A dataset's suggested descriptor: each role stated where Lance states it, filled in where exactly one candidate fits,
and asked, with its candidates, where two fit or only a person knows.

Driven through the real viewer app over HTTP on real pylance tables in a lance-namespace directory catalog declared as
the lakehouse (`workbench.lancekit.suggestion`, ``GET /api/datasets/{id}/descriptor/suggestion``). The dataset is the
owner's video corpus in miniature: documents with a video blob, its media type column and a thumbnail; chunks with a
full-text index in Swedish, filter indices, a time span, two atlases, two vectors and a score; per-chunk frames with a
second full-text index; and no primary key anywhere.
"""

from __future__ import annotations

import json
from collections.abc import Iterator
from datetime import UTC, date, datetime, time, timedelta
from decimal import Decimal
from pathlib import Path
from typing import Any

import lance
import pyarrow as pa
import pytest
from fastapi.testclient import TestClient

from tests.films import write_films
from tests.media_catalog import LAKE, RefusingCatalog, lake, lakehouse_dir, write_table
from viewer.core.config import ViewerSettings, get_viewer_settings
from viewer.main import create_viewer_app
from workbench.lancekit import registry


@pytest.fixture
def lakehouse(tmp_path: Path) -> Path:
    root = tmp_path / "lake"
    write_films(root, ["acme", "films"])
    # The note is a dictionary of its names, as a published label's class is: text to every role that reads text.
    note = pa.dictionary(pa.int32(), pa.string())
    keyed = pa.schema([pa.field("id", pa.int64(), nullable=False, metadata={"lance-schema:unenforced-primary-key": "true"}), pa.field("note", note)])
    write_table(root, ["acme", "keyed", "items"], pa.table({"id": [1, 2], "note": pa.array(["a", "b"]).dictionary_encode().cast(note)}, schema=keyed))
    # Each table's own key is `id`, and a chunk names its video by `video_id`: no relation a name proves.
    clip = pa.schema([pa.field("id", pa.utf8()), pa.field("media_mime", pa.utf8()), lance.blob_field("media_blob")])
    write_table(
        root, ["acme", "clips", "videos"], pa.table({"id": ["v1"], "media_mime": ["video/webm"], "media_blob": lance.blob_array([b"webm"])}, schema=clip)
    )
    write_table(root, ["acme", "clips", "chunks"], pa.table({"id": ["c1"], "video_id": ["v1"], "text": ["hej"]})).create_scalar_index("text", "INVERTED")
    _write_lookalikes(root)
    stamp = {"identity": {"key_fields": ["doc_id"]}, "search": {"row_table": "chunks"}, "display": {"body": "text"}}
    write_table(root, ["acme", "stamped", "chunks"], pa.table({"doc_id": ["d1"], "text": ["god dag"], "start": [0.0], "end": [1.0]}), descriptor=stamp)
    _write_places(root)
    _write_kinds(root)
    _write_unranked(root)
    return root


def _write_places(root: Path) -> None:
    """Tables whose rows have a place, each by two numbers and a group its columns' names tell more or less of."""
    places = {
        "letters": {"letter": ["a"], "X": [0.5], "Y": [1.5], "weight": [2.5], "cluster": pa.array([1], pa.int64())},
        # Whole numbers, so no atlas is told by the three names alone; two columns are named as the pair's group.
        "seats": {name: pa.array([1], pa.int32()) for name in ("plan_x", "plan_y", "plan_cluster", "cluster")},
        "towns": {"x": [0.5], "y": [1.5], "old_x": [2.5], "old_y": [3.5]},
        "wells": {"well": ["a"], "depth": [0.5]},
    }
    for name, columns in places.items():
        write_table(root, ["acme", "places", name], pa.table(columns))


#: What is written on one line, a column of each kind.
ON_ONE_LINE: dict[str, pa.Array] = {
    "word": pa.array(["a"]),
    "count": pa.array([1], pa.uint16()),
    "share": pa.array([0.5], pa.float32()),
    "price": pa.array([Decimal("1.50")], pa.decimal128(9, 2)),
    "day": pa.array([date(2026, 1, 31)]),
    "seen": pa.array([datetime(2026, 1, 31, 12, tzinfo=UTC)], pa.timestamp("us", "UTC")),
    "opens": pa.array([time(12)], pa.time64("us")),
    "lasts": pa.array([timedelta(hours=1)]),
    "open": pa.array([True]),
}


def _write_kinds(root: Path) -> None:
    """A table of every kind of column, none named as an id, and two no column of which is a key, though Lance is told one
    of them holds one."""
    more = {
        "words": pa.array([["a"]]),
        "parts": pa.array([{"a": 1}]),
        "named": pa.array([[("a", 1)]], pa.map_(pa.string(), pa.int32())),
        "bytes": pa.array([b"a"]),
        "place": pa.array([[0.0, 1.0]], pa.list_(pa.float32(), 2)),
    }
    write_table(
        root,
        ["acme", "kinds", "things"],
        pa.table(
            {**ON_ONE_LINE, **more, "scan": lance.blob_array([b"png"])},
            schema=pa.schema([*(pa.field(name, held.type) for name, held in {**ON_ONE_LINE, **more}.items()), lance.blob_field("scan")]),
        ),
    )
    write_table(root, ["acme", "keyless", "days"], pa.table({"day": ON_ONE_LINE["day"], "share": ON_ONE_LINE["share"]}))
    dated = pa.schema([pa.field("day", pa.date32(), nullable=False, metadata={"lance-schema:unenforced-primary-key": "true"}), pa.field("no", pa.int32())])
    write_table(root, ["acme", "dated", "days"], pa.table({"day": ON_ONE_LINE["day"], "no": [1]}, schema=dated))


def _write_lookalikes(root: Path) -> None:
    """Tables that look like what a rule fills in and are not: each its own dataset under ``acme$near``."""
    # A key column that is not a whole number need not be the document's: here it is the segment's own.
    write_table(root, ["acme", "segments", "segments"], pa.table({"segment_id": ["s1"], "doc_id": [7], "start": [0.0], "end": [1.0], "text": ["hej"]}))
    # The only text column is a body, not what names a row.
    write_table(root, ["acme", "turns", "turns"], pa.table({"doc_id": [7], "speaker_id": ["a"], "transcript": ["god dag"]}))
    # A media type column beside the one blob, whose values name no kind a player takes: the source the image was made from.
    pages = pa.schema([pa.field("page_id", pa.utf8()), lance.blob_field("image"), pa.field("source_mime", pa.utf8()), pa.field("ocr_text", pa.utf8())])
    write_table(
        root,
        ["acme", "pages", "pages"],
        pa.table({"page_id": ["p1"], "image": lance.blob_array([b"png"]), "source_mime": ["application/pdf"], "ocr_text": ["text"]}, schema=pages),
    )
    # Two blobs beside a frame index: the page, and the same page made small.
    stills = pa.schema([("doc_id", pa.utf8()), ("frame_idx", pa.int32()), lance.blob_field("page_thumb"), lance.blob_field("page")])
    small, page = lance.blob_array([b"small"]), lance.blob_array([b"png"])
    write_table(root, ["acme", "stills", "stills"], pa.table({"doc_id": ["d1"], "frame_idx": [0], "page_thumb": small, "page": page}, schema=stills))
    # Each capability's near miss: segments without their words, turns whose start is text, a topic tree with two JSON
    # columns, and a graph whose mentions name no chunk.
    near = ["acme", "near"]
    write_table(root, ["acme", "spans", "items"], pa.table({"item_id": ["i1"], "spans": ['[{"start": 0.0, "end": 1.0}]']}))
    write_table(root, [*near, "turns"], pa.table({"doc_id": ["d1"], "turn_id": [0], "speaker_label": ["A"], "start": ["0"], "end": [1.0]}))
    write_table(root, [*near, "topics"], pa.table({"layers": [2], "n_chunks": [3], "hierarchy": ["{}"], "flat": ["{}"]}))
    write_table(root, [*near, "kg_entities"], pa.table({"entity_id": ["e"], "name": ["n"], "entity_type": ["t"], "mention_count": [1]}))
    write_table(root, [*near, "kg_chunks"], pa.table({"chunk_id": ["c"], "doc_id": ["d"], "start_s": [0.0], "end_s": [1.0], "text": ["t"]}))
    write_table(root, [*near, "kg_mentions"], pa.table({"source_entity_id": ["e"]}))
    write_table(root, [*near, "kg_relationships"], pa.table({"source_entity_id": ["e"], "target_entity_id": ["e"], "description": ["d"]}))


def _write_unranked(root: Path) -> None:
    """Items beside what looks like theirs and is not: words and vectors Lance cannot rank the rows by, and pictures and
    vectors whose rows do not say which item they are of."""
    vector = pa.array([[0.0, 1.0]], pa.list_(pa.float32(), 2))
    filed = pa.table({"file_id": ["f1"], "card": pa.array(['{"by": "Ada"}'], pa.json_()), "remark": ["god dag"]})
    write_table(root, ["acme", "filed", "files"], filed).create_scalar_index("card", "INVERTED")
    tagged = pa.table({"page_id": ["p1"], "tags": [["sjö", "karta"]], "remark": ["god dag"], "note": ["hej"]})
    write_table(root, ["acme", "listed", "tagged"], tagged).create_scalar_index("tags", "INVERTED")
    # Lance answers the numbers it ranks by as `_score` and `_distance`, whatever the table calls so.
    scored = pa.table({"page_id": ["p1"], "text": ["god dag"], "_score": [0.5], "vector": vector})
    write_table(root, ["acme", "listed", "scored"], scored).create_scalar_index("text", "INVERTED")
    write_table(root, ["acme", "distant", "places"], pa.table({"place": ["a"], "_distance": [0.5], "vector": vector}))
    strips = pa.schema([pa.field("strip", pa.utf8(), nullable=False, metadata={"lance-schema:unenforced-primary-key": "true"}), pa.field("drawn", pa.utf8())])
    write_table(root, ["acme", "strips", "strips"], pa.table({"strip": ["s1"], "drawn": ["1931"]}, schema=strips))
    frames = pa.schema([pa.field("sheet", pa.utf8()), pa.field("frame_idx", pa.int64()), pa.field("vector", vector.type), lance.blob_field("picture")])
    loose = pa.table({"sheet": ["a"], "frame_idx": [0], "vector": vector, "picture": lance.blob_array([b"png"])}, schema=frames)
    write_table(root, ["acme", "strips", "frames"], loose)


@pytest.fixture
def client(lakehouse: Path, tmp_path: Path) -> Iterator[TestClient]:
    (tmp_path / "descriptors").mkdir()
    settings = ViewerSettings.model_validate({**lakehouse_dir(lakehouse), "WORKBENCH_DESCRIPTOR_DIR": tmp_path / "descriptors"})
    app = create_viewer_app(settings)
    app.dependency_overrides[get_viewer_settings] = lambda: settings
    with TestClient(app) as test_client:
        yield test_client


def _suggestion(client: TestClient, dataset: str) -> Any:
    response = client.get(f"/api/datasets/{lake(dataset)}/descriptor/suggestion")
    assert response.status_code == 200, response.text
    return response.json()


def stated(value: object, reason: str, by: str = "lance") -> dict[str, object]:
    return {"state": "stated", "value": value, "candidates": [], "stated_by": by, "reason": reason}


def suggested(value: object, reason: str, *others: object) -> dict[str, object]:
    return {"state": "suggested", "value": value, "candidates": list(others), "stated_by": None, "reason": reason}


def asked(reason: str, *candidates: object) -> dict[str, object]:
    return {"state": "asked", "value": None, "candidates": list(candidates), "stated_by": None, "reason": reason}


ABSENT = {"state": "absent", "value": None, "candidates": [], "stated_by": None, "reason": None}


def _chunks_search() -> dict[str, object]:
    return {
        "row_table": "chunks",
        "fts": stated({"table": "chunks", "column": "text"}, "full-text-index"),
        # The indexed columns are filled in; any other column a filter's equality can be asked of is offered beside them.
        "filterable": suggested(["doc_id", "doc_topic"], "filter-index", "doc_id", "chunk_id", "namn", "doc_topic", "atlas_cluster", "atlas_cap_cluster"),
        "key_fields": asked("id-column-name", "doc_id", "chunk_id"),
        "doc_key": suggested("doc_id", "shared-id-column"),
        "time": suggested({"start": "start", "end": "end"}, "start-end-names"),
        # The text searched is filled in; the table's other texts are offered beside it, and may as well name an item.
        "body": suggested("text", "full-text-column", "namn", "doc_topic"),
        "title": asked("text-columns", "namn", "doc_topic"),
        "caption": asked("text-columns", "namn", "doc_topic"),
        "metadata": asked(
            "detail-columns",
            "namn",
            "start",
            "end",
            "doc_topic",
            "score",
            "atlas_x",
            "atlas_y",
            "atlas_cluster",
            "atlas_cap_x",
            "atlas_cap_y",
            "atlas_cap_cluster",
        ),
        "alignments": ABSENT,
        # Two atlases of the table are told by their columns' names, below: none is asked for beside them.
        "atlas_x": ABSENT,
        "atlas_y": ABSENT,
        "atlas_cluster": ABSENT,
        # What their points are about is, of any text column.
        "atlas_topics": asked("text-columns", "namn", "doc_topic"),
    }


def test_of_two_blobs_beside_a_frame_index_the_one_named_as_a_thumbnail_is_the_others(client: TestClient) -> None:
    frames = _suggestion(client, "acme$stills")["frames"]

    assert frames == suggested(
        {"table": "stills", "picture": "page", "thumbnail": suggested("page_thumb", "thumbnail-name"), "thumbnail_mime": ABSENT}, "frame-index-column"
    )


def test_a_dataset_with_no_descriptor_is_suggested_one_stated_filled_in_or_asked_role_by_role(client: TestClient) -> None:
    suggestion = _suggestion(client, "acme$films")

    model = asked("only-a-person-knows")
    assert suggestion == {
        "dataset": lake("acme$films"),
        "declared_by": None,
        "document": suggested(
            {
                "table": "documents",
                "media_blob": "media_blob",
                "mime": suggested("media_mime", "mime-column-name"),
                "kind": suggested("video", "mime-sample"),
                "thumbnail": suggested("thumbnail", "thumbnail-name"),
                "thumbnail_mime": suggested("thumbnail_mime", "mime-column-name"),
                # Two int32 columns named as a numerator and a denominator: the films' frame rate, as a time base.
                "time_base": suggested({"num": "frame_num", "den": "frame_den"}, "time-base-names"),
                # Which column names a document, and which details are shown beside it, is the person's.
                "title": asked("text-columns", "namn"),
                "metadata": asked("detail-columns", "namn"),
            },
            "blob-column",
        ),
        # Two tables a full-text index makes searchable: which one's rows are the items is the person's.
        "search": asked(
            "full-text-tables",
            {
                "row_table": "chunk_frames",
                "fts": stated({"table": "chunk_frames", "column": "caption"}, "full-text-index"),
                "filterable": asked("filter-columns", "doc_id", "chunk_id", "frame_idx"),
                "key_fields": asked("id-column-name", "doc_id", "chunk_id"),
                "doc_key": suggested("doc_id", "shared-id-column"),
                "time": ABSENT,
                "body": suggested("caption", "full-text-column"),
                "title": ABSENT,
                "caption": ABSENT,
                "metadata": asked("detail-columns", "frame_idx"),
                "alignments": ABSENT,
                "atlas_x": asked("number-columns", "chunk_id", "frame_idx"),
                "atlas_y": asked("number-columns", "chunk_id", "frame_idx"),
                "atlas_cluster": asked("whole-number-columns", "chunk_id", "frame_idx"),
                "atlas_topics": ABSENT,
            },
            _chunks_search(),
        ),
        "atlas": [
            {"name": "atlas", "table": "chunks", "x": "atlas_x", "y": "atlas_y", "cluster": "atlas_cluster"},
            {"name": "atlas_cap", "table": "chunks", "x": "atlas_cap_x", "y": "atlas_cap_y", "cluster": "atlas_cap_cluster"},
        ],
        # The frame's own picture is told from its thumbnail, plain bytes beside it, by name.
        "frames": suggested(
            {
                "table": "chunk_frames",
                "picture": "frame_blob",
                "thumbnail": suggested("frame_thumb", "thumbnail-name"),
                "thumbnail_mime": suggested("frame_thumb_mime", "mime-column-name"),
            },
            "frame-index-column",
        ),
        "diarization": ABSENT,
        "topics": ABSENT,
        "graph": ABSENT,
        "vectors": [
            {
                "table": "chunks",
                "column": "text_embedding",
                "dim": 2,
                "metric": "cosine",
                "source": suggested("text", "embedding-functions-hint"),
                "model": model,
            },
            {"table": "chunks", "column": "caption_embedding", "dim": 2, "metric": None, "source": ABSENT, "model": model},
        ],
        "embeddings": asked("vector-columns", "chunks.text_embedding", "chunks.caption_embedding"),
        # A float named as a score may be a feature: whether it is a model's confidence is the person's to say.
        "scores": asked("score-column-name", {"table": "chunks", "column": "score", "model": model}),
        "answers": None,
    }


def test_a_bare_id_each_table_holds_is_never_the_relation_and_an_unproven_one_is_asked(client: TestClient) -> None:
    assert _suggestion(client, "acme$clips")["search"]["value"]["doc_key"] == asked("id-column-name", "video_id")


def test_a_table_created_with_a_primary_key_has_its_key_stated(client: TestClient) -> None:
    search = _suggestion(client, "acme$keyed")["search"]["value"]

    assert (search["key_fields"], search["title"], search["filterable"]["candidates"]) == (
        stated(["id"], "primary-key"),
        asked("text-columns", "note"),
        ["id", "note"],
    )


def test_a_detail_is_offered_from_every_column_written_on_one_line_and_a_key_from_text_and_whole_numbers(client: TestClient) -> None:
    kinds = _suggestion(client, "acme$kinds")
    keyless, dated = (_suggestion(client, dataset)["search"]["value"] for dataset in ("acme$keyless", "acme$dated"))

    items = kinds["search"]["value"]
    assert (items["metadata"], kinds["document"]["value"]["metadata"]) == (asked("detail-columns", *ON_ONE_LINE),) * 2
    assert (items["title"], items["caption"]) == (asked("text-columns", "word"),) * 2
    assert (items["key_fields"], keyless["key_fields"]) == (asked("key-columns", "word", "count"), ABSENT)
    # Lance states a key the views find no row by: any other column is the person's to name.
    assert dated["key_fields"] == asked("key-columns", "no")


def test_an_items_place_on_an_atlas_is_filled_in_only_where_the_columns_names_settle_it(client: TestClient) -> None:
    options = _suggestion(client, "acme$places")["search"]["candidates"]

    assert {option["row_table"]: [option[role] for role in ("atlas_x", "atlas_y", "atlas_cluster")] for option in options} == {
        "letters": [
            suggested("X", "point-names", "Y", "weight", "cluster"),
            suggested("Y", "point-names", "X", "weight", "cluster"),
            suggested("cluster", "cluster-name"),
        ],
        "seats": [
            suggested("plan_x", "point-names", "plan_y", "plan_cluster", "cluster"),
            suggested("plan_y", "point-names", "plan_x", "plan_cluster", "cluster"),
            asked("whole-number-columns", "plan_x", "plan_y", "plan_cluster", "cluster"),
        ],
        "towns": [asked("number-columns", "x", "y", "old_x", "old_y"), asked("number-columns", "x", "y", "old_x", "old_y"), ABSENT],
        "wells": [ABSENT, ABSENT, ABSENT],
    }


def test_a_table_the_reader_is_refused_contributes_nothing_and_is_not_named(client: TestClient, lakehouse: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    catalog = RefusingCatalog(lakehouse)
    catalog.refused = {"chunk_frames"}
    real_connect = registry.connect_as
    monkeypatch.setattr(registry, "connect_as", lambda source, caller: catalog if source.name == LAKE else real_connect(source, caller))

    response = client.get(f"/api/datasets/{lake('acme$films')}/descriptor/suggestion")

    assert (response.json()["search"], response.json()["frames"], "chunk_frames" in response.text) == (
        suggested(_chunks_search(), "full-text-tables"),
        ABSENT,
        False,
    )


def test_a_dataset_the_deployments_file_describes_is_answered_from_it_every_role_stated_by_it(client: TestClient, tmp_path: Path) -> None:
    given = {"identity": {"key_fields": ["doc_id"]}, "search": {"row_table": "chunks"}, "display": {"body": "text"}}
    (tmp_path / "descriptors" / f"{lake('acme$stamped')}.json").write_text(json.dumps(given))

    suggestion = _suggestion(client, "acme$stamped")

    assert (suggestion["declared_by"], suggestion["search"]["value"]) == (
        "file",
        {
            "row_table": "chunks",
            "fts": ABSENT,
            "filterable": ABSENT,
            "key_fields": stated(["doc_id"], "descriptor", by="descriptor"),
            "doc_key": stated("doc_id", "descriptor", by="descriptor"),
            "time": ABSENT,
            "body": stated("text", "descriptor", by="descriptor"),
            "title": ABSENT,
            "caption": ABSENT,
            "metadata": ABSENT,
            "alignments": ABSENT,
            "atlas_x": ABSENT,
            "atlas_y": ABSENT,
            "atlas_cluster": ABSENT,
            "atlas_topics": ABSENT,
        },
    )


def test_a_stamped_dataset_is_suggested_with_the_stamps_roles_filled_in_and_what_it_leaves_out_asked(client: TestClient) -> None:
    suggestion = _suggestion(client, "acme$stamped")

    assert (suggestion["declared_by"], suggestion["search"]["state"]) == ("stamp", "suggested")
    search = suggestion["search"]["value"]
    assert (search["body"], search["key_fields"]) == (suggested("text", "descriptor"), {**suggested(["doc_id"], "descriptor"), "candidates": ["doc_id"]})
    # The stamp names no title, though the table holds a text column that could be one.
    assert (search["title"]["state"], search["title"]["value"], search["title"]["candidates"]) == ("asked", None, ["text"])
    # Nor a span, which an unstamped table's own columns would have filled in.
    assert (search["time"]["state"], search["time"]["value"], search["time"]["candidates"]) == ("asked", None, [{"start": "start", "end": "end"}])


def test_words_and_vectors_lance_cannot_rank_the_items_by_are_not_offered_and_a_text_no_index_covers_is_asked(client: TestClient) -> None:
    filed, distant, strips = (_suggestion(client, f"acme${name}") for name in ("filed", "distant", "strips"))
    listed = _suggestion(client, "acme$listed")
    scored, tagged = listed["search"]["candidates"]

    assert {option["row_table"]: (option["fts"], option["body"]) for option in (filed["search"]["value"], scored, tagged)} == {
        "files": (ABSENT, asked("written-columns", "remark")),
        "scored": ({**ABSENT, "reason": "own-score-column"}, suggested("text", "full-text-column")),
        "tagged": (stated({"table": "tagged", "column": "tags"}, "full-text-index"), asked("written-columns", "remark", "note")),
    }
    assert (listed["embeddings"], distant["embeddings"]) == (suggested("scored.vector", "vector-columns"), {**ABSENT, "reason": "own-distance-column"})
    # The items are the strips, which the table says are told by `strip`: no frame names one.
    assert (strips["search"]["value"]["row_table"], strips["frames"], strips["embeddings"]) == ("strips", ABSENT, ABSENT)


def test_what_only_looks_like_a_role_is_asked_or_left_out_never_filled_in(client: TestClient) -> None:
    segments, turns, pages, spans, near = (_suggestion(client, f"acme${name}") for name in ("segments", "turns", "pages", "spans", "near"))
    page = pages["document"]["value"]

    assert (
        segments["search"]["value"]["doc_key"],
        turns["search"]["value"]["doc_key"],
        turns["search"]["value"]["body"],
        turns["search"]["value"]["title"],
        page["mime"],
        page["kind"]["state"],
        page["title"],
        spans["search"]["value"]["alignments"],
        near["diarization"],
        near["topics"],
        near["graph"],
    ) == (
        asked("id-column-name", "segment_id", "doc_id"),
        asked("id-column-name", "doc_id", "speaker_id"),
        # Text no index finds words in is read as the item's own only once a person says so.
        asked("written-columns", "transcript"),
        asked("text-columns", "transcript"),
        asked("not-media-types", "source_mime"),
        "asked",
        asked("text-columns", "ocr_text"),
        ABSENT,
        ABSENT,
        asked("topic-tree-columns", "topics.hierarchy", "topics.flat"),
        ABSENT,
    )
