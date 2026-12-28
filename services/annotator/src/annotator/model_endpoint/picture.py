"""The picture of an item a model is shown: what assist and a judge's ask carry (`annotator.model_endpoint.protocol`)."""

from __future__ import annotations

import base64
import re
from typing import Final

from annotator.annotations.unit import Unit, unit_of_item
from annotator.corpus import Corpus, resolve
from annotator.model_endpoint import protocol
from annotator.model_endpoint.client import ModelRefusedAsk
from workbench.exceptions import NotFoundError
from workbench.governed.token_exchange import LakehouseCaller
from workbench.lancekit.blob_reads import open_blob
from workbench.lancekit.read_summary import scan
from workbench.lancekit.registry import table_dataset
from workbench.media.frames import frame_row
from workbench.media.read_route import once_more
from workbench.media.state import AppState


#: A picture's media type as the protocol carries it (`protocol.ImageContent.mime`).
IMAGE_TYPE: Final = re.compile(protocol.IMAGE_TYPE_PATTERN)


@once_more
def item_shown(state: AppState, dataset: str | None, caller: LakehouseCaller, key: str, table: str | None) -> protocol.Item:
    """The unit ``key`` of ``dataset``, read from ``table`` (`ItemSource.table`), as a model is shown it: by its name, with its picture (:func:`_picture_of`), read as
    ``caller``. Blocking (the dataset is resolved and a blob read)."""
    corpus = resolve(state, dataset, caller)
    unit = unit_of_item(corpus, key, table)
    return protocol.Item(id=f"{corpus.id}/{unit.key}", content=_picture_of(corpus, unit))


def _picture_of(corpus: Corpus, unit: Unit) -> protocol.ImageContent:
    """The unit's picture, the one the canvas draws: its frame, or its document's thumbnail when the unit is a whole
    document (the document itself, a still picture with none)."""
    handle, declared = corpus.handle, corpus.declared
    key = [str(value) for value in unit.values.values()]
    if len(key) > 1 or (declared.still_document is not None and declared.still_document.thumbnail is None):
        frame = frame_row(handle, key, 0)
        ds, column, row, mime = frame.ds, frame.column, frame.row, frame.mime
    else:
        binding = declared.document
        if binding is None or binding.thumbnail is None:
            raise NotFoundError(handle.descriptor.why_without("document.thumbnail") or "this item has no picture a model can be shown")
        ds, column = table_dataset(handle, binding.table), binding.thumbnail
        columns = [binding.thumbnail_mime] if binding.thumbnail_mime else []
        found = scan(ds, columns=columns, filter=unit.where, with_row_id=True, limit=1)
        if found.num_rows == 0:
            raise NotFoundError("this item has no picture a model can be shown")
        row = int(found.column("_rowid")[0].as_py())
        mime = (found.column(binding.thumbnail_mime)[0].as_py() if binding.thumbnail_mime else None) or "image/jpeg"
    # The stored type without its parameters (`image/jpeg; charset=binary`), held to what the protocol carries.
    mime = mime.partition(";")[0].strip().lower()
    if not IMAGE_TYPE.fullmatch(mime):
        raise ModelRefusedAsk(f"a model is shown a picture, and this item's is {mime[:80]!r}")
    blob = open_blob(ds, column, row, handle.source)
    if blob is None:
        raise NotFoundError("this item has no picture a model can be shown")
    with blob as payload:
        size = payload.size()
        if size > protocol.MAX_IMAGE_BYTES:
            raise ModelRefusedAsk(f"this item's picture is {size} bytes, more than the {protocol.MAX_IMAGE_BYTES} a model is sent")
        data = payload.read()
    return protocol.ImageContent(mime=mime, data=base64.b64encode(data).decode("ascii"))


__all__ = ["item_shown"]
