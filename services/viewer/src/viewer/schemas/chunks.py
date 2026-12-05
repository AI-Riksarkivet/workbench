"""The response model for one chunk's word alignments (``/api/chunk-alignments``).

A chunk's rows travel as Arrow (`/api/doc-chunks`); its alignments are one cell's word timings, parsed from the
column the dataset declares, so they stay JSON.
"""

from __future__ import annotations

from typing import Any

from pydantic import BaseModel, Field


class ChunkAlignments(BaseModel):
    """Per-token timings for one chunk — lazily fetched when a hit is opened.

    Always a list: a corpus with no alignments capability answers ``[]`` rather than 404, because
    "this corpus has no word timings" is not a missing resource. The token objects' own shape is the
    writer's (`parse_alignments_json` decodes whatever the column holds), so they stay untyped here
    rather than being described by a model that would be a guess.
    """

    alignments: list[dict[str, Any]] = Field(default_factory=list)
