"""Find the rows most like one the caller already has, by that row's own stored vector."""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any

import numpy as np
import pyarrow as pa
import pyarrow.compute as pc
from pydantic import BaseModel, Field

from workbench.arrow_answers import compute
from workbench.exceptions import NotFoundError, ValidationError
from workbench.lancekit.read_summary import unmeasured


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


def seed_vector(table: Any, *, where: str, column: str) -> np.ndarray:
    """The vector that ``column`` holds for the one row ``where`` matches.

    Raises:
        ValidationError: The table has no such column.
        NotFoundError: No row matches, or the row has no vector yet.
    """
    if column not in table.schema.names:
        raise ValidationError(f"this corpus declares a vector column {column!r} its table does not carry")

    unmeasured()  # A lancedb query tells nobody what it read.
    rows = table.search().where(where).select([column]).limit(1).to_arrow()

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
