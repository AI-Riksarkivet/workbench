"""Find the rows most like one the caller already has, by that row's own stored vector."""

from __future__ import annotations

import logging
from collections.abc import Sequence
from typing import Any

import numpy as np
import pyarrow as pa
import pyarrow.compute as pc
from pydantic import BaseModel, Field

from workbench.arrow_answers import compute
from workbench.exceptions import NotFoundError, ValidationError
from workbench.lancekit.descriptor import Declared
from workbench.lancekit.keys import chunk_key_filter
from workbench.lancekit.query_errors import is_caller_input_error
from workbench.lancekit.read_summary import unmeasured


logger = logging.getLogger(__name__)

#: What joins a row's identity fields into its key.
KEY_SEP = "/"

#: The most neighbours one request may ask for.
MAX_N = 200


class SimilarSpec(BaseModel):
    """One request for the rows most like another."""

    #: The row to compare with, as its identity fields joined by `KEY_SEP`.
    key: str = Field(min_length=1, max_length=512)
    n: int = Field(default=24, ge=1, le=MAX_N)
    #: The vector space to compare in, by its declared key; ``None`` takes the first declared.
    space: str | None = None
    #: SQL the neighbours must match, as the caller wrote it.
    where: str | None = None

    @property
    def fetch_n(self) -> int:
        """One row more than asked for, since the seed is its own nearest neighbour and is dropped."""
        return self.n + 1


def key_predicate(declared: Declared, key: str) -> str:
    """The SQL filter for the one row that ``key`` names.

    A key must give every identity field: a shorter one matches several rows, and the seed would be whichever Lance read
    first. The document's key is escaped and every other field is read as an integer.

    Raises:
        ValidationError: The key gives another number of fields, or text for an integer, or the dataset's identity leaves
            out its own document key.
    """
    identity = declared.identity
    key_fields = identity.key_fields
    parts = key.split(KEY_SEP) if key else []
    if len(parts) != len(key_fields) or not all(parts):
        raise ValidationError(f"key {key!r} has {len(parts)} part(s); this corpus is identified by {len(key_fields)} ({KEY_SEP.join(key_fields)})")

    values = dict(zip(key_fields, parts, strict=True))
    if identity.doc_key not in values:
        raise ValidationError(f"this corpus's identity ({KEY_SEP.join(key_fields)}) does not include its doc key {identity.doc_key!r}")
    try:
        rest = [int(values[field]) for field in key_fields if field != identity.doc_key]
    except ValueError as e:
        raise ValidationError(f"key {key!r}: every identity field after {identity.doc_key!r} is an integer sub-key") from e
    return chunk_key_filter(declared, values[identity.doc_key], rest)


def seed_vector(table: Any, *, where: str, column: str) -> np.ndarray:
    """The vector that ``column`` holds for the one row ``where`` matches.

    Raises:
        ValidationError: The table has no such column, or Lance refuses the filter as the caller's mistake.
        NotFoundError: No row matches, or the row has no vector yet.
    """
    if column not in table.schema.names:
        raise ValidationError(f"this corpus declares a vector column {column!r} its table does not carry")

    try:
        unmeasured()  # A lancedb query tells nobody what it read.
        rows = table.search().where(where).select([column]).limit(1).to_arrow()
    except Exception as e:
        if not is_caller_input_error(e):
            raise
        logger.warning("seed lookup failed", exc_info=True)
        raise ValidationError("seed lookup failed") from e

    if rows.num_rows == 0:
        raise NotFoundError("no row with that key")

    cell = rows.column(column)[0]
    if not cell.is_valid or len(cell) == 0:
        raise NotFoundError("that row has no embedding yet — it has not been through the vector stage")
    return cell.values.to_numpy(zero_copy_only=False)


def drop_seed(hits: pa.Table, key: str, key_fields: Sequence[str]) -> pa.Table:
    """``hits`` without the row ``key`` names, each hit's key compared as the text a key is."""
    if hits.num_rows == 0:
        return hits
    path = compute("binary_join_element_wise", *(hits.column(f).cast(pa.string()) for f in key_fields), KEY_SEP)
    return hits.filter(pc.fill_null(compute("not_equal", path, pa.scalar(key)), True))
