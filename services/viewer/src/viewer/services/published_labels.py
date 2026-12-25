"""The labels published from a dataset: which tables they are in, and one item's.

FINDING THEM. A lakehouse records what each write of a publish read (`annotator.projects.publish.publish_inputs`: the table
the items' rows are in), so its lineage names the tables written from the dataset's
(``GET /management/v1/table/{id}/downstream``, `docs/rask/catalog-openapi.json`, one link deep). Any other source's items
are in no lineage, and the annotator says which tables their labels went to, which the app names to this (``table``).
Either way a table named is opened as the person, its credential asked for by name, and is
labels only where its own schema metadata says so (`workbench.published_labels.about`), never by its name. The namespace it
is in is never opened or listed: a grant on the one table is what the person needs. A lineage may not name every table: an
item sent with no version of its table captured is no input of its publish where the lakehouse asks for no run
(`annotator.projects.saga._judged_run`), so the app asks the annotator beside it whatever the source, and names to this what
it was told.

WHAT IS NOT SAID. A table the person may not read, or that is gone, is left out with no word. So is the lineage's
``complete: false``: rask answers it when a table is hidden from the caller, among other reasons, so repeating it would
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

WHAT A READ HOLDS. The rows are found first, by their ids alone, then read with every cell cut as Lance reads it, and the read
ends at :data:`MOST_LABEL_BYTES`. What it holds past its answer is bounded by nothing the table's writer says or shapes, neither
how wide its cells are on average nor how well they compress (measured 2026-12-25, pylance 15.0.0):

- What is DECODED. Lance decodes a batch's cells whole before it cuts them, whatever `batch_size_bytes` says, so the rows
  come one a batch: at most two labels' cells are held whole. 64 labels of a 40 MiB text each, in a file they compress to
  0.25 MiB of, held 5,155 MiB in one batch and 78 MiB one a batch.
- What is FETCHED. Lance fetches all it was asked for of a file before the first batch comes, whatever `io_buffer_size` says, and
  holds up to 1.6 times that. No read fetches more than the files its rows are in hold, so rows are asked for together only
  while their files take :data:`FETCHED_BYTES`, or :data:`SLOT_FETCHED_BYTES` in the pod's scan slot, and one row at a time,
  in the slot too, of a file larger than that (:func:`_asked_together`).

So one label's own cells are what no bound here holds: they are fetched, and decoded whole, twice over. A cell of 40 MiB takes
80 MiB; Arrow's text ends at 2 GiB a cell.
"""

from __future__ import annotations

import json
import logging
import re
import threading
from collections.abc import Callable, Generator, Iterator, Sequence
from contextlib import closing
from datetime import UTC, datetime
from typing import Any, Final, cast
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
from viewer.services.plain_rows import PAGE_SCAN_OPTIONS, ROW_ID, SCAN_OPTIONS, bytes_on_disk, cut_text, in_scan_slot, quote_column, require_read_within
from workbench.arrow_answers import compute, with_metadata
from workbench.build_slots import BuildSlots
from workbench.deadline import request_within
from workbench.exceptions import ForbiddenError, NotFoundError, UnprocessableError, ValidationError
from workbench.governed.token_exchange import LakehouseCaller
from workbench.lancekit.absence import reads_as_absent
from workbench.lancekit.answers import CallerGone, compacted
from workbench.lancekit.catalog import CALL_TIMEOUT_S, bounded
from workbench.lancekit.introspect import TableAt, is_text_type
from workbench.lancekit.keys import doc_of_key, unit_key
from workbench.lancekit.one_read import at_once
from workbench.lancekit.predicate import and_, eq, or_, quote_literal
from workbench.lancekit.read_summary import cut, opened, scan, scan_batches
from workbench.lancekit.registry import DatasetHandle, open_once
from workbench.media.state import AppState
from workbench.published_labels import FORMAT_VERSION_KEY, NO_SHAPE, AboutLabels, about
from workbench.sources import Located, RaskSource, SourceIdentity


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
#: How many tables rask's lineage answers at most.
LINEAGE_TABLES: Final = 500
#: The most labels one read answers (what one draft may hold, `annotator.state.store.MAX_SHAPES`), and the most bytes of
#: Arrow they may take.
MOST_LABELS: Final = 10_000
MOST_LABEL_BYTES: Final = 16 * 1024 * 1024
#: How many of an item's labels are asked for at once at most, and the most bytes the files they are in may hold: read as any
#: request reads, and in the pod's scan slot, which sets 256 MiB aside.
GROUP_ROWS: Final = 1024
FETCHED_BYTES: Final = 32 * 1024 * 1024
SLOT_FETCHED_BYTES: Final = 144 * 1024 * 1024
#: How many bytes of labels, decoded whole, are gathered before their cells are cut: one that holds more is cut by itself.
GATHERED_BYTES: Final = 4 * 1024 * 1024
LABEL_SCAN_OPTIONS: Final[dict[str, Any]] = {"fragment_readahead": 1, "batch_readahead": 1, "batch_size": 1}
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
#: Where Lance says a row is: its fragment, in the high 32 bits, and its place there.
ROW_ADDRESS: Final = "_rowaddr"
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
_BESIDE: Final = ("item_table_version", "item_table_uuid", "model_id", "accepted_kind")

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
            *("annotation_id", "accepted_by", "accepted_kind", "annotated_by", "group", "item_dataset", "item_table_uuid", "label", "mask", "model_id"),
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
    "lists of text": (_is_list(is_text_type), ("item_keys",)),
    "lists of numbers": (_is_list(pa.types.is_floating), ("polygon",)),
}


