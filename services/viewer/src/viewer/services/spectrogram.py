"""A document's spectrogram as the viewer keeps and serves it: built by `derive` (ADR 0043, `derive.spectrogram`), kept
here, answered as Arrow (`docs/design/data-path.md` §5).

The viewer keeps the coarse build of each document version whole (its layout and every coarse level's cells, one
Arrow row, :func:`kept_coarse`) and answers from it the plan (:func:`plan_table`, the row without its cells) and any
coarse tile (:func:`coarse_tile`, a slice of one level's cells). A tile of a finer level is `derive`'s own build of that
stretch, kept on its own (:func:`tile_table`). Every answer is the bytes `derive` made, validated against
`workbench.derived_media`'s models first: the viewer reads no media and computes no cell.
"""

from __future__ import annotations

import pyarrow as pa

from viewer.services.waveform import CUT_WORDS, NotDerived
from workbench.arrow_answers import dictionary_encoded
from workbench.derived_media import TILE_COLUMNS, Cut, Spectrogram, SpectrogramTile, level_columns
from workbench.exceptions import NotFoundError
from workbench.lancekit import read_summary


#: The plan's columns, in its answer's order; the kept coarse build adds ``cells``.
_PLAN: tuple[tuple[str, pa.DataType], ...] = (
    ("duration", pa.float64()),
    ("decoded", pa.float64()),
    ("sample_rate", pa.int32()),
    ("samples_per_column", pa.int64()),
    ("window", pa.int64()),
    ("bands", pa.int32()),
    ("low_hz", pa.float64()),
    ("high_hz", pa.float64()),
    ("floor_db", pa.float64()),
    ("columns", pa.int64()),
    ("levels", pa.int32()),
    ("coarse_level", pa.int32()),
    ("tile_columns", pa.int32()),
    ("audio", pa.bool_()),
    ("cut", pa.string()),
)


def kept_coarse(made: Spectrogram) -> pa.Table:
    """The coarse build as the viewer keeps it: the plan's row and every coarse level's cells, one binary cell."""
    if made.cut is not None:
        read_summary.cut(CUT_WORDS[made.cut], f"stopped at {made.decoded:,.0f} of {made.duration:,.0f} s")
    values = {**made.model_dump(exclude={"cells"}), "tile_columns": TILE_COLUMNS}
    columns = {name: pa.array([values[name]], kind) for name, kind in _PLAN}
    return pa.table({**columns, "cells": pa.array([made.cells], pa.binary())})


def plan_table(kept: pa.Table) -> pa.Table:
    """The plan a browser lays the spectrogram's tiles out by: one row, ``cut`` a closed text column."""
    return dictionary_encoded(kept.drop_columns(["cells"]), ["cut"])


def tile_table(level: int, tile: int, columns: int, cells: bytes | memoryview, cut: Cut | None) -> pa.Table:
    """Tile ``tile`` of level ``level``: its ``columns`` columns' cells, ``bands`` bytes each, column after column."""
    table = pa.table(
        {
            "level": pa.array([level], pa.int32()),
            "tile": pa.array([tile], pa.int64()),
            "columns": pa.array([columns], pa.int32()),
            "cut": pa.array([cut], pa.string()),
            "cells": pa.array([bytes(cells)], pa.binary()),
        }
    )
    return dictionary_encoded(table, ["cut"])


def coarse_tile(kept: pa.Table, level: int, tile: int) -> pa.Table:
    """Tile ``tile`` of the coarse level ``level``, cut from the kept build.

    Raises:
        NotFoundError: the spectrogram has no such level or tile.
    """
    [row] = kept.drop_columns(["cells"]).to_pylist()
    coarse, levels, base, bands = row["coarse_level"], row["levels"], row["columns"], row["bands"]
    if not coarse <= level < levels:
        raise NotFoundError(f"the spectrogram's coarse levels are {coarse} to {levels - 1}, not {level}")
    count = level_columns(base, level)
    first = tile * TILE_COLUMNS
    if first >= count:
        raise NotFoundError(f"level {level} has {-(-count // TILE_COLUMNS)} tiles, not tile {tile}")
    before = sum(level_columns(base, finer) for finer in range(coarse, level))
    taken = min(TILE_COLUMNS, count - first)
    start = (before + first) * bands
    data = memoryview(kept.column("cells")[0].as_buffer())[start : start + taken * bands]
    return tile_table(level, tile, taken, data, row["cut"] if first + taken >= count else None)


def finer_tile(made: SpectrogramTile, columns: int) -> pa.Table:
    """A tile `derive` built for its stretch, as answered, of a spectrogram of ``columns`` base columns.

    Raises:
        NotDerived: the tile holds fewer columns than its stretch and names no bound that cut it, so nothing of it is
            kept: the strip would draw its missing columns as silence.
    """
    count = level_columns(columns, made.level)
    first = made.tile * TILE_COLUMNS
    stretch = min(TILE_COLUMNS, count - first)
    # The level's last tile may end a column short of the coarse build's count: a tile's read places its first frame by
    # that frame's stamp, which Matroska and WebM keep to the millisecond, a twentieth of a column from where the whole
    # read put it (`derive.spectrogram`).
    short = 1 if first + stretch >= count else 0
    if made.cut is None and made.columns < stretch - short:
        raise NotDerived(
            f"derive answered {made.columns} columns for tile {made.tile} of level {made.level}, whose stretch holds {stretch}, and named no bound that cut it"
        )
    if made.cut is not None:
        read_summary.cut(CUT_WORDS[made.cut], f"stopped at {made.columns:,} of {stretch:,} columns")
    return tile_table(made.level, made.tile, made.columns, made.cells, made.cut)


__all__ = ["coarse_tile", "finer_tile", "kept_coarse", "plan_table", "tile_table"]
