"""How the library reads a table: the one seam through which every row and index it asks for passes."""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any, cast

import lance
import pyarrow as pa
from lance import FieldStatistics


class Reads:
    """Lance's own reads. An app that counts, traces or bounds what it reads hands :class:`lance_atlas.Atlas` a subclass."""

    def scan(self, source: lance.LanceDataset | lance.LanceFragment, **options: Any) -> pa.Table:  # noqa: ANN401 - pylance's own scan options
        """``source`` scanned with ``options`` (pylance's ``scanner``)."""
        return source.scanner(**options).to_table()

    def take(self, ds: lance.LanceDataset, positions: Sequence[int], columns: Sequence[str]) -> pa.Table:
        """``columns`` and the ``_rowid`` of the rows at ``positions``, live rows counted in scan order."""
        return ds.take(list(positions), columns={**{name: name for name in columns}, "_rowid": "_rowid"})

    def zones(self, ds: lance.LanceDataset, index: str) -> list[dict[str, Any]]:
        """Each zone of the zone map ``index``: its fragment, its physical rows and its bounds."""
        return ds.stats.zone_statistics(index).to_pylist()

    def bytes_on_disk(self, ds: lance.LanceDataset, column: str) -> int:
        """The bytes ``column``, one of texts, takes in the table's data files, whose footers Lance reads for it: an app that keeps
        them for a table answers from what it has."""
        # pylance 15.0.0 annotates `fields` as one FieldStatistics; it is a list of them, one per field id (measured).
        held = {stat.id: stat.bytes_on_disk for stat in cast("list[FieldStatistics]", ds.stats.data_stats().fields)}
        return next(held.get(field.id(), 0) for field in ds.lance_schema.fields() if field.name() == column)
