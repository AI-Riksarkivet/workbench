"""Read a data answer the way the browser does: one or more Arrow IPC streams in one body (`docs/design/data-path.md` §5)."""

from __future__ import annotations

import json
from typing import Any

import pyarrow as pa

from workbench.arrow_ipc import ARROW_STREAM_MEDIA_TYPE


def streams(body: bytes) -> list[pa.Table]:
    """Every IPC stream of an answer's ``body``, in order."""
    source = pa.BufferReader(body)
    read: list[pa.Table] = []
    while source.tell() < source.size():
        read.append(pa.ipc.open_stream(source).read_all())
    return read


def read_tables(response: Any) -> list[pa.Table]:
    """Every stream of ``response``'s body, in order; the response must be an Arrow answer."""
    assert response.headers["content-type"] == ARROW_STREAM_MEDIA_TYPE, response.text[:500]
    return streams(response.content)


def decoded(body: bytes) -> list[dict[str, Any]]:
    """An answer's streams as values a test compares: each one's schema, metadata (JSON read) and rows."""
    return [
        {
            "schema": [(field.name, str(field.type)) for field in table.schema],
            "metadata": {key.decode(): meta(table, key.decode()) for key in (table.schema.metadata or {})},
            "rows": table.to_pylist(),
        }
        for table in streams(body)
    ]


def read_table(response: Any) -> pa.Table:
    """The one stream of ``response``'s body."""
    (only,) = read_tables(response)
    return only


def read_parts(response: Any) -> dict[str, pa.Table]:
    """The streams of a several-part answer, by the ``part`` each names."""
    return {t.schema.metadata[b"part"].decode(): t for t in read_tables(response)}


def meta(answer: pa.Table, key: str) -> Any:
    """The metadata value ``key`` of ``answer``, its JSON read where it is JSON."""
    raw = (answer.schema.metadata or {})[key.encode()].decode()
    try:
        return json.loads(raw)
    except json.JSONDecodeError:
        return raw
