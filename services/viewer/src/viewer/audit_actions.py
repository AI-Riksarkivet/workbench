"""The viewer's closed audit vocabulary: every action it records on the ``workbench.audit`` trail is one of these."""

from __future__ import annotations

from enum import StrEnum


class ViewerAuditAction(StrEnum):
    """Every action the viewer records."""

    #: A person's SQL over a dataset's tables: who, which dataset and tables, how it ended, and a digest of the text,
    #: never the text, which may hold what its writer typed.
    DATASET_QUERY = "dataset.query"


__all__ = ["ViewerAuditAction"]
