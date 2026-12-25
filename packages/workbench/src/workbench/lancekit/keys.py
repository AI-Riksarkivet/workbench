"""Descriptor-identity key primitives — validation + key predicates.

The shared half of the doc-key contract: every media service validates route keys against the descriptor's whitelist
pattern and renders identity predicates through here, so no service imports another for dataset access.
"""

import re
from collections.abc import Iterable, Sequence
from urllib.parse import quote

import pyarrow as pa

from workbench.exceptions import UnprocessableError, ValidationError
from workbench.lancekit.descriptor import Declared
from workbench.lancekit.predicate import and_, eq


#: The frame-index column of a frames table. A reserved contract name (like ``_rowid``), not corpus knowledge: frame keys
#: are identity.key_fields plus this column, and it is matched in Python (see `workbench.media.frames.frame_row`) per the
#: planner bug.
FRAME_INDEX_COLUMN = "frame_idx"


def validate_doc_key(declared: Declared, doc_id: str) -> str:
    """Whitelist-validate a doc key against the descriptor's pattern — validation
    ONLY, returning the raw key.

    The returned value is stamped into stored row identity and deterministic tag
    ids, so it must never be SQL-escaped here; escaping happens where a predicate
    is rendered (``lancekit.predicate``), and is what keeps a key from being read as
    SQL: a descriptor that states no pattern admits any text.
    """
    if not re.fullmatch(declared.identity.doc_key_pattern, doc_id):
        raise ValidationError("invalid doc_id")
    return doc_id


def unit_key(values: Iterable[object]) -> str:
    """The key of the item whose identity fields hold ``values``, each encoded as the app's `encodeURIComponent` does, so
    that a value holding a slash is one segment: how an item is named when it is sent, and in the labels published of it."""
    return "/".join(quote(str(value), safe="!*'()") for value in values)


def key_is(schema: pa.Schema, field: str, value: str) -> str:
    """SQL predicate for the rows whose key ``field`` is ``value``, text as an address carries it, read as the column's own
    type in ``schema``: an integer, else text. A number the column's type is too small for is the key of no row.

    Raises:
        UnprocessableError: Text for an integer.
    """
    held = schema.field(field).type
    if not pa.types.is_integer(held):
        return eq(field, value)
    if not re.fullmatch(r"-?[0-9]{1,20}", value):
        raise UnprocessableError(f"{field} is an integer, not {value!r}")
    try:
        return eq(field, pa.scalar(int(value), held).as_py())
    except (OverflowError, pa.ArrowInvalid):
        return "FALSE"


def doc_of_key(declared: Declared, key: Sequence[str]) -> str:
    """The doc key of the item ``key`` names, a value for each of ``Identity.item_fields``, validated.

    Raises:
        UnprocessableError: Another number of values than an item is named by.
        ValidationError: The doc key is not one the descriptor's pattern admits.
    """
    fields = declared.identity.item_fields
    if len(key) != len(fields):
        raise UnprocessableError(f"an item's key here is {', '.join(fields)}: {len(fields)} values, not {len(key)}")
    return validate_doc_key(declared, key[0])


def item_filter(declared: Declared, schema: pa.Schema, key: Sequence[str]) -> str:
    """SQL predicate for the rows of a table of ``schema`` that are the item's ``key`` names, by :func:`key_is` for each
    value. A table names its rows by the fields of the key, the document's beside them or not; one that lacks any of the
    key's holds no item's row.

    Raises:
        UnprocessableError: Another number of values than an item is named by, or text for an integer.
        ValidationError: The doc key is not one the descriptor's pattern admits.
    """
    doc_of_key(declared, key)
    if any(field not in schema.names for field in declared.identity.key_fields):
        return "FALSE"
    named = zip(declared.identity.item_fields, key, strict=True)
    return and_(*(key_is(schema, field, value) for field, value in named if field in schema.names))
