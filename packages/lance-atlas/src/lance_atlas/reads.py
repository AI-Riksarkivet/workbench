"""How the library reads a table: the one seam through which every row and index it asks for passes."""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any

import lance
import pyarrow as pa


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