def _undrawn(said: AboutLabels, schema: pa.Schema) -> str | None:
    """Why the labels of a table that says it holds some cannot be drawn, or ``None`` where they can: they are of a format
    this release does not read, or the table is not of the format it names."""
    if not said.readable:
        return f"its labels are of format {said.format_version}, which this version of the workbench cannot draw"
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
    """The lakehouse's answer (`docs/rask/catalog-openapi.json`, TableLineage)."""

    tables: list[_Table]
    links: list[_Link]
    complete: bool


class _Found(BaseModel):
    """The tables a dataset's lineage names, those written last first, and what is said of the asking."""

    names: list[str] = Field(default_factory=list)
    said: list[str] = Field(default_factory=list)


def _written_from(source: RaskSource, caller: LakehouseCaller, handle: DatasetHandle, table: str) -> _Found:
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


def _row_table(handle: DatasetHandle) -> str | None:
    """The table a send records an item's row in (`annotator.corpus.input_tables`), so what a publish names as its input."""
    declared = handle.descriptor.declared
    return declared.search.row_table if declared is not None and declared.search is not None else None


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
    first: dict[str, Any] = next(iter(scan(ds, columns=named, limit=1, **PAGE_SCAN_OPTIONS | {"batch_size": 1}).to_pylist()), {}) if named else {}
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
    source, row_table = handle.source, _row_table(handle)
    found = _Found()
    if isinstance(source, RaskSource) and source.uri is not None and row_table is not None:
        found = _written_from(source, caller, handle, row_table)
    said = list(found.said)
    ends = tuple(f"_{publish_id[:_ID_IN_NAME]}" for publish_id in sought)
    names = sorted(found.names, key=lambda name: not name.endswith(ends))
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
    which table the items' is now, which :func:`_made_on` compares.

    Raises:
        NotFoundError: It holds no labels, or no such table is there for the caller, which reads the same.
        UnprocessableError: Its labels cannot be drawn: they are of a format this release does not read, or the table lacks
            what that format has.
    """
    located, row_table = _labels_table(state, qualified), _row_table(handle)
    asks: list[tuple[str, Callable[[], Any]]] = [("labels", lambda: state.registry.table(located.source, located.identifier, caller, at))]
    if row_table is not None:
        asks.append(("items", lambda: handle.table_identity(row_table)))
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


def _of_item(handle: DatasetHandle, key: Sequence[str], *, document: bool) -> str:
    """The predicate for the labels of the item ``key`` names, or of every item of its document."""
    doc_of_key(handle.declared, key)
    if not document:
        return f"array_has(item_keys, {quote_literal(unit_key(key))})"
    doc = unit_key(key[:1])
    # A document that is an item itself, or whose items are its parts.
    return or_(f"array_has(item_keys, {quote_literal(doc)})", f"starts_with(item_keys[1], {quote_literal(f'{doc}/')})")


def _fixed(schema: pa.Schema) -> dict[str, str]:
    """The columns read whose every value takes the same few bytes."""
    names = dict.fromkeys([*_AS_DRAWN.values(), *_BESIDE])
    return {name: quote_column(name) for name in names if _of_fixed_width(schema.field(name).type)}


def _of_fixed_width(kind: pa.DataType) -> bool:
    return pa.types.is_primitive(kind) or pa.types.is_boolean(kind)


#: The longest cell answered of each column whose cells are bounded one by one; any other text's is :data:`NAME_CHARS`.
_LONGEST: Final = {"text": TEXT_CHARS, "mask": MASK_CHARS, "attributes": FIELDS_CHARS, "links": LINKS_CHARS, "polygon": OUTLINE_NUMBERS}


def _cells(schema: pa.Schema) -> dict[str, str]:
    """The columns read whose cells may be of any length: a JSON value's text and a name of a dictionary cut by Lance, any other
    as it is, for :func:`_held_short`, since an expression a column for each batch of one label costs more than its read."""
    cells = {"item_key": f"left(item_keys[1], {KEY_CHARS})"}
    for name in dict.fromkeys([*_AS_DRAWN.values(), *_BESIDE]):
        kind, quoted = schema.field(name).type, quote_column(name)
        if _is_json(kind):
            cells[name] = f"left(json_extract({quoted}, '$'), {_LONGEST[name] + 1})"
        elif pa.types.is_dictionary(kind):
            cells[name] = cut_text(quoted, _LONGEST[name] + 1 if name in _LONGEST else NAME_CHARS, dictionary=True)
        elif not _of_fixed_width(kind):
            cells[name] = quoted
    return cells


def _held_short(read: pa.Table) -> tuple[pa.Table, int]:
    """``read`` with no cell past its bound, and how many of its labels had one: a text ends there, and a mask, an outline,
    the fields or the links, of which a part says nothing, are left out. A name's end is cut with no word."""
    for name in read.column_names:
        if name not in _LONGEST and is_text_type(read.schema.field(name).type):
            names = compute("utf8_slice_codeunits", read.column(name), options=pc.SliceOptions(start=0, stop=NAME_CHARS))
            read = read.set_column(read.schema.get_field_index(name), name, names)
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


