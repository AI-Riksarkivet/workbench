"""The viewer's closed audit vocabulary: every action it records on the ``workbench.audit`` trail is one of these."""

from __future__ import annotations

from enum import StrEnum


class ViewerAuditAction(StrEnum):
    """Every action the viewer records."""

    #: A person's query of a dataset: who, which dataset and tables, in which language, how it ended, and a digest of the
    #: text, never the text or a value given to it, which may hold what its writer typed.
    DATASET_QUERY = "dataset.query"


__all__ = ["ViewerAuditAction"]
