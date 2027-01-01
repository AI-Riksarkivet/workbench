"""Every column the published schema declares as JSON is JSON in the body the publisher sends.

The ontology declares per-class attributes with real types (`free`/`int`/`enum`/`bool`), enforces them at submit and
publishes them, and a consumer can filter inside them only while the column's type is `pa.json_()` in the table the
catalog writes. The annotator never writes that table: it posts the Arrow IPC body `encode_batch` makes, so the body is
where the type has to hold.

This test reads that body, built by the publisher's own encoder, for the columns the published schema itself declares
JSON. Which columns those are is the schema's to say (`docs/PUBLISHED-LABELS.md`), not this test's.
"""

from __future__ import annotations

import json

import pyarrow as pa

from annotator.projects.publish import PUBLISHED_LABELS_SCHEMA
from tests.published import body_of


def test_the_json_columns_are_json_in_the_body_the_catalog_receives() -> None:
    """A type that degraded to string on the wire would leave the published table unfilterable while every in-memory
    test still passed: each JSON column of the schema arrives typed JSON, holding the text the row gave it."""
    declared = [field.name for field in PUBLISHED_LABELS_SCHEMA if field.type == pa.json_()]
    sent = {name: json.dumps({"column": name, "order": place}) for place, name in enumerate(declared)}

    body = body_of([{"annotation_id": "a1", **sent}], {})

    received = pa.ipc.open_stream(pa.BufferReader(body)).read_all()
    assert declared, "the published schema declares no JSON column"
    assert {name: (received.schema.field(name).type, received.column(name).to_pylist()) for name in declared} == {
        name: (pa.json_(), [text]) for name, text in sent.items()
    }
