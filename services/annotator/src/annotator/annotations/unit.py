"""One unit of a dataset, as an annotations door names it: a key path, read against the dataset's declared identity.

A unit is the row a task's item names (`ItemSource.keys`), written `<doc key>/<field>/…` with one percent-encoded
segment per field an item is named by (`Identity.item_fields`). The arity is the identity's, and each segment's type is
its column's in the table the item was read from (`Corpus.of_items_from`), so a key a dataset cannot have is refused in plain words
before any read or write, rather than answering a 404 for a path the route shape did not foresee or matching nothing.
"""

from __future__ import annotations

import re
from collections.abc import Mapping
from http import HTTPStatus
from urllib.parse import unquote

from pydantic import BaseModel

from annotator.corpus import Corpus
from workbench.exceptions import DomainError, ValidationError
from workbench.lancekit.descriptor import Declared
from workbench.lancekit.introspect import ColumnInfo, TableInfo
from workbench.lancekit.keys import unit_key, validate_doc_key
from workbench.lancekit.predicate import and_, eq


#: A segment of an integer identity field.
_INTEGER = re.compile(r"^-?\d{1,20}$")
_WHOLE = ("int", "uint")


class UnitKeyError(DomainError):
    """A unit key this dataset's identity cannot name."""

    status_code = HTTPStatus.UNPROCESSABLE_ENTITY
    title = "Unprocessable Content"
    problem_type = "about:blank#unit-key"


class Unit(BaseModel):
    """A validated unit: its key as the client wrote it, and each identity field's typed value."""

    key: str
    values: dict[str, str | int]

    @property
    def where(self) -> str:
        """The predicate selecting this unit's rows of every task (values are escaped by `eq`)."""
        return and_(*(eq(field, value) for field, value in self.values.items()))


def _column(declared: Declared, tables: dict[str, TableInfo], field: str) -> ColumnInfo | None:
    """The column of an identity field: the first search's row table's, else any of the dataset's tables that
    carries the field. None when no table declares it."""
    search = declared.search
    candidates = [tables.get(search.row_table)] if search is not None else []
    candidates += list(tables.values())
    for table in candidates:
        column = table.column(field) if table is not None else None
        if column is not None:
            return column
    return None


def _whole(key: str, field: str, segment: str) -> int:
    if not _INTEGER.fullmatch(segment):
        raise UnitKeyError(f"unit key {key!r}: {field} is an integer, not {segment!r}")
    return int(segment)


def parse_unit(declared: Declared, tables: dict[str, TableInfo], key: str) -> Unit:
    """`key` read against the dataset's identity, or a `UnitKeyError` naming what does not fit."""
    identity = declared.identity
    segments = [unquote(segment) for segment in key.split("/")]
    fields = identity.item_fields
    if len(segments) != len(fields):
        raise UnitKeyError(f"unit key {key!r} has {len(segments)} part(s), and this dataset names a unit by {len(fields)}: {'/'.join(fields)}")
    try:
        doc = validate_doc_key(declared, segments[0])
    except ValidationError as exc:
        raise UnitKeyError(f"unit key {key!r}: {segments[0]!r} is not a {identity.doc_key}") from exc
    doc_column = _column(declared, tables, identity.doc_key)
    whole = doc_column is not None and doc_column.arrow_type.startswith(_WHOLE)
    values: dict[str, str | int] = {identity.doc_key: _whole(key, identity.doc_key, doc) if whole else doc}
    for field, segment in zip(fields[1:], segments[1:], strict=True):
        column = _column(declared, tables, field)
        if column is None:
            raise UnitKeyError(f"unit key {key!r}: this dataset declares no type for its identity field {field}")
        if column.arrow_type.startswith(_WHOLE):
            values[field] = _whole(key, field, segment)
        elif column.text:
            # The dataset's pattern is its document key's alone: another part is any text.
            values[field] = segment
        else:
            raise UnitKeyError(f"unit key {key!r}: {field} is {column.arrow_type}, which a unit key cannot name")
    return Unit(key=key, values=values)


def unit_of_item(corpus: Corpus, key: str, table: str | None) -> Unit:
    """The unit an item's ``key`` names, read as its own table types it (``table``, `ItemSource.table`); by the default
    search's where the dataset lists its items by that table no more, so an item sent from it still opens."""
    of_item = corpus.of_items_from(table) or corpus
    return parse_unit(of_item.declared, corpus.handle.descriptor.tables, key)


def unit_of_row(declared: Declared, tables: dict[str, TableInfo], values: Mapping[str, object]) -> Unit:
    """The unit a row's identity values name, its key spelled as an item's is when it is sent (`unit_key`) and read by
    `parse_unit`, which holds it to the same rule: so a neighbour's key is the key the project's item of that row was sent
    with. A value no unit key can name (a float, a date, a null) is a `UnitKeyError`, as it is when a key naming it is
    read."""
    named: list[str | int] = []
    for field in declared.identity.item_fields:
        value = values.get(field)
        if isinstance(value, bool) or not isinstance(value, int | str):
            raise UnitKeyError(f"{field} {value!r} is not a value a unit key can name")
        named.append(value)
    return parse_unit(declared, tables, unit_key(named))
