"""The labels published from a dataset: which tables they are in, and one item's.

FINDING THEM. A lakehouse records what each write of a publish read (`annotator.projects.publish.publish_inputs`: the table
the items' rows are in), so its lineage names the tables written from the dataset's
(``GET /management/v1/table/{id}/downstream``, `docs/sjobod/catalog-openapi.json`, one link deep). Any other source's items
are in no lineage, and the annotator says which tables their labels went to, which the app names to this (``table``).
Either way a table named is opened as the person, its credential asked for by name, and is
labels only where its own schema metadata says so (`workbench.published_labels.about`), never by its name. The namespace it
is in is never opened or listed: a grant on the one table is what the person needs. A lineage may not name every table: an
item sent with no version of its table captured is no input of its publish where the lakehouse asks for no run
(`annotator.projects.saga._judged_run`), so the app asks the annotator beside it whatever the source, and names to this what
it was told.

WHAT IS NOT SAID. A table the person may not read, or that is gone, is left out with no word. So is the lineage's
``complete: false``: Sjöbod answers it when a table is hidden from the caller, among other reasons, so repeating it would
tell the very person who may not know of the labels that something is there. It is logged. What is said is what holds for
everyone: a lakehouse that did not answer, more tables than are looked at, a table that could not be read just now.

ONE ITEM'S. :func:`item_labels` reads the rows whose ``item_dataset`` is the dataset and whose ``item_keys`` hold the item's
key as a send writes it (`workbench.lancekit.keys.unit_key`), as the columns the canvas draws a task's work from
(`annotator.annotations.schema.EMPTY_SCHEMA`), so the app draws both with one layer. A recording or a film is one time line
that several items may be parts of, so there a whole document's labels are read: those whose key starts with the document's.
One item's filter is answered by a ``LABEL_LIST`` index on ``item_keys`` where the table has one, and by reading that column
where it has none, which a publish's does not. A document's is answered by no index: the keys that start with the document's
are found by reading the column, and the dataset's own list of the document's items is not the same question, since labels
of a part it holds no more would be left out (`docs/PERFORMANCE.md` § An item's published labels).

WHAT A READ HOLDS. The rows are found first, by their ids alone, then read as `workbench.lancekit.cells` reads any few rows,
which says what one holds: one label's cells decoded at a time, and labels asked for together only while the files they are in
hold little, or :data:`SLOT_FETCHED_BYTES` in the pod's scan slot, and one at a time, in the slot too, of a file larger than
that. It ends at :data:`MOST_LABEL_BYTES`. One label's own cells are what no bound holds: they are fetched, and decoded whole,
twice over. A cell of 40 MiB takes 80 MiB; Arrow's text ends at 2 GiB a cell.
"""

from __future__ import annotations

import json
import logging
import re
import threading
from collections.abc import Callable, Iterator, Sequence
from datetime import UTC, datetime
from typing import Any, Final, NamedTuple
from urllib.parse import quote, unquote

import httpx
import lance
import lance_namespace
import numpy as np
import numpy.typing as npt
import pyarrow as pa
import pyarrow.compute as pc
from pydantic import AwareDatetime, BaseModel, Field
from pydantic import ValidationError as MalformedError

from viewer.services.integrity import EXAMPLES, OutOfTime, Watch, key_hashes
from viewer.services.plain_rows import cut_text
from workbench.arrow_answers import compute, with_metadata
from workbench.build_slots import BuildSlots
from workbench.deadline import request_within
from workbench.exceptions import ForbiddenError, NotFoundError, UnprocessableError, ValidationError
from workbench.governed.token_exchange import LakehouseCaller
from workbench.lancekit.absence import reads_as_absent
from workbench.lancekit.answers import CallerGone
from workbench.lancekit.catalog import CALL_TIMEOUT_S, bounded
from workbench.lancekit.cells import ROW_ID, asked_together, bytes_on_disk, file_bytes, read_together, rows_named
from workbench.lancekit.descriptor import Search
from workbench.lancekit.introspect import TableAt, is_text_type
from workbench.lancekit.keys import doc_of_key, unit_key
from workbench.lancekit.one_read import at_once
from workbench.lancekit.predicate import and_, eq, or_, quote_literal
from workbench.lancekit.read_summary import cut, opened, scan, scan_batches
from workbench.lancekit.registry import DatasetHandle, open_once
from workbench.lancekit.row_filters import quote_column
from workbench.lancekit.scans import SCAN_OPTIONS, in_scan_slot, require_read_within
from workbench.media.state import AppState
from workbench.published_labels import FORMAT_VERSION_KEY, MAX_LEVELS, NO_SHAPE, AboutLabels, PublishedClass, about
from workbench.sources import Located, SjobodSource, SourceIdentity


logger = logging.getLogger(__name__)

