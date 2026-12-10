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

Version 4 holds a brush mask as its run lengths (`annotator.projects.masks`: COCO's, column-major, in pycocotools'
compressed string) with its own height and width beside them (`mask`, `mask_height`, `mask_width`), where version 3 held
a base64 PNG `data:` URL: the draft's JSON, the wire table and the published table hold the same string
(:func:`mask_type`), which `pycocotools.mask.decode` reads as it is (`docs/PUBLISHED-LABELS.md` § Masks).
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Final, Literal


if TYPE_CHECKING:
    import pyarrow as pa


#: The label format's version: the one a draft may name (`annotator.projects.models.Draft.format_version`).
type LabelFormatVersion = Literal[4]

#: The label format's version.
LABEL_FORMAT_VERSION: Final[LabelFormatVersion] = 4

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


def mask_type() -> pa.DataType:
    """The Arrow type of a mask's counts in the wire table and the published table: ``string``, because COCO's own form
    of a mask's counts is a string: COCO's JSON keeps the compressed counts (`annotator.projects.masks`) as text, and
    `pycocotools.mask.decode` takes them as a ``str``, so a reader hands a published cell to it as it is. Lance stores a
    string natively (rask's `lance_docs`, `lance/guide/data_types.md` § String and Binary Types).

    A second reason, measured: as ``binary`` the column breaks the Hugging Face `datasets` Lance loader (5.2.0), which an
    export's card names; it reads the first row of every binary column to guess a media type and fails when that row is
    null, which a mask is on every row but a mask's (`test_a_hugging_face_export_loads_with_datasets_as_its_card_says`
    went red with the column ``binary``, 2026-12-09). Not ``large_string``: one mask is held
    to `annotator.text.MAX_MASK` bytes and a batch to the publish's byte budget, far inside 32-bit offsets. Not a Lance
    blob, which serves large media read lazily: a mask is a few kilobytes read whole with its row.

    Its height and width ride beside it as ``int32`` columns (`mask_height`, `mask_width`), not in the row's box: the box
    places and scales the mask on its picture, and a person may move or resize it, which changes no pixel of the mask.

    Imported here rather than at the top, so the draft's model, which names the version, imports no Arrow."""
    import pyarrow as pa

    return pa.string()
