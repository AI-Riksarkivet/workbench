"""Descriptor-identity key primitives — validation + key predicates.

The shared half of the doc-key contract: every media service validates route keys against the descriptor's whitelist
pattern and renders identity predicates through here, so no service imports another for dataset access.
"""

import re
from collections.abc import Sequence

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
    is rendered (``lancekit.predicate``). The pattern is still the first injection
    guard for every filter that interpolates the key.
    """
    if not re.fullmatch(declared.identity.doc_key_pattern, doc_id):
        raise ValidationError("invalid doc_id")
    return doc_id


def chunk_key_filter(declared: Declared, doc_id: str, rest: Sequence[int]) -> str:
    """SQL predicate for one row keyed by (doc key, *other identity fields).

    ``doc_id`` must already be validated (and is escaped here at render time);
    ``rest`` values pair positionally with the non-doc key fields (int-cast, so
    they can't inject).
    """
    identity = declared.identity
    clauses = [eq(identity.doc_key, doc_id)]
    others = [f for f in identity.key_fields if f != identity.doc_key]
    # strict=False: pairs positionally, tolerating identities with fewer
    # non-doc key fields than the legacy 3-segment route shape provides.
    clauses.extend(eq(field, int(value)) for field, value in zip(others, rest, strict=False))
    return and_(*clauses)


def doc_of_key(declared: Declared, key: Sequence[str]) -> str | None:
    """The doc key of a row's ``key`` (a value per identity key field, in the descriptor's order), validated; ``None`` where
    the doc key is no part of it, a row being named without its document.

    Raises:
        UnprocessableError: Another number of values than the key has fields.
        ValidationError: The doc key is not one the descriptor's pattern admits.
    """
    fields = declared.identity.key_fields
    if len(key) != len(fields):
        raise UnprocessableError(f"a row's key here is {', '.join(fields)}: {len(fields)} values, not {len(key)}")
    doc = dict(zip(fields, key, strict=True)).get(declared.identity.doc_key)
    return None if doc is None else validate_doc_key(declared, doc)


def row_key_filter(declared: Declared, schema: pa.Schema, key: Sequence[str], *, held_only: bool = False) -> str:
    """SQL predicate for the one row ``key`` names, each value, text as an address carries it, read as its column's own
    type in ``schema`` (an integer, else text). ``held_only`` asks by the fields ``schema`` holds alone, for a table that
    names its rows without the doc key (`workbench.lancekit.nearest.similarity_binding`).

    Raises:
        UnprocessableError: Another number of values than the key has fields, or text for an integer.
        ValidationError: The doc key is not one the descriptor's pattern admits.
    """
    doc_of_key(declared, key)
    clauses: list[str] = []
    for field, value in zip(declared.identity.key_fields, key, strict=True):
        if held_only and field not in schema.names:
            continue
        if not pa.types.is_integer(schema.field(field).type):
            clauses.append(eq(field, value))
        elif re.fullmatch(r"-?[0-9]{1,18}", value):
            clauses.append(eq(field, int(value)))
        else:
            raise UnprocessableError(f"{field} is an integer, not {value!r}")
    return and_(*clauses)