#: The most tables looked at to list a dataset's publishes, those written last first.
MOST_LOOKED_AT: Final = 32
#: The most tables one listing may be named beside those the lakehouse names, and the most publishes it may be asked for.
MOST_NAMED: Final = 32
MOST_SOUGHT: Final = 2
#: How many characters of a publish's id its table's name ends in (`annotator.projects.saga.table_id_for`), and the most of a
#: project's short name that is read.
_ID_IN_NAME: Final = 12
SLUG_CHARS: Final = 256
#: How many tables Sjöbod's lineage answers at most.
LINEAGE_TABLES: Final = 500
#: The most labels one read answers (what one draft may hold, `annotator.state.store.MAX_SHAPES`), and the most bytes of
#: Arrow they may take.
MOST_LABELS: Final = 10_000
MOST_LABEL_BYTES: Final = 16 * 1024 * 1024
#: The most bytes the files an item's labels are in may hold to be read together in the pod's scan slot, which sets 256 MiB aside.
SLOT_FETCHED_BYTES: Final = 144 * 1024 * 1024
#: The scan of the few narrow columns an item is found or counted by, several fragments ahead: a publish has one for each of
#: its writes, and one read after another each costs its round trips to the store. Of 1,000,000 labels in 29 fragments, on a
#: store that waits 20 ms: 690 ms one fragment ahead, 71 ms with 16 (measured 2026-12-25, pylance 15.0.0). As many as
#: :data:`KEYS_AHEAD_BYTES` of those columns are in (:func:`_key_scan_options`).
FILES_AHEAD: Final = 16
KEYS_AHEAD_BYTES: Final = 64 * 1024 * 1024
#: The longest cells read, in characters (an outline's in numbers): what the annotator takes at most (`annotator.text`), so no
#: label it published is cut. A longer text is cut and any other left out, and the answer says of how many labels.
TEXT_CHARS: Final = 1024 * 1024
MASK_CHARS: Final = 4 * 1024 * 1024
FIELDS_CHARS: Final = 64 * 1024
LINKS_CHARS: Final = 1024 * 1024
OUTLINE_NUMBERS: Final = 1024 * 1024
NAME_CHARS: Final = 4096
KEY_CHARS: Final = 2048

#: The most items whose keys are held to count the labels of those that are gone, 16 bytes each.
MOST_ITEMS: Final = 1_000_000
#: How many keys are taken apart at once.
_KEYS_AT_ONCE: Final = 8192
_WHOLE: Final = re.compile(r"-?[0-9]{1,18}")

#: Why a deployment offers no published labels at all.
NO_LAKEHOUSE: Final = "Labels are published to a lakehouse, and this deployment names none"

#: A published column, by the name the canvas's own rows give it (`annotator.annotations.schema.EMPTY_SCHEMA`).
_AS_DRAWN: Final[dict[str, str]] = {
    "id": "annotation_id",
    "metadata": "attributes",
    "reviewer": "accepted_by",
    **{
        name: name
        for name in (
            "task_id",
            "shape_type",
            "x",
            "y",
            "width",
            "height",
            "rotation",
            "polygon",
            "time_start",
            "time_end",
            "time_base_num",
            "time_base_den",
            "text",
            "parent_id",
            "char_start",
            "char_end",
            "label",
            "label_path",
            "source",
            "confidence",
            "model_version",
            "group",
            "difficult",
            "links",
            "mask",
            "mask_height",
            "mask_width",
            "annotated_by",
            "annotated_at",
            "reviewed_by",
            "reviewed_at",
        )
    },
}
#: What is read beside them, to say the rest of the answer from.
_BESIDE: Final = ("item_table", "item_table_version", "item_table_uuid", "model_id", "accepted_kind")

type _Judge = Callable[[pa.DataType], bool]


def _is_list(of: _Judge) -> _Judge:
    return lambda kind: (pa.types.is_list(kind) or pa.types.is_large_list(kind)) and of(kind.value_type)


def _is_json(kind: pa.DataType) -> bool:
    return isinstance(kind, pa.JsonType)


#: The columns the reads take, with what each must hold, by what to call it.
_HOLDS: Final[dict[str, tuple[_Judge, tuple[str, ...]]]] = {
    "text": (
        is_text_type,
        (
            *(
                "annotation_id",
                "accepted_by",
                "accepted_kind",
                "annotated_by",
                "group",
                "item_dataset",
                "item_table",
                "item_table_uuid",
                "label",
                "mask",
                "model_id",
            ),
            *("model_version", "parent_id", "reviewed_by", "shape_type", "source", "task_id", "text"),
        ),
    ),
    "numbers": (pa.types.is_floating, ("confidence", "height", "rotation", "width", "x", "y")),
    "whole numbers": (
        pa.types.is_integer,
        ("char_end", "char_start", "item_table_version", "mask_height", "mask_width", "time_base_den", "time_base_num", "time_end", "time_start"),
    ),
    "yes or no": (pa.types.is_boolean, ("difficult",)),
    "times": (pa.types.is_timestamp, ("annotated_at", "reviewed_at")),
    "JSON": (_is_json, ("attributes", "links")),
    "lists of text": (_is_list(is_text_type), ("item_keys", "label_path")),
    "lists of numbers": (_is_list(pa.types.is_floating), ("polygon",)),
}


def _undrawn(said: AboutLabels, schema: pa.Schema) -> str | None:
    """Why the labels of a table that says it holds some cannot be drawn, or ``None`` where they can: they are of a format
    this release does not read, or the table is not of the format it names."""
    if not said.readable:
        return f"its labels are of format {said.format_version}, which this version of the workbench cannot draw"
    if said.classes is None:
        return f"its table does not name its project's classes, as labels of format {said.format_version} do"
    for holds, (judge, names) in _HOLDS.items():
        for name in names:
            if schema.get_field_index(name) < 0 or not judge(schema.field(name).type):
                return f"its table has no column {name} that holds {holds}, which labels of format {said.format_version} have"
    return None


class Publish(BaseModel):
    """One publish of a project's labels, as its table says."""

    #: The table by its qualified name, and the version it was found at, as a read names one (`TableAt.written`).
    table: str
    at: str
    project_id: str
    #: The project's short name; ``None`` where the table's format has no column of it.
    project: str | None = None
    publish_id: str
    published_at: AwareDatetime | None = None
    #: The items whose labels were accepted, of every dataset the project labelled.
    items: int | None = None
    #: The rows the table holds now, and those the whole publish does: fewer while it is being written, or was given up.
    rows: int
    of_rows: int | None = None
    #: The project's classes in its order, which its labels are coloured by.
    classes: tuple[PublishedClass, ...] = ()
    #: Why this release cannot draw the labels, or ``None`` where it draws them.
    undrawn: str | None = None


