"""Facts about a dataset's columns that no descriptor declares."""

from __future__ import annotations


# The app reads a hit's length from this column, so a hit carries it wherever the row table does.
DURATION_COLUMN = "duration"

# The frame whose caption stands for its whole row.
REPRESENTATIVE_FRAME_INDEX = 0
