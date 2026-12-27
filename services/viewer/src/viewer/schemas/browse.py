"""What the doors that list a dataset's items answer beside the items."""

from __future__ import annotations

from pydantic import BaseModel

from workbench.lancekit.cell_kinds import ColumnKind
from workbench.lancekit.row_filters import FilterOperator


class FilterColumn(BaseModel):
    """A column of the dataset's items a filter may name, and what it may ask of it."""

    name: str
    arrow_type: str
    kind: ColumnKind
    operators: list[FilterOperator]
    #: Whether the dataset's description names it; those come first.
    described: bool