class PublishedLabels(BaseModel):
    """The publishes a person may read the labels of, each project's newest first, the project published last first."""

    publishes: list[Publish] = Field(default_factory=list)
    #: What was left out, or could not be asked, in words.
    said: list[str] = Field(default_factory=list)


class _Table(BaseModel):
    uuid: str
    name: str
    standing: bool


class _Commit(BaseModel):
    committed_at: AwareDatetime | None = None


class _Link(BaseModel):
    output: str
    first_declared_at: AwareDatetime
    commit: _Commit | None = None


class _Lineage(BaseModel):
    """The lakehouse's answer (`docs/sjobod/catalog-openapi.json`, TableLineage)."""

    tables: list[_Table]
    links: list[_Link]
    complete: bool


class _Found(BaseModel):
    """The tables a dataset's lineage names, those written last first, and what is said of the asking."""

    names: list[str] = Field(default_factory=list)
    said: list[str] = Field(default_factory=list)


def _written_from(source: SjobodSource, caller: LakehouseCaller, handle: DatasetHandle, table: str) -> _Found:
    """The lakehouse tables written from ``table``, asked on the token the dataset is read with."""
    if source.uri is None:
        raise TypeError(f"source {source.name!r} is a directory, which keeps no lineage")
    bearer = caller.service if source.identity is SourceIdentity.SERVICE else caller.token
    identifier = quote(source.delimiter.join(handle.table_id(table)), safe="")
    try:
        with httpx.Client(follow_redirects=False) as http:
            answer = request_within(
                http,
                "GET",
                f"{source.uri.rstrip('/')}/management/v1/table/{identifier}/downstream",
                seconds=CALL_TIMEOUT_S,
                params={"depth": "1", "delimiter": source.delimiter},
                headers={} if bearer is None else {"Authorization": f"Bearer {bearer()}"},
            )
        answer.raise_for_status()
        lineage = _Lineage.model_validate_json(answer.content)
    except (httpx.HTTPError, MalformedError):
        logger.warning("the lakehouse did not answer what was written from %s/%s", handle.id, table, exc_info=True)
        return _Found(said=["The lakehouse did not say what was published from this dataset"])
    if not lineage.complete:
        logger.info("the lakehouse's answer of what was written from %s/%s leaves tables out", handle.id, table)
    written: dict[str, AwareDatetime] = {}
    for link in lineage.links:
        at = link.commit.committed_at if link.commit is not None and link.commit.committed_at is not None else link.first_declared_at
        written[link.output] = max(at, written.get(link.output, at))
    standing = [found for found in lineage.tables if found.standing and found.uuid in written]
    standing.sort(key=lambda found: written[found.uuid], reverse=True)
    more = len(lineage.tables) >= LINEAGE_TABLES
    return _Found(
        names=[f"{source.name}~{found.name}" for found in standing],
        said=[f"More than {LINEAGE_TABLES} tables were written from this dataset, and labels in the others are not listed"] if more else [],
    )


def _row_tables(handle: DatasetHandle) -> list[str]:
    """The tables a send may record an item as read from (`annotator.corpus.input_tables`), so what a publish names as its
    inputs: each declared search's."""
    declared = handle.descriptor.declared
    return list(dict.fromkeys(search.row_table for search in declared.searches)) if declared is not None else []


#: What an open fails with for a table that is not the caller's to read, or not there.
_NOT_THEIRS: Final = (
    ForbiddenError,
    NotFoundError,
    lance_namespace.PermissionDeniedError,
    lance_namespace.TableNotFoundError,
    lance_namespace.NamespaceNotFoundError,
)


def _not_theirs(failed: BaseException) -> bool:
    return isinstance(failed, _NOT_THEIRS) or (isinstance(failed, ValueError | OSError) and reads_as_absent(failed))


def _labels_table(state: AppState, qualified: str) -> Located:
    """The table ``qualified`` names in the deployment's lakehouse, where alone labels are published.

    Raises:
        UnprocessableError: It names no table of it.
    """
    lakehouse = state.settings.sources.lakehouse
    try:
        located = state.settings.sources.table_named(qualified)
    except ValueError as exc:
        raise UnprocessableError(f"{qualified!r} names no table: {exc}") from exc
    if lakehouse is None or located.source.name != lakehouse.name:
        raise UnprocessableError(f"{qualified!r} is no table of the lakehouse labels are published to")
    return located


def _told(state: AppState, caller: LakehouseCaller, qualified: str) -> Publish | None:
    """What the table ``qualified`` says of itself as a publish, or ``None`` where it holds no labels."""
    located = _labels_table(state, qualified)
    ds = open_once(located.source, caller, located.identifier, state.registry.session(located.source))
    opened(qualified, int(ds.version))
    said = about(ds.schema.metadata)
    if said is None:
        return None
    # The project's short name and the publish's instant are on every row: the first says them.
    named: dict[str, str] = {}
    if (at := ds.schema.get_field_index("project_slug")) >= 0 and is_text_type(kind := ds.schema.field(at).type):
        named["slug"] = cut_text("`project_slug`", SLUG_CHARS, dictionary=pa.types.is_dictionary(kind))
    if (at := ds.schema.get_field_index("published_at")) >= 0 and pa.types.is_timestamp(ds.schema.field(at).type):
        named["at"] = "`published_at`"
    first: dict[str, Any] = next(iter(scan(ds, columns=named, limit=1, batch_size=1, batch_readahead=1).to_pylist()), {}) if named else {}
    published_at = first.get("at")
    return Publish(
        table=qualified,
        at=TableAt.of(ds).written,
        project_id=said.project_id,
        project=first.get("slug") or None,
        publish_id=said.publish_id,
        published_at=published_at.replace(tzinfo=UTC) if published_at is not None and published_at.tzinfo is None else published_at,
        items=said.items,
        rows=bounded(ds.count_rows),
        of_rows=said.rows,
        classes=said.classes or (),
        undrawn=_undrawn(said, ds.schema),
    )


