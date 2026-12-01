"""Reserved column names for the search layer (the vector recall knobs are the shared query's,
:mod:`workbench.lancekit.nearest`).

These are algorithmic constants (not env-varying), so they stay module
constants, not :class:`~workbench.media.config.Settings`. The hit projection is not one of them: it is derived per
dataset from the descriptor (see :func:`search.services.target.hit_columns`).
"""

from __future__ import annotations


# Legacy convenience column projected onto hits when the row table carries it.
# Not a descriptor role (it's derivable from time.start/end) but the frontend's
# results table reads it, so it stays in the projection wherever it exists.
DURATION_COLUMN = "duration"

# Representative-frame discriminator on frame tables: frame 0 is the frame whose
# caption stands for the whole chunk (the extraction pipeline's contract). Used
# by the caption attach; not descriptor-declared.
REPRESENTATIVE_FRAME_INDEX = 0
