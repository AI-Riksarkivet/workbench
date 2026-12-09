"""The label format's version: one number that the published table, each export, the wire table and the draft name.

The label format is three things (`docs/design/renderer.md` §11): the draft's JSON (`annotator.projects.models.Draft`),
the wire table the canvas reads (`annotator.annotations.schema.EMPTY_SCHEMA`) and the published table
(`annotator.projects.publish.PUBLISHED_LABELS_SCHEMA`, `docs/PUBLISHED-LABELS.md`). A change to any of their content
moves this number for all three, so a reader tells today's format from the next on each of them.

An integer, as the draft's JSON holds it; Arrow schema metadata is a bytes map, so the two tables carry it as its decimal
text under :data:`FORMAT_VERSION_KEY`. The app's copy is `frontend/packages/labeling/src/label-format.json`, held to these
values by the suite (`test_annotate_versions.py`), by which it reads only a wire table and a draft of this version.

Version 2 holds a label's time as a whole number of its media's own units, a frame or a sample, with the media's time
base beside it (`time_start`, `time_end`, `time_base_num`, `time_base_den`; `workbench.media_time`): a float second
cannot name frame 269,999 of a 25 fps film. `docs/PUBLISHED-LABELS.md` § Time says why.
"""

from __future__ import annotations

from typing import Final, Literal


#: The label format's version: the one a draft may name (`annotator.projects.models.Draft.format_version`).
type LabelFormatVersion = Literal[2]

#: The label format's version.
LABEL_FORMAT_VERSION: Final[LabelFormatVersion] = 2

#: The schema metadata key the published table, each export's table and the wire table carry the version under. On a
#: Lance table it is fixed by the table's create: an append's schema metadata does not replace it, and compaction keeps
#: it (measured on pylance 15.0.0, 2026-12-08).
FORMAT_VERSION_KEY: Final = "annotation.format_version"


def format_metadata() -> dict[str, str]:
    """The schema metadata naming the label format's version, as a table of the format carries it."""
    return {FORMAT_VERSION_KEY: str(LABEL_FORMAT_VERSION)}
