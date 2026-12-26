"""The tables and columns a descriptor's capabilities are read from: the one definition the viewer's doors read them by
and the descriptor suggestion checks a table's shape against (`workbench.lancekit.suggestion`).

Each shape is a column's name and the kind of column the door reads it as (`workbench.lancekit.column_kinds`).
"""

from __future__ import annotations

from typing import Final

from workbench.lancekit import column_kinds as kinds
from workbench.lancekit.column_kinds import Kind


#: The ``frames`` and ``captions`` capabilities name a column of a table of frames (``<table>.<column>``): a row per frame,
#: found by its item's key and its number here, 0 the one that stands for the item.
FRAME_INDEX: Final = "frame_idx"

#: The ``diarization`` capability names a table of speaker turns, a row per turn of one document.
TURN_DOC: Final = "doc_id"
TURN_ID: Final = "turn_id"
TURN_SPEAKER: Final = "speaker_label"
TURN_START: Final = "start"
TURN_END: Final = "end"
TURN_COLUMNS: Final[dict[str, Kind]] = {
    TURN_DOC: kinds.KEY,
    TURN_ID: kinds.WHOLE,
    TURN_SPEAKER: kinds.TEXT,
    TURN_START: kinds.SECONDS,
    TURN_END: kinds.SECONDS,
}

#: The ``topics`` capability names a topic tree's table and its hierarchy column (``<table>.<column>``): one row, with
#: how many layers the tree has and how many chunks it counts.
TOPIC_LAYERS: Final = "layers"
TOPIC_CHUNKS: Final = "n_chunks"
TOPIC_HIERARCHY: Final = "hierarchy"
TOPIC_COLUMNS: Final[dict[str, Kind]] = {TOPIC_LAYERS: kinds.WHOLE, TOPIC_CHUNKS: kinds.WHOLE}

#: The one search filter that names no column: a topic's name, matched against every topic layer of the row table
#: (``topic_l0`` … ``topic_lN``, broadest first).
TOPIC_FILTER: Final = "topic"
TOPIC_LAYER_PREFIX: Final = "topic_l"


def topic_layer_columns(names: list[str] | tuple[str, ...]) -> list[str]:
    """The topic layer columns among ``names`` (``topic_l<N>``), broadest layer first; a column that merely shares the
    prefix is not one."""
    return sorted(
        (c for c in names if c.startswith(TOPIC_LAYER_PREFIX) and c.removeprefix(TOPIC_LAYER_PREFIX).isdigit()),
        key=lambda c: int(c.removeprefix(TOPIC_LAYER_PREFIX)),
    )