def _within(read: pa.Table, room: int) -> pa.Table:
    """The first rows of ``read`` that take at most ``room`` bytes."""
    if read.nbytes <= room:
        return read
    for rows in range(read.num_rows):
        if (room := room - read.slice(rows, 1).nbytes) < 0:
            return read.slice(0, rows)
    return read


def _file_bytes(fragment: lance.LanceFragment) -> int | None:
    """The bytes of ``fragment``'s data files as the table's manifest has them, which Lance reads each by; ``None`` where it
    names none for one."""
    sizes = [file.file_size_bytes for file in fragment.data_files()]
    return sum(size for size in sizes if size) if all(sizes) else None


def _asked_together(ds: lance.LanceDataset, found: pa.Table) -> tuple[list[list[int]], bool]:
    """The labels ``found`` (their row ids and addresses) in the groups each read asks for, so that the files of one group hold
    at most :data:`FETCHED_BYTES`, and whether they are read in the scan slot, where that is :data:`SLOT_FETCHED_BYTES` and a
    label in a larger file is a group of its own. A file larger than that without the slot counts as the bytes of the columns
    read that have no fixed width, in the whole table, where they are fewer."""
    ids, fragments = found.column(ROW_ID).to_pylist(), [address >> 32 for address in found.column(ROW_ADDRESS).to_pylist()]
    read = set(fragments)
    sizes = {fragment.fragment_id: _file_bytes(fragment) for fragment in ds.get_fragments() if fragment.fragment_id in read}
    if any(size is None or size > FETCHED_BYTES for size in sizes.values()):
        on_disk = bytes_on_disk(ds)
        wide = sum(on_disk.get(name, 0) for name in ("item_keys", *_cells(ds.schema)))
        sizes = {fragment: wide if size is None else min(size, wide) for fragment, size in sizes.items()}
    held = {fragment: size or 0 for fragment, size in sizes.items()}
    slotted = max(held.values(), default=0) > FETCHED_BYTES
    most = SLOT_FETCHED_BYTES if slotted else FETCHED_BYTES
    groups: list[list[int]] = []
    of: set[int] = set()
    for row, fragment in zip(ids, fragments, strict=True):
        if not groups or len(groups[-1]) == GROUP_ROWS or sum(held[each] for each in of | {fragment}) > most:
            groups.append([])
            of = set()
        groups[-1].append(row)
        of.add(fragment)
    return groups, slotted


