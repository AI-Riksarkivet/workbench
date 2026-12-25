"""A published labels table, as the annotator writes one and the viewer reads one: the label format's version and the keys
of the table's schema metadata (`docs/PUBLISHED-LABELS.md` § The table's metadata).

A table is one of these by what its own schema says and never by its name: :func:`about` reads it.
"""

from __future__ import annotations

import re
from collections.abc import Mapping
from typing import Final, Literal

from pydantic import BaseModel, ConfigDict


#: The label format's version: the one a draft may name (`annotator.projects.models.Draft.format_version`), and what each
#: version changed is `annotator.projects.label_format`'s.
type LabelFormatVersion = Literal[4]

#: The label format's version.
LABEL_FORMAT_VERSION: Final[LabelFormatVersion] = 4

#: The schema metadata key the published table, each export's table and the wire table carry the version under. On a
#: Lance table it is fixed by the table's create: an append's schema metadata does not replace it, and compaction keeps
#: it (measured on pylance 15.0.0, 2026-12-08).
FORMAT_VERSION_KEY: Final = "annotation.format_version"
PROJECT_ID_KEY: Final = "annotation.project_id"
PUBLISH_ID_KEY: Final = "annotation.publish_id"
TASK_COUNT_KEY: Final = "annotation.task_count"
ACCEPTED_COUNT_KEY: Final = "annotation.accepted_count"
#: How many rows the whole publish holds: a table holding fewer is still being written, or was given up.
ROW_COUNT_KEY: Final = "annotation.row_count"

#: The `shape_type` of the one row a skipped item, or an accepted one with nothing drawn, leaves (`docs/PUBLISHED-LABELS.md`).
NO_SHAPE: Final = "none"


#: A publish's id as an address may carry it, and the most of a project's id and a format's version that is read: a table's
#: metadata is its writer's, and one naming more is no labels table.
PUBLISH_ID_PATTERN: Final = r"^[A-Za-z0-9-]{1,64}$"
_MAX_ID: Final = 256
_MAX_VERSION: Final = 32


class AboutLabels(BaseModel):
    """What a labels table says of itself."""

    model_config = ConfigDict(frozen=True)

    #: The label format as the table names it, which may be one this release knows nothing of.
    format_version: str
    project_id: str
    publish_id: str
    #: The items whose labels were accepted, and the rows of the whole publish; ``None`` where the table names no number.
    items: int | None = None
    rows: int | None = None

    @property
    def readable(self) -> bool:
        """Whether this release reads the format."""
        return self.format_version == str(LABEL_FORMAT_VERSION)


def _count(text: str | None) -> int | None:
    return int(text) if text is not None and text.isascii() and text.isdigit() and len(text) < 19 else None


def about(metadata: Mapping[bytes, bytes] | None) -> AboutLabels | None:
    """What the schema metadata of a table says of it as a labels table, or ``None`` where it is none: a table names its
    format, its project and its publish, or it is another table."""
    named = (FORMAT_VERSION_KEY, PROJECT_ID_KEY, PUBLISH_ID_KEY, ACCEPTED_COUNT_KEY, ROW_COUNT_KEY)
    said = {key: value.decode(errors="replace") for key in named if (value := (metadata or {}).get(key.encode())) is not None}
    version, project, publish = (said.get(key) for key in (FORMAT_VERSION_KEY, PROJECT_ID_KEY, PUBLISH_ID_KEY))
    if not version or not project or not publish or re.search(PUBLISH_ID_PATTERN, publish) is None:
        return None
    if len(project) > _MAX_ID or len(version) > _MAX_VERSION:
        return None
    return AboutLabels(
        format_version=version,
        project_id=project,
        publish_id=publish,
        items=_count(said.get(ACCEPTED_COUNT_KEY)),
        rows=_count(said.get(ROW_COUNT_KEY)),
    )


__all__ = [
    "ACCEPTED_COUNT_KEY",
    "FORMAT_VERSION_KEY",
    "LABEL_FORMAT_VERSION",
    "NO_SHAPE",
    "PROJECT_ID_KEY",
    "PUBLISH_ID_KEY",
    "PUBLISH_ID_PATTERN",
    "ROW_COUNT_KEY",
    "TASK_COUNT_KEY",
    "AboutLabels",
    "LabelFormatVersion",
    "about",
]
