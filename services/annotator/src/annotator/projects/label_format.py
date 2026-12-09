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

Version 3 carries a label's class (`label`) in the wire table and the published table as a dictionary of its names
(:func:`class_type`), so a table holds each class name once and its rows a small integer each, which a reader takes as
the class's code with no pass over the names (`docs/design/renderer.md` §2.5); every reader still reads names. The
draft's JSON holds the name on each shape, as it did.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Final, Literal


if TYPE_CHECKING:
    import pyarrow as pa


#: The label format's version: the one a draft may name (`annotator.projects.models.Draft.format_version`).
type LabelFormatVersion = Literal[3]

#: The label format's version.
LABEL_FORMAT_VERSION: Final[LabelFormatVersion] = 3

#: The schema metadata key the published table, each export's table and the wire table carry the version under. On a
#: Lance table it is fixed by the table's create: an append's schema metadata does not replace it, and compaction keeps
#: it (measured on pylance 15.0.0, 2026-12-08).
FORMAT_VERSION_KEY: Final = "annotation.format_version"


def format_metadata() -> dict[str, str]:
    """The schema metadata naming the label format's version, as a table of the format carries it."""
    return {FORMAT_VERSION_KEY: str(LABEL_FORMAT_VERSION)}


def class_type() -> pa.DataType:
    """The Arrow type of a label's class in the wire table and the published table: a dictionary of its names, as Arrow
    and Lance name it ``dict:string:int32:false`` (rask's `lance_docs`, `lance/format/table/schema.md` § Dictionary Type).

    ``int32`` indices, Arrow's default and the house's for closed text (`docs/design/data-path.md` §5), so no
    count of a project's classes outgrows the type. Measured on pylance 15.0.0 with pyarrow 25.0.0 (2026-12-09): a table
    created through a lance-namespace's doors and appended to with a batch of another dictionary reads back as this type,
    each fragment its own dictionary and every row its name; compaction keeps it. Lance's own append, and the directory
    catalog's insert, refuse plain strings into it, or a dictionary into a plain column (``Append with different
    schema``); rask's ``InsertIntoTable`` casts a batch to the table's schema instead, so there it is stored as the
    dictionary. Its files are the size of plain strings' (Lance dictionary-encodes a repeated string itself), and its
    Arrow is a fifth of theirs at 100,000 rows of 20 classes.

    Imported here rather than at the top, so the draft's model, which names the version, imports no Arrow."""
    import pyarrow as pa

    return pa.dictionary(pa.int32(), pa.string())
