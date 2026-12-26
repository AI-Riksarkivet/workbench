"""A published labels table, as the annotator writes one and the viewer reads one: the label format's version and the keys
of the table's schema metadata (`docs/PUBLISHED-LABELS.md` § The table's metadata).

A table is one of these by what its own schema says and never by its name: :func:`about` reads it.
"""

from __future__ import annotations

import re
from collections.abc import Mapping, Sequence
from typing import Final, Literal

from pydantic import BaseModel, ConfigDict, TypeAdapter, ValidationError


#: The label format's version: the one a draft may name (`annotator.projects.models.Draft.format_version`), and what each
#: version changed is `annotator.projects.label_format`'s.
type LabelFormatVersion = Literal[5]

#: The label format's version.
LABEL_FORMAT_VERSION: Final[LabelFormatVersion] = 5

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

#: The project's classes as JSON, a list of :class:`PublishedClass` in the project's order.
CLASSES_KEY: Final = "annotation.classes"

#: How many levels deep a project's classes may stand, the top one counted: the most names a label's path has.
MAX_LEVELS: Final = 5

#: The `shape_type` of the one row a skipped item, or an accepted one with nothing drawn, leaves (`docs/PUBLISHED-LABELS.md`).
NO_SHAPE: Final = "none"


#: A publish's id as an address may carry it, and the most of a project's id and a format's version that is read: a table's
#: metadata is its writer's, and one naming more is no labels table.
PUBLISH_ID_PATTERN: Final = r"^[A-Za-z0-9-]{1,64}$"
_MAX_ID: Final = 256
_MAX_VERSION: Final = 32
#: The most of the classes' text that is read, thousands of classes: more is no list a project was labelled by.
_MAX_CLASSES: Final = 1024 * 1024


class PublishedClass(BaseModel):
    """One class of the project a publish is of, as its table names it: what a reader draws and orders the labels by."""

    model_config = ConfigDict(frozen=True)

    name: str
    #: Its own colour; ``None`` where the project gave it none.
    colour: str | None = None
    #: The class it stands under, by name.
    parent: str | None = None
    #: It only groups the classes under it, so no label carries it.
    group: bool = False


_CLASSES: Final = TypeAdapter(tuple[PublishedClass, ...])


def classes_said(classes: Sequence[PublishedClass]) -> str:
    """``classes`` as a table's metadata names them."""
    return _CLASSES.dump_json(tuple(classes)).decode()


def _classes(text: str | None) -> tuple[PublishedClass, ...] | None:
    if text is None or len(text) > _MAX_CLASSES:
        return None
    try:
        return _CLASSES.validate_json(text)
    except ValidationError:
        return None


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
    #: The project's classes in its order; ``None`` where the table names none in a way that can be read.
    classes: tuple[PublishedClass, ...] | None = None

    @property
    def readable(self) -> bool:
        """Whether this release reads the format."""
        return self.format_version == str(LABEL_FORMAT_VERSION)


def _count(text: str | None) -> int | None:
    return int(text) if text is not None and text.isascii() and text.isdigit() and len(text) < 19 else None


def about(metadata: Mapping[bytes, bytes] | None) -> AboutLabels | None:
    """What the schema metadata of a table says of it as a labels table, or ``None`` where it is none: a table names its
    format, its project and its publish, or it is another table."""
    named = (FORMAT_VERSION_KEY, PROJECT_ID_KEY, PUBLISH_ID_KEY, ACCEPTED_COUNT_KEY, ROW_COUNT_KEY, CLASSES_KEY)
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
        classes=_classes(said.get(CLASSES_KEY)),
    )


__all__ = [
    "ACCEPTED_COUNT_KEY",
    "CLASSES_KEY",
    "FORMAT_VERSION_KEY",
    "LABEL_FORMAT_VERSION",
    "MAX_LEVELS",
    "NO_SHAPE",
    "PROJECT_ID_KEY",
    "PUBLISH_ID_KEY",
    "PUBLISH_ID_PATTERN",
    "ROW_COUNT_KEY",
    "TASK_COUNT_KEY",
    "AboutLabels",
    "LabelFormatVersion",
    "PublishedClass",
    "about",
    "classes_said",
]