def _key_scan_options(ds: lance.LanceDataset, columns: Sequence[str]) -> dict[str, Any]:
    """The options of a scan of the narrow ``columns``: as many files ahead as hold :data:`KEYS_AHEAD_BYTES` of them, each
    counted as the largest there is."""
    on_disk = bytes_on_disk(ds)
    read = sum(on_disk.get(name, 0) for name in columns)
    ahead = FILES_AHEAD
    if read > KEYS_AHEAD_BYTES:
        largest = min(read, max(_file_bytes(fragment) or read for fragment in ds.get_fragments()))
        ahead = max(1, min(FILES_AHEAD, KEYS_AHEAD_BYTES // largest))
    return SCAN_OPTIONS | {"fragment_readahead": ahead}


#: The columns an item's labels are found by.
_FOUND_BY: Final = ("item_keys", "item_dataset", "shape_type")


def _require_found_within(ds: lance.LanceDataset, *, document: bool) -> None:
    """Refuse to look for an item's labels where that reads more than a scan may: the columns the filter names, but the
    keys an index holds."""
    rows = bounded(ds.count_rows)
    covered = max((index.num_rows_indexed for index in ds.describe_indices() if index.field_names == ["item_keys"]), default=0)
    unread = {"item_keys": rows if document else max(0, rows - covered), "item_dataset": rows, "shape_type": rows}
    try:
        require_read_within(ds, unread, doing="looking for an item's labels", may="one read may take", helps="so none are shown")
    except ValidationError as exc:
        raise UnprocessableError(str(exc)) from exc


def _group_cells(ds: lance.LanceDataset, asked: str, room: int, check: Callable[[], None]) -> tuple[pa.Table, int, bool]:
    """The cells of the labels ``asked`` for, one label a batch and wide cells cut before the next is taken: their first
    rows that take at most ``room`` bytes, how many had a cell past its bound, and whether that is all of them."""
    kept: list[pa.Table] = []
    gathered: list[pa.RecordBatch] = []
    size = short = 0

    def settle() -> bool:
        nonlocal room, size, short
        table, cells = _held_short(_plain(pa.Table.from_batches(gathered)))
        # Copied, since Arrow makes a cut text's buffer as long as the whole text's was.
        table = compacted(table)
        gathered.clear()
        kept.append(_within(table, room))
        room, size, short = room - kept[-1].nbytes, 0, short + cells
        return kept[-1].num_rows == table.num_rows

    # Closed at its end or a bound's, so nothing more of it is fetched.
    read = scan_batches(ds, columns=_cells(ds.schema), filter=asked, with_row_id=True, **LABEL_SCAN_OPTIONS)
    with closing(cast("Generator[pa.RecordBatch]", read)) as labels:
        for label in labels:
            check()
            gathered.append(label)
            size += label.get_total_buffer_size()
            if size >= GATHERED_BYTES and not settle():
                return pa.concat_tables(kept), short, False
    whole = settle() if gathered else True
    return pa.concat_tables(kept), short, whole


def _plain(read: pa.Table) -> pa.Table:
    """``read`` with each text as Arrow's own ``string``, whichever text type its table holds."""
    return pa.table(
        {name: column.cast(pa.string()) if is_text_type(column.type) else column for name, column in zip(read.column_names, read.columns, strict=True)}
    )


def _read(ds: lance.LanceDataset, groups: list[list[int]], check: Callable[[], None]) -> tuple[pa.Table, int, bool]:
    """The labels of ``groups`` (:func:`_asked_together`), how many had a cell past its bound, and whether all of them fit
    :data:`MOST_LABEL_BYTES`; ``check`` ends it where nobody waits. The columns of fixed width are read beside the cells, a
    group at once: a batch a label costs by the column (1,000 labels, 37 columns: 180 ms a label a batch, 90 ms with these
    beside, 7 ms in one batch; measured 2026-12-25, pylance 15.0.0)."""
    if not groups:
        # The item has no label: the answer has its columns.
        return _plain(scan(ds, columns=_fixed(ds.schema) | _cells(ds.schema), filter="false", **SCAN_OPTIONS)), 0, True
    read: list[pa.Table] = []
    size = short = 0
    for group in groups:
        asked = f"{ROW_ID} IN ({', '.join(map(str, group))})"
        room = MOST_LABEL_BYTES - size
        both = at_once(
            [
                ("fixed", lambda asked=asked: scan(ds, columns=_fixed(ds.schema), filter=asked, with_row_id=True, **SCAN_OPTIONS)),
                ("cells", lambda asked=asked, room=room: _group_cells(ds, asked, room, check)),
            ]
        )
        for failed in both.values():
            if isinstance(failed, BaseException):
                raise failed
        (cells, cut_cells, whole), fixed = cast("tuple[pa.Table, int, bool]", both["cells"]), cast("pa.Table", both["fixed"])
        fixed = fixed.take(compute("index_in", cells.column(ROW_ID), options=pc.SetLookupOptions(fixed.column(ROW_ID))))
        labels = pa.table({name: table.column(name) for table in (fixed, cells) for name in table.column_names if name != ROW_ID})
        fits = _within(labels, room)
        read.append(fits)
        size, short = size + fits.nbytes, short + cut_cells
        if not whole or fits.num_rows < labels.num_rows:
            return pa.concat_tables(read), short, False
    return pa.concat_tables(read), short, True


def item_labels(
    handle: DatasetHandle, ds: lance.LanceDataset, said: AboutLabels, of: str, key: Sequence[str], *, document: bool, slots: BuildSlots, stop: threading.Event
) -> pa.Table:
    """The labels ``ds`` (:func:`labels_opened`) holds of the item ``key`` names, in the columns the canvas draws, or of its
    whole ``document``, ``of`` the dataset (:func:`of_dataset`), in one of ``slots`` where they are in files too large to read
    beside others, until ``stop`` says nobody waits; the metadata's ``labels`` says what a bound cut and which other version of
    its rows they were made on.

    Raises:
        BuildsBusy: They are read in a slot, and each is taken.
        CallerGone: ``stop`` was set.
        UnprocessableError: The key is of another shape than the dataset's, or finding its labels would read too much.
    """
    where = and_(f"({of})", f"({_of_item(handle, key, document=document)})", f"shape_type != '{NO_SHAPE}'")
    _require_found_within(ds, document=document)
    found = scan(ds, columns=[], filter=where, with_row_id=True, with_row_address=True, limit=MOST_LABELS + 1, **_key_scan_options(ds, _FOUND_BY))
    past = found.num_rows > MOST_LABELS
    groups, slotted = _asked_together(ds, found.slice(0, MOST_LABELS))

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


def made_on_now(handle: DatasetHandle) -> tuple[int | None, str | None]:
    """The version and the identity of the items' table as this read has it, which an answer that says what the labels were
    made on depends on."""
    row_table = _row_table(handle)
    info = handle.descriptor.tables.get(row_table) if row_table is not None else None
    return (info.version if info is not None else None, handle.table_identity(row_table) if row_table is not None else None)


def _made_on(handle: DatasetHandle, read: pa.Table) -> dict[str, Any]:
    """Which other versions of the items' table the labels were made on, and whether of a table since made again."""
    version, identity = made_on_now(handle)
    uuids = {uuid for uuid in read.column("item_table_uuid").unique().to_pylist() if uuid}
    versions = sorted(made for made in read.column("item_table_version").unique().to_pylist() if made is not None and version not in {None, made})
    return {"other_versions": versions, "made_again": bool(uuids) and identity not in {None, *uuids}}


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


def item_table(handle: DatasetHandle) -> tuple[str, list[str]] | None:
    """The table that holds a row for each item, and the columns an item is named by there."""
    declared = handle.declared
    fields = declared.identity.item_fields
    tables = [declared.search.row_table if declared.search is not None else None, declared.document.table if declared.document is not None else None]
    for table in tables:
        info = handle.descriptor.tables.get(table) if table is not None else None
        if table is not None and info is not None and all(info.column(field) is not None for field in fields):
            return table, fields
    return None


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


def gone_labels(labels: lance.LanceDataset, of: str, items: lance.LanceDataset | None, columns: list[str], check: Callable[[], None]) -> GoneLabels:
    """How many of the ``labels`` of a dataset (``of``, :func:`of_dataset`) are of items that ``items``, the table that
    holds a row for each by its key's ``columns`` (:func:`item_table`), holds no more, stopping where ``check``
    (nobody waits) raises. Held of each labelled item is a 64-bit hash of its key, as a check of the dataset's keys holds
    (`viewer.services.integrity`), and how many labels it has: 16 bytes, of at most :data:`MOST_ITEMS`. The columns read of
    either table are at most the bytes on disk any scan may read, and it all stops after the check's own time. Where a bound
    stops it, no count is given, since an item not found might be in what was not read."""
    watch = Watch(check)
    report = GoneLabels(made_at=datetime.now(UTC))
    if items is None:
        report.said = "this dataset's description names no table that holds a row for each item"
        return report
    where = and_(f"({of})", f"shape_type != '{NO_SHAPE}'")
    named, unnamed = _Items(), _Items()
    try:
        for ds, read, what in (
            (labels, ["item_keys", "item_dataset", "shape_type"], "reading whose the labels are"),
            (items, columns, "comparing with the dataset's items"),
        ):
            rows = bounded(ds.count_rows)
            require_read_within(ds, dict.fromkeys(read, rows), doing=what, may="one table's keys may be read within", helps="so nothing is counted")
        for _, hashes, fits, counts in _labelled(labels, where, items.schema, columns):
            named.add(hashes[fits], counts[fits])
            unnamed.add(hashes[~fits], counts[~fits])
            if len(named.keys) + len(unnamed.keys) > MOST_ITEMS:
                break
            watch.look()
        named.settle()
        unnamed.settle()
        report.items = len(named.keys) + len(unnamed.keys)
        if report.items > MOST_ITEMS:
            cut("labelled items counted", f"{MOST_ITEMS:,}")
            report.items, report.said = 0, f"the publish labels more than {MOST_ITEMS:,} items, too many to compare here"
            return report
        reached = np.zeros(len(named.keys), dtype=bool)
        if len(reached):
            for batch in scan_batches(items, columns=columns, **_key_scan_options(items, columns)):
                hashes = key_hashes(*batch.columns)
                at = np.minimum(np.searchsorted(named.keys, hashes), len(reached) - 1)
                reached[at[named.keys[at] == hashes]] = True
                watch.look()
        lost = np.sort(np.concatenate([named.keys[~reached], unnamed.keys]))
        report.gone, report.labels = len(lost), int(named.labels[~reached].sum() + unnamed.labels.sum())
        report.examples = _examples(labels, where, items.schema, columns, lost, watch)
    except OutOfTime:
        # What was counted by then stands; only the examples may be fewer.
        report.said = watch.said if report.gone is None else None
    except ValidationError as exc:
        report.said = str(exc)
    return report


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
    "Publish",
    "PublishedLabels",
    "gone_labels",
    "item_labels",
    "item_table",
    "labels_opened",
    "made_on_now",
    "of_dataset",
    "published_labels",
]