def _in_order(publishes: Sequence[Publish]) -> list[Publish]:
    """Each project's publishes together, its newest first; the project published last first."""

    def when(publish: Publish) -> float:
        return publish.published_at.timestamp() if publish.published_at is not None else 0.0

    newest: dict[str, float] = {}
    for publish in publishes:
        newest[publish.project_id] = max(when(publish), newest.get(publish.project_id, 0.0))
    return sorted(publishes, key=lambda p: (-newest[p.project_id], p.project_id, -when(p), p.table))


def published_labels(state: AppState, handle: DatasetHandle, caller: LakehouseCaller, named: Sequence[str], sought: Sequence[str]) -> PublishedLabels:
    """The publishes of ``handle``'s dataset that ``caller`` may read: of the tables its lineage names and those ``named``, one
    the caller may not read left out with no word. Of more tables than are looked at, those whose name ends as the table of a
    publish ``sought`` does are looked at first; what a table is, its own metadata alone says.

    Raises:
        UnprocessableError: A table ``named`` is none of the lakehouse's.
    """
    for qualified in named:
        _labels_table(state, qualified)
    source = handle.source
    written: list[_Found] = []
    if isinstance(source, SjobodSource) and source.uri is not None:
        written = [_written_from(source, caller, handle, table) for table in _row_tables(handle)]
    said = list(dict.fromkeys(line for found in written for line in found.said))
    ends = tuple(f"_{publish_id[:_ID_IN_NAME]}" for publish_id in sought)
    names = sorted(dict.fromkeys(name for found in written for name in found.names), key=lambda name: not name.endswith(ends))
    if len(names) > MOST_LOOKED_AT:
        said.append(f"The {MOST_LOOKED_AT} tables written last from this dataset were looked at, of {len(names)}")
        cut("tables looked at for labels", f"{MOST_LOOKED_AT} of {len(names)}")
    asked = list(dict.fromkeys([*named, *names[:MOST_LOOKED_AT]]))
    told = at_once([(qualified, lambda qualified=qualified: _told(state, caller, qualified)) for qualified in asked])
    publishes: dict[str, Publish] = {}
    unread = 0
    for qualified, answer in told.items():
        if isinstance(answer, Publish):
            publishes.setdefault(answer.publish_id, answer)
        elif isinstance(answer, BaseException) and not _not_theirs(answer):
            if not isinstance(answer, Exception):
                raise answer
            unread += 1
            logger.warning("%s could not be read to see whether it holds labels", qualified, exc_info=answer)
    if unread:
        said.append(f"{unread} table{'' if unread == 1 else 's'} that may hold labels could not be read just now")
    return PublishedLabels(publishes=_in_order(list(publishes.values())), said=said)


def labels_opened(state: AppState, handle: DatasetHandle, caller: LakehouseCaller, qualified: str, at: TableAt) -> tuple[lance.LanceDataset, AboutLabels]:
    """The labels table ``qualified`` at ``at``, opened as ``caller`` or held open for them
    (`workbench.lancekit.registry.DatasetRegistry.table`), and what it says of itself. The lakehouse is asked at the same time
    which tables the items' are now, which :func:`_made_on` compares.

    Raises:
        NotFoundError: It holds no labels, or no such table is there for the caller, which reads the same.
        UnprocessableError: Its labels cannot be drawn: they are of a format this release does not read, or the table lacks
            what that format has.
    """
    located = _labels_table(state, qualified)
    asks: list[tuple[str, Callable[[], Any]]] = [("labels", lambda: state.registry.table(located.source, located.identifier, caller, at))]
    asks += [(f"items {table}", lambda table=table: handle.table_identity(table)) for table in _row_tables(handle)]
    ds = at_once(asks)["labels"]
    if isinstance(ds, BaseException):
        if _not_theirs(ds):
            raise NotFoundError(f"no labels are published in {qualified!r} that you can read") from ds
        raise ds
    said = about(ds.schema.metadata)
    if said is None:
        raise NotFoundError(f"no labels are published in {qualified!r} that you can read")
    if (why := _undrawn(said, ds.schema)) is not None:
        raise UnprocessableError(f"the labels in {qualified!r} cannot be drawn: {why}")
    return ds, said


def of_dataset(state: AppState, handle: DatasetHandle) -> str:
    """The predicate for the labels of ``handle``'s items: a send that named no dataset was of the deployment's default."""
    named = eq("item_dataset", handle.id)
    return or_(named, eq("item_dataset", "")) if handle.id == state.settings.default_dataset else named


def read_from(handle: DatasetHandle, search: Search | None) -> str | None:
    """The predicate for the labels made on the rows of ``search``'s table, since one key in two tables is two items; ``None``
    where the dataset lists its items by one table alone. The default search's are also those that name no table, or one the
    dataset lists its items by no more."""
    declared = handle.declared
    own = search.row_table if search is not None else None
    others = [handle.qualified_table(table) for table in _row_tables(handle) if table != own]
    if search is None or not others:
        return None
    if declared.search is not None and own == declared.search.row_table:
        return or_("item_table IS NULL", f"item_table NOT IN ({', '.join(quote_literal(table) for table in others)})")
    return eq("item_table", handle.qualified_table(search.row_table))


