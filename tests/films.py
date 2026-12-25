"""The owner's video corpus in miniature, written through a directory catalog with real pylance: the dataset the
descriptor suggestion and a person's descriptor are driven on."""

from __future__ import annotations

import json
from pathlib import Path

import lance
import pyarrow as pa

from tests.media_catalog import write_table


def _vectors(values: list[float]) -> pa.FixedSizeListArray:
    return pa.FixedSizeListArray.from_arrays(pa.array(values, pa.float32()), 2)


def write_films(root: Path, namespace: list[str]) -> None:
    """Documents with a video blob, its media type, a thumbnail and its frame rate as a time base; chunks with a Swedish full-text index, filter indices,
    a span, two atlases, two vectors and a score; per-chunk frames with a second full-text index; no primary key."""
    documents = pa.table(
        {
            "doc_id": ["d1", "d2"],
            "namn": ["Kungens tal", "Nyheter"],
            "media_mime": ["video/webm", "video/mp4"],
            "media_blob": lance.blob_array([b"webm", b"mp4"]),
            "thumbnail": lance.blob_array([b"jpg", b"jpg"]),
            "thumbnail_mime": ["image/jpeg", "image/jpeg"],
            # One frame's length in seconds, the time base a label's frame numbers count in: 25 a second, and NTSC.
            "frame_num": pa.array([1, 1001], pa.int32()),
            "frame_den": pa.array([25, 30000], pa.int32()),
        },
        schema=pa.schema(
            [
                pa.field("doc_id", pa.utf8()),
                pa.field("namn", pa.utf8()),
                pa.field("media_mime", pa.utf8()),
                lance.blob_field("media_blob"),
                lance.blob_field("thumbnail"),
                pa.field("thumbnail_mime", pa.utf8()),
                pa.field("frame_num", pa.int32()),
                pa.field("frame_den", pa.int32()),
            ]
        ),
    )
    write_table(root, [*namespace, "documents"], documents)
    chunks = pa.table(
        {
            "doc_id": ["d1", "d1", "d2", "d2"],
            "chunk_id": pa.array([0, 1, 0, 1], pa.int32()),
            "namn": ["Kungens tal"] * 2 + ["Nyheter"] * 2,
            "start": pa.array([0.0, 5.0, 0.0, 5.0], pa.float32()),
            "end": pa.array([5.0, 9.0, 5.0, 8.0], pa.float32()),
            "text": ["god dag", "kungen talar", "nyheter i dag", "vädret"],
            "doc_topic": ["tal", "tal", "nyheter", "nyheter"],
            "score": pa.array([0.9, 0.2, 0.5, 0.7], pa.float32()),
            "text_embedding": _vectors([1, 0, 0.9, 0.1, 0, 1, 0.1, 0.9]),
            "atlas_x": pa.array([0.0, 1.0, 2.0, 3.0], pa.float32()),
            "atlas_y": pa.array([0.0, 1.0, 0.0, 1.0], pa.float32()),
            "atlas_cluster": pa.array([0, 0, 1, 1], pa.int32()),
            "caption_embedding": _vectors([0, 1, 1, 0, 1, 1, 0, 0]),
            "atlas_cap_x": pa.array([3.0, 2.0, 1.0, 0.0], pa.float32()),
            "atlas_cap_y": pa.array([1.0, 0.0, 1.0, 0.0], pa.float32()),
            "atlas_cap_cluster": pa.array([1, 1, 0, 0], pa.int32()),
        }
    )
    # LanceDB's key, as its writer leaves it: a hint of which column a vector embeds.
    hint = [{"name": "sentence-transformers", "model": {}, "source_column": "text", "vector_column": "text_embedding"}]
    chunks = chunks.replace_schema_metadata({"embedding_functions": json.dumps(hint)})
    table = write_table(root, [*namespace, "chunks"], chunks)
    table.create_scalar_index("text", "INVERTED", language="Swedish")
    table.create_scalar_index("doc_id", "BTREE")
    table.create_scalar_index("doc_topic", "BITMAP")
    table.create_index("text_embedding", "IVF_FLAT", num_partitions=1, metric="cosine")
    write_frames(root, namespace)


def write_frames(root: Path, namespace: list[str]) -> None:
    """The films' per-chunk frames, each with a thumbnail but the second's, and a full-text index on their captions."""
    frames = pa.table(
        {
            "doc_id": ["d1", "d2"],
            "chunk_id": pa.array([0, 0], pa.int32()),
            "frame_idx": pa.array([0, 0], pa.int32()),
            "frame_blob": lance.blob_array([b"jpg", b"jpg"]),
            "frame_mime": ["image/jpeg", "image/jpeg"],
            "frame_thumb": pa.array([b"small", None], pa.binary()),
            "frame_thumb_mime": ["image/webp", None],
            "caption": ["en kung", "en karta"],
        },
        schema=pa.schema(
            [
                pa.field("doc_id", pa.utf8()),
                pa.field("chunk_id", pa.int32()),
                pa.field("frame_idx", pa.int32()),
                lance.blob_field("frame_blob"),
                pa.field("frame_mime", pa.utf8()),
                pa.field("frame_thumb", pa.binary()),
                pa.field("frame_thumb_mime", pa.utf8()),
                pa.field("caption", pa.utf8()),
            ]
        ),
    )
    write_table(root, [*namespace, "chunk_frames"], frames).create_scalar_index("caption", "INVERTED")
