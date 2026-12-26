"""A Lance table's rows as points on a map: the reads of an atlas over any dataset an app opened itself (see the README).

:class:`Atlas` is the interface. :mod:`lance_atlas.chunks` is what it stands on, public for an app that serves other rows
of a table by the same find and fetch (a recording's parts, a film's shots).
"""

from __future__ import annotations

from lance_atlas.atlas import DETAIL_POINTS, POINT_BYTES, SAMPLE_POINTS, WHOLE_POINTS, Atlas, ChunkRef
from lance_atlas.chunks import TableIdentity
from lance_atlas.distribution import SELECTED_ROWS, Distribution
from lance_atlas.errors import AtlasError, GoneError, RangeError, SpaceError
from lance_atlas.points import Answer, Channel, Space
from lance_atlas.reads import Reads


__all__ = [
    "DETAIL_POINTS",
    "POINT_BYTES",
    "SAMPLE_POINTS",
    "SELECTED_ROWS",
    "WHOLE_POINTS",
    "Answer",
    "Atlas",
    "AtlasError",
    "Channel",
    "ChunkRef",
    "Distribution",
    "GoneError",
    "RangeError",
    "Reads",
    "Space",
    "SpaceError",
    "TableIdentity",
]