def _of_item(handle: DatasetHandle, key: Sequence[str], search: Search | None, *, document: bool) -> str:
    """The predicate for the labels of the item ``key`` names among the rows of ``search``'s table, or of every item of its
    document, whichever table lists it."""
    doc_of_key(handle.declared, key)
    if not document:
        named = f"array_has(item_keys, {quote_literal(unit_key(key))})"
        where = read_from(handle, search)
        return named if where is None else and_(named, f"({where})")
    doc = unit_key(key[:1])
    # A document that is an item itself, or whose items are its parts.
    return or_(f"array_has(item_keys, {quote_literal(doc)})", f"starts_with(item_keys[1], {quote_literal(f'{doc}/')})")


#: The longest cell answered of each column whose cells are bounded one by one; any other text's is :data:`NAME_CHARS`.
_LONGEST: Final = {"text": TEXT_CHARS, "mask": MASK_CHARS, "attributes": FIELDS_CHARS, "links": LINKS_CHARS, "polygon": OUTLINE_NUMBERS}


def _cells(schema: pa.Schema) -> dict[str, str]:
    """The columns read: a JSON value's text and a name of a dictionary cut by Lance, any other as it is, for
    :func:`_held_short`, since an expression a column for each batch of one label costs more than its read."""
    cells = {"item_key": f"left(item_keys[1], {KEY_CHARS})"}
    for name in dict.fromkeys([*_AS_DRAWN.values(), *_BESIDE]):
        kind, quoted = schema.field(name).type, quote_column(name)
        if _is_json(kind):
            cells[name] = f"left(json_extract({quoted}, '$'), {_LONGEST[name] + 1})"
        elif pa.types.is_dictionary(kind):
            cells[name] = cut_text(quoted, _LONGEST[name] + 1 if name in _LONGEST else NAME_CHARS, dictionary=True)
        else:
            cells[name] = quoted
    return cells


def _held_short(read: pa.Table) -> tuple[pa.Table, int]:
    """``read`` with no cell past its bound, and how many of its labels had one: a text ends there, and a mask, an outline,
    the fields or the links, of which a part says nothing, are left out. A name's end is cut with no word, and what is no
    path of classes (longer than a name may be, more names than classes go levels deep, or one of them missing) is left out
    with none, since its class is named beside it."""
    for name in read.column_names:
        if name not in _LONGEST and is_text_type(read.schema.field(name).type):
            names = compute("utf8_slice_codeunits", read.column(name), options=pc.SliceOptions(start=0, stop=NAME_CHARS))
            read = read.set_column(read.schema.get_field_index(name), name, names)
    paths = read.column("label_path").cast(pa.list_(pa.string()))
    # The joined names are null where one of them is.
    short = compute("less_equal", compute("utf8_length", compute("binary_join", paths, "")), NAME_CHARS)
    path = compute("and", compute("less_equal", compute("list_value_length", paths), MAX_LEVELS), compute("coalesce", short, pa.scalar(False)))
    paths = compute("if_else", path, paths, pa.scalar(None, paths.type))
    read = read.set_column(read.schema.get_field_index("label_path"), "label_path", paths)
    past = pa.array(np.zeros(read.num_rows, dtype=bool))
    for name, most in _LONGEST.items():
        column = read.column(name)
        lengths = compute("list_value_length" if name == "polygon" else "utf8_length", column)
        over = compute("coalesce", compute("greater", lengths, most), pa.scalar(False))
        if not compute("any", over).as_py():
            continue
        shorter = (
            compute("utf8_slice_codeunits", column, options=pc.SliceOptions(start=0, stop=most)) if name == "text" else pa.nulls(read.num_rows, column.type)
        )
        read = read.set_column(read.schema.get_field_index(name), name, compute("if_else", over, shorter, column))
        past = compute("or", past, over)
    return read, compute("sum", past).as_py() or 0


