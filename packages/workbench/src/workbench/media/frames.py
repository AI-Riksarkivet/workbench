"""A unit's frame: the picture of one chunk of a dataset, found in its frames table.

A dataset declares its frames with the ``frames`` capability (``<table>.<blob column>``). The viewer serves a frame to a
person and signs a link to it; the annotator reads the same cell to show a model the picture a person labels. Both
resolve it here, so the picture a model is sent is the one the canvas draws. A dataset may declare a thumbnail beside each
frame (`workbench.lancekit.descriptor.FrameBinding`), which a tile is drawn from.
"""

from __future__ import annotations

from collections.abc import Sequence

import lance
from pydantic import BaseModel, ConfigDict

from workbench.exceptions import NotFoundError
from workbench.lancekit.capability_tables import FRAME_INDEX
from workbench.lancekit.keys import doc_of_key, item_filter, key_is
from workbench.lancekit.read_summary import scan
from workbench.lancekit.registry import DatasetHandle, table_dataset


def _frames_binding(handle: DatasetHandle) -> tuple[str, str, str | None] | None:
    """(table, blob column, mime column) of the per-chunk frames, or None where the dataset has none.

    The table and the blob column are `Declared.frames_at`. The mime column is discovered: the ``*_mime`` text column
    beside the blob named after it, else the first that is not the thumbnail's (None: the JPEG default applies).
    """
    declared = handle.declared
    if handle.capability("frames") is None or declared.frames_at is None:
        return None
    table, blob_column = declared.frames_at
    of_thumbnail = declared.frames.thumbnail_mime if declared.frames is not None else None
    mimes = [c.name for c in handle.descriptor.tables[table].columns if c.name.endswith("_mime") and c.text and c.name != of_thumbnail]
    mime_column = f"{blob_column}_mime" if f"{blob_column}_mime" in mimes else next(iter(mimes), None)
    return table, blob_column, mime_column


class FrameRow(BaseModel):
    """One chunk's frame: the frames table opened as the caller, the column of its picture (or of its thumbnail), the
    frame's stable row id and the picture's mime."""

    model_config = ConfigDict(arbitrary_types_allowed=True)

    table: str
    ds: lance.LanceDataset
    column: str
    row: int
    mime: str


def document_is_its_thumbnail(handle: DatasetHandle) -> bool:
    """Whether a document is shown small as itself: a still picture whose dataset names no smaller copy. One it names and
    its tables do not hold is said instead (`DatasetDescriptor.why_without`)."""
    document = handle.declared.document
    return (
        document is not None
        and handle.descriptor.documents_kind == "image"
        and document.thumbnail is None
        and handle.descriptor.why_without("document.thumbnail") is None
    )


def _document_picture(handle: DatasetHandle, key: Sequence[str], frame_idx: int) -> FrameRow:
    """The item's document itself, where the dataset declares no frames and its documents are still pictures."""
    declared = handle.declared
    document = declared.document
    if why := handle.descriptor.why_without("frames"):
        raise NotFoundError(why)
    if document is None or handle.descriptor.documents_kind != "image" or frame_idx != 0:
        raise NotFoundError("frame not extracted yet")
    ds = table_dataset(handle, document.table)
    columns = [document.mime] if document.mime else []
    found = scan(ds, columns=columns, filter=key_is(ds.schema, declared.identity.doc_key, doc_of_key(declared, key)), with_row_id=True, limit=1)
    if found.num_rows == 0:
        raise NotFoundError("the dataset holds no such document")
    mime = found.column(document.mime)[0].as_py() if document.mime else None
    return FrameRow(table=document.table, ds=ds, column=document.media_blob, row=int(found.column("_rowid")[0].as_py()), mime=mime or "image/jpeg")


def frame_row(handle: DatasetHandle, key: Sequence[str], frame_idx: int, *, small: bool = False) -> FrameRow:
    """Resolve the ``frame_idx``-th frame (0 is the representative one) of the item ``key`` names
    (`workbench.lancekit.keys.item_filter`) in the frames table; 404 until extracted.

    ``small`` resolves its thumbnail, or the frame itself where its row holds none; 404 where the dataset declares no
    frame thumbnails. A thumbnail in a plain binary column is read whole to tell, which is what such a column is for: a
    picture of a few tens of KB (`lance_docs/lance/guide/blob.md` § When to Use a Blob Column vs. Inline Binary)."""
    declared = handle.declared.frames
    thumbnail = declared.thumbnail if small and declared is not None else None
    if small and thumbnail is None:
        raise NotFoundError(handle.descriptor.why_without("frames.thumbnail") or "the dataset declares no frame thumbnails")
    binding = _frames_binding(handle)
    if binding is None:
        return _document_picture(handle, key, frame_idx)
    table, blob_column, mime_column = binding
    small_mime = declared.thumbnail_mime if thumbnail is not None and declared is not None else None
    ds = table_dataset(handle, table)

    # frame_idx is matched in Python, NOT in the SQL predicate. With a scalar
    # (BTREE) index on the frames table's doc key, the combination of
    # `with_row_id=True` + a multi-clause filter that *also* constrains
    # frame_idx trips a Lance planner bug that silently returns 0 rows (the row
    # is there — verified via a filter without the frame_idx clause). Keying on
    # the identity fields in SQL and selecting frame_idx here sidesteps it; a
    # chunk has only a handful of frames, so the extra rows are negligible.
    columns = list(dict.fromkeys(c for c in (FRAME_INDEX, mime_column, thumbnail, small_mime) if c is not None))
    keyed = scan(ds, columns=columns, filter=item_filter(handle.declared, ds.schema, key), with_row_id=True)
    row = next(
        (i for i in range(keyed.num_rows) if keyed.column(FRAME_INDEX)[i].as_py() == int(frame_idx)),
        None,
    )
    if row is None:
        raise NotFoundError("frame not extracted yet")
    # A null and an empty cell are both no thumbnail; a blob's is read as its size.
    if thumbnail is not None and keyed.column(thumbnail)[row].as_py() not in (None, b"", {"size": 0}):
        blob_column, mime_column = thumbnail, small_mime
    mime = "image/jpeg"
    if mime_column is not None:
        mime_cell = keyed.column(mime_column)[row]
        mime = mime_cell.as_py() if mime_cell.is_valid else "image/jpeg"
    return FrameRow(table=table, ds=ds, column=blob_column, row=int(keyed.column("_rowid")[row].as_py()), mime=mime)


__all__ = ["FrameRow", "frame_row"]