def _key_scan_options(ds: lance.LanceDataset, columns: Sequence[str]) -> dict[str, Any]:
    """The options of a scan of the narrow ``columns``: as many files ahead as hold :data:`KEYS_AHEAD_BYTES` of them, each
    counted as the largest there is."""
    on_disk = bytes_on_disk(ds)
    read = sum(on_disk.get(name, 0) for name in columns)
    ahead = FILES_AHEAD
    if read > KEYS_AHEAD_BYTES:
        largest = min(read, max(file_bytes(fragment) or read for fragment in ds.get_fragments()))
        ahead = max(1, min(FILES_AHEAD, KEYS_AHEAD_BYTES // largest))
    return SCAN_OPTIONS | {"fragment_readahead": ahead}


#: The columns an item's labels are found by.
_FOUND_BY: Final = ("item_keys", "item_dataset", "shape_type")


def _require_found_within(ds: lance.LanceDataset, found_by: Sequence[str], *, document: bool) -> None:
    """Refuse to look for an item's labels where that reads more than a scan may: the columns the filter names, but the
    keys an index holds."""
    rows = bounded(ds.count_rows)
    covered = max((index.num_rows_indexed for index in ds.describe_indices() if index.field_names == ["item_keys"]), default=0)
    unread = dict.fromkeys(found_by, rows) | {"item_keys": rows if document else max(0, rows - covered)}
    try:
        require_read_within(ds, unread, doing="looking for an item's labels", may="one read may take", helps="so none are shown")
    except ValidationError as exc:
        raise UnprocessableError(str(exc)) from exc


def _plain(read: pa.Table) -> pa.Table:
    """``read`` with each text as Arrow's own ``string``, whichever text type its table holds."""
    return pa.table(
        {name: column.cast(pa.string()) if is_text_type(column.type) else column for name, column in zip(read.column_names, read.columns, strict=True)}
    )


def _read(ds: lance.LanceDataset, groups: list[list[int]], check: Callable[[], None]) -> tuple[pa.Table, int, bool]:
    """The labels of ``groups`` (`workbench.lancekit.cells.asked_together`), how many had a cell past its bound, and whether all
    of them fit :data:`MOST_LABEL_BYTES`; ``check`` ends it where nobody waits."""
    short = size = 0

    def held_short(labels: pa.Table) -> pa.Table:
        nonlocal short
        labels, cells = _held_short(_plain(labels))
        short += cells
        return labels

    read: list[pa.Table] = []
    # An item with no label is answered the columns.
    for asked in [rows_named(group) for group in groups] or ["false"]:
        labels, whole = read_together(
            ds,
            _cells(ds.schema),
            held_short,
            longest=max(TEXT_CHARS, MASK_CHARS, FIELDS_CHARS, LINKS_CHARS),
            room=MOST_LABEL_BYTES - size,
            check=check,
            filter=asked,
        )
        read.append(labels.drop_columns([ROW_ID]))
        size += labels.nbytes
        if not whole:
            return pa.concat_tables(read), short, False
    return pa.concat_tables(read), short, True


def item_labels(
    handle: DatasetHandle,
    ds: lance.LanceDataset,
    said: AboutLabels,
    of: str,
    key: Sequence[str],
    search: Search | None,
    *,
    document: bool,
    slots: BuildSlots,
    stop: threading.Event,
) -> pa.Table:
    """The labels ``ds`` (:func:`labels_opened`) holds of the item ``key`` names among the rows of ``search``'s table, in the columns the canvas draws, or of its
    whole ``document``, ``of`` the dataset (:func:`of_dataset`), in one of ``slots`` where they are in files too large to read
    beside others, until ``stop`` says nobody waits; the metadata's ``labels`` says what a bound cut and which other version of
    its rows they were made on.

    Raises:
        BuildsBusy: They are read in a slot, and each is taken.
        CallerGone: ``stop`` was set.
        UnprocessableError: The key is of another shape than the dataset's, or finding its labels would read too much.
    """
    where = _drawn(of, _of_item(handle, key, search, document=document))
    found_by = [*_FOUND_BY, *([] if document or read_from(handle, search) is None else ["item_table"])]
    _require_found_within(ds, found_by, document=document)
    found = scan(ds, columns=[], filter=where, with_row_id=True, with_row_address=True, limit=MOST_LABELS + 1, **_key_scan_options(ds, found_by))
    past = found.num_rows > MOST_LABELS
    groups, slotted = asked_together(ds, found.slice(0, MOST_LABELS), _cells(ds.schema), slot_bytes=SLOT_FETCHED_BYTES)

    def waited_for() -> None:
        if stop.is_set():
            raise CallerGone("nobody waits for these labels")

    if slotted:
        read, short, whole = in_scan_slot(slots, stop, lambda check: _read(ds, groups, check), doing="reading these labels", helps="try again")
    else:
        read, short, whole = _read(ds, groups, waited_for)
    stopped = f"the first {MOST_LABELS:,}" if past else None
    if not whole:
        stopped = f"the first {read.num_rows:,}, which take {MOST_LABEL_BYTES // (1024 * 1024)} MiB"
    if stopped is not None:
        cut("labels of one item", stopped)
    if short:
        cut("longest text, mask, outline or fields of a label", f"{short:,} left out or cut")
    facts = {"cut": stopped, "shortened": short, "publish_id": said.publish_id, **_made_on(handle, read)}
    return with_metadata(_as_drawn(read), labels=facts, **{FORMAT_VERSION_KEY: said.format_version})


def made_on_now(handle: DatasetHandle) -> list[tuple[str, int, str | None]]:
    """The items' tables by their qualified names, each with its version and identity as this read has it, which an answer
    that says what the labels were made on depends on."""
    tables = handle.descriptor.tables
    return [(handle.qualified_table(name), tables[name].version, handle.table_identity(name)) for name in _row_tables(handle) if name in tables]


def _made_on(handle: DatasetHandle, read: pa.Table) -> dict[str, Any]:
    """Which other versions of the table its items were read from the labels were made on, and whether of a table since made
    again. Of a table the dataset lists its items by no more, neither is said."""
    now = {name: (version, identity) for name, version, identity in made_on_now(handle)}
    versions: set[int] = set()
    made_again = False
    for row in read.group_by(["item_table", "item_table_version", "item_table_uuid"]).aggregate([]).to_pylist():
        if (standing := now.get(row["item_table"])) is None:
            continue
        version, identity = standing
        if (made := row["item_table_version"]) not in {None, version}:
            versions.add(made)
        made_again |= bool(row["item_table_uuid"]) and identity not in {None, row["item_table_uuid"]}
    return {"other_versions": sorted(versions), "made_again": made_again}


def _links(text: str | None) -> str:
    """A row's links as the canvas reads them: a published link names its end ``to``, a draft's ``to_shape``. One that names no
    end is no link."""
    if not text or text == "[]":
        return "[]"
    try:
        links = json.loads(text)
    except (ValueError, RecursionError):
        return "[]"
    named = [link for link in links if isinstance(link, dict) and isinstance(link.get("to"), str)] if isinstance(links, list) else []
    return json.dumps([{"name": str(link.get("name") or ""), "to_shape": link["to"]} for link in named], separators=(",", ":"))


def _fields(text: str | None) -> str:
    """A row's fields where they are an object of them, and none where they are anything else."""
    return text if text is not None and text.lstrip().startswith("{") else "{}"


def _as_drawn(read: pa.Table) -> pa.Table:
    """``read``'s rows by the names and in the forms the canvas's own have."""
    columns: dict[str, pa.Array | pa.ChunkedArray] = {name: read.column(column) for name, column in _AS_DRAWN.items()}
    # A model's label is `model` beside its model's id here, and `model:<id>` in a draft.
    models = compute("binary_join_element_wise", "model", read.column("model_id"), ":")
    columns["source"] = compute("if_else", compute("equal", columns["source"], "model"), compute("coalesce", models, columns["source"]), columns["source"])
    columns["links"] = pa.array([_links(text) for text in columns["links"].to_pylist()], pa.string())
    columns["metadata"] = pa.array([_fields(text) for text in columns["metadata"].to_pylist()], pa.string())
    columns["auto_accepted"] = compute("equal", read.column("accepted_kind"), "model-auto")
    return pa.table({**columns, "status": pa.repeat("accepted", read.num_rows), "item_key": read.column("item_key")})


class GoneLabels(BaseModel):
    """How many of a publish's labels are of items the dataset holds no more, as counted when a person asked."""

    made_at: AwareDatetime
    #: The items the publish labelled in this dataset, of those read, and how many of them the dataset holds no more.
    items: int = 0
    gone: int | None = None
    #: The labels on the items that are gone.
    labels: int | None = None
    #: The first few of them, by their key's values.
    examples: list[list[str]] = Field(default_factory=list)
    #: Why nothing was counted, or why not everything was.
    said: str | None = None

    @property
    def whole(self) -> bool:
        """Whether time cut nothing, so that asking again would say no more."""
        return self.said is None or not self.said.startswith("the check stopped")


class ItemRows(NamedTuple):
    """The items a dataset lists by one of its tables: the table that holds a row for each, open, and the columns an item is
    named by there, and the predicate for the labels made on them (:func:`read_from`)."""

    table: str
    items: lance.LanceDataset | None
    columns: list[str]
    where: str | None


def item_tables(handle: DatasetHandle) -> list[ItemRows]:
    """Where each item of the dataset has its row: one table's items after another's, the default search's first. Items it
    lists by no search have theirs in their documents' table, as the default's do where its own lacks part of their key."""
    declared = handle.declared
    fields = declared.identity.item_fields

    def holds(table: str) -> bool:
        info = handle.descriptor.tables.get(table)
        return info is not None and all(info.column(field) is not None for field in fields)

    documents = declared.document.table if declared.document is not None else None
    listed: dict[str, ItemRows] = {}
    for search in declared.searches or [None]:
        own = search.row_table if search is not None else None
        if own in listed:
            continue
        candidates = [own, documents] if search is declared.search else [own]
        table = next((name for name in candidates if name is not None and holds(name)), None)
        rows = handle.dataset(table) if table is not None else None
        listed[own or ""] = ItemRows(table or own or "", rows, fields, read_from(handle, search))
    return list(listed.values())


def _typed(keys: list[str], schema: pa.Schema, columns: list[str]) -> tuple[list[pa.Array], npt.NDArray[np.bool_]]:
    """The values each of ``keys``, as a send writes an item's, names: a column each in the type its table holds it in, and which
    of the keys can be a row's at all. Another number of values than the key has, or text for a number, is no row's."""
    parts = [[unquote(segment) for segment in key.split("/")] for key in keys]
    fits = np.fromiter((len(part) == len(columns) for part in parts), dtype=bool, count=len(parts))
    typed: list[pa.Array] = []
    for i, name in enumerate(columns):
        whole = pa.types.is_integer(schema.field(name).type)
        values: list[Any] = []
        for at, part in enumerate(parts):
            value = part[i] if fits[at] else None
            if whole:
                number = int(value) if value is not None and _WHOLE.fullmatch(value) else None
                fits[at] = fits[at] and number is not None
                values.append(number or 0)
            else:
                values.append(value or "")
        typed.append(pa.array(values, pa.int64() if whole else pa.large_string()))
    return typed, fits


class _Items:
    """The items a publish labelled, each as a 64-bit hash of its key and how many labels it has: 16 bytes an item."""

    def __init__(self) -> None:
        self.keys = np.empty(0, np.uint64)
        self.labels = np.empty(0, np.int64)
        self._met: list[tuple[npt.NDArray[np.uint64], npt.NDArray[np.int64]]] = []
        self._waiting = 0

    def add(self, keys: npt.NDArray[np.uint64], labels: npt.NDArray[np.int64]) -> None:
        self._met.append((keys, labels))
        self._waiting += len(keys)
        if self._waiting >= MOST_ITEMS // 4:
            self.settle()

    def settle(self) -> None:
        """Bring what was met since into the one sorted list."""
        if self._met:
            keys = np.concatenate([self.keys, *(met for met, _ in self._met)])
            labels = np.concatenate([self.labels, *(count for _, count in self._met)])
            order = np.argsort(keys, kind="stable")
            keys, labels = keys[order], labels[order]
            first = np.flatnonzero(np.concatenate([[True], keys[1:] != keys[:-1]])) if len(keys) else np.empty(0, np.int64)
            self.keys, self.labels = keys[first], np.add.reduceat(labels, first) if len(first) else labels
            self._met, self._waiting = [], 0


#: What an item's key is read as from a labels table, one character past the longest a send takes, which is no item's.
_ITEM_KEY: Final = {"item": f"left(item_keys[1], {KEY_CHARS + 1})"}


def _labelled(labels: lance.LanceDataset, where: str, items: pa.Schema, columns: list[str]) -> Iterator[tuple[list[str], Any, Any, Any]]:
    """The items the ``labels`` that ``where`` admits are of, a few thousand at a time: their keys, the hash of each, which can be
    a row's of ``items`` by its ``columns``, and how many labels each has there."""
    for batch in scan_batches(labels, columns=_ITEM_KEY, filter=where, **_key_scan_options(labels, _FOUND_BY)):
        counts = compute("value_counts", batch.column(0))
        for start in range(0, len(counts), _KEYS_AT_ONCE):
            part = counts.slice(start, _KEYS_AT_ONCE)
            keys = [key or "" for key in part.field("values").to_pylist()]
            typed, fits = _typed(keys, items, columns)
            hashes = key_hashes(*typed)
            if not fits.all():
                # Of no row, whichever: told from every other by its text.
                hashes = np.where(fits, hashes, key_hashes(pa.array(keys, pa.large_string())))
            yield keys, hashes, fits, part.field("counts").to_numpy(zero_copy_only=False)


def gone_labels(labels: lance.LanceDataset, of: str, tables: Sequence[ItemRows], check: Callable[[], None]) -> GoneLabels:
    """How many of the ``labels`` of a dataset (``of``, :func:`of_dataset`) are of items it holds no more, each item looked for
    in the table it was read from (``tables``, :func:`item_tables`), stopping where ``check`` (nobody waits) raises. Held of
    each labelled item is a 64-bit hash of its key, as a check of the dataset's keys holds (`viewer.services.integrity`), and
    how many labels it has: 16 bytes, of at most :data:`MOST_ITEMS`. The columns read of any table are at most the bytes on
    disk any scan may read, and it all stops after the check's own time. Where a bound stops it, no count is given, since an
    item not found might be in what was not read."""
    watch = Watch(check)
    report = GoneLabels(made_at=datetime.now(UTC))
    if not tables or any(rows.items is None for rows in tables):
        report.said = "this dataset's description names no table that holds a row for each item"
        return report
    try:
        found_by = [*_FOUND_BY, *(["item_table"] if len(tables) > 1 else [])]
        _require_keys_within(labels, found_by, "reading whose the labels are")
        looked = [(rows, rows.items) for rows in tables if rows.items is not None]
        lost: list[tuple[ItemRows, pa.Schema, npt.NDArray[np.uint64]]] = []
        unheld = 0
        for rows, items in looked:
            _require_keys_within(items, rows.columns, "comparing with the dataset's items")
            named, unnamed = _Items(), _Items()
            for _, hashes, fits, counts in _labelled(labels, _drawn(of, rows.where), items.schema, rows.columns):
                named.add(hashes[fits], counts[fits])
                unnamed.add(hashes[~fits], counts[~fits])
                if report.items + len(named.keys) + len(unnamed.keys) > MOST_ITEMS:
                    break
                watch.look()
            named.settle()
            unnamed.settle()
            report.items += len(named.keys) + len(unnamed.keys)
            if report.items > MOST_ITEMS:
                cut("labelled items counted", f"{MOST_ITEMS:,}")
                report.items, report.said = 0, f"the publish labels more than {MOST_ITEMS:,} items, too many to compare here"
                return report
            reached = np.zeros(len(named.keys), dtype=bool)
            if len(reached):
                for batch in scan_batches(items, columns=rows.columns, **_key_scan_options(items, rows.columns)):
                    hashes = key_hashes(*batch.columns)
                    at = np.minimum(np.searchsorted(named.keys, hashes), len(reached) - 1)
                    reached[at[named.keys[at] == hashes]] = True
                    watch.look()
            lost.append((rows, items.schema, np.sort(np.concatenate([named.keys[~reached], unnamed.keys]))))
            unheld += int(named.labels[~reached].sum() + unnamed.labels.sum())
        report.gone, report.labels = sum(len(hashes) for _, _, hashes in lost), unheld
        for rows, schema, hashes in lost:
            some = _examples(labels, _drawn(of, rows.where), schema, rows.columns, hashes, watch)
            report.examples = [*report.examples, *some][:EXAMPLES]
    except OutOfTime:
        # What was counted by then stands; only the examples may be fewer.
        report.said = watch.said if report.gone is None else None
    except ValidationError as exc:
        report.said = str(exc)
    return report


def _require_keys_within(ds: lance.LanceDataset, columns: Sequence[str], doing: str) -> None:
    rows = bounded(ds.count_rows)
    require_read_within(ds, dict.fromkeys(columns, rows), doing=doing, may="one table's keys may be read within", helps="so nothing is counted")


def _drawn(of: str, where: str | None) -> str:
    """The predicate for the labels of a dataset (``of``) that are drawn, of the items ``where`` narrows them to."""
    return and_(f"({of})", *([f"({where})"] if where is not None else []), f"shape_type != '{NO_SHAPE}'")


def _examples(labels: lance.LanceDataset, where: str, items: pa.Schema, columns: list[str], lost: npt.NDArray[np.uint64], watch: Watch) -> list[list[str]]:
    """The first few of the items ``lost`` holds the sorted hashes of, read again by their keys."""
    found: dict[str, list[str]] = {}
    if len(lost):
        for keys, hashes, _, _ in _labelled(labels, where, items, columns):
            hit = lost[np.minimum(np.searchsorted(lost, hashes), len(lost) - 1)] == hashes
            for key in (keys[i] for i in np.flatnonzero(hit)):
                found.setdefault(key, [unquote(segment) for segment in key.split("/")])
                if len(found) == min(EXAMPLES, len(lost)):
                    return list(found.values())
            watch.look()
    return list(found.values())


__all__ = [
    "MOST_NAMED",
    "MOST_SOUGHT",
    "NO_LAKEHOUSE",
    "GoneLabels",
    "ItemRows",
    "Publish",
    "PublishedLabels",
    "gone_labels",
    "item_labels",
    "item_tables",
    "labels_opened",
    "made_on_now",
    "of_dataset",
    "published_labels",
    "read_from",
]
