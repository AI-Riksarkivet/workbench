"""One space of one opened Lance table, as an atlas reads it."""

from __future__ import annotations

from collections.abc import Callable, Sequence
from datetime import UTC, datetime
from decimal import Decimal
from functools import cached_property
from typing import Final

import lance
import numpy as np
import pyarrow as pa

from lance_atlas.chunks import Span, TableIdentity, chunk_ids, live_rows, require_current, whole_fragments
from lance_atlas.distribution import Distribution, over_rows, over_table
from lance_atlas.errors import GoneError
from lance_atlas.points import Answer, Space, drawn_within, encode_points, points_plan, stream
from lance_atlas.reads import Reads


#: What a chunk is expected to take on the wire, a point: 36.1 bytes measured on a table of 10,000,000 points and 41 on a
#: corpus of 145,175, rounded up. Only the page's in-flight bound reads it.
POINT_BYTES: Final = 40

#: The most points a page reads whole and the most it holds in detail past that, where an app says no other.
WHOLE_POINTS: Final = 1_048_576
DETAIL_POINTS: Final = 131_072

#: How many points a sample holds: 20,000 of 10,000,000 rows read in 38 ms on the disk (measured 2026-12-07 on pylance
#: 15.0.0, eight columns and the row id).
SAMPLE_POINTS: Final = 20_000

type Box = tuple[float, float, float, float]


def _never() -> None:
    """The check of a caller who stops no read."""


class ChunkRef(Span):
    """A chunk as its manifest lists it: its id and the rows it reads."""

    id: str


class Atlas:
    """The reads of an atlas over ``table``, a dataset the caller opened, at the version it is open at.

    It holds no credential, asks nobody's permission and keeps nothing it read: who may read the table was decided by whoever
    opened it, a chunk's id grants nothing, and what is worth keeping is the app's to keep (a chunk by its id, for good; a
    manifest, a sample and a table's distribution by :attr:`version`).
    """

    def __init__(self, table: lance.LanceDataset, space: Space, *, identity: TableIdentity | None = None, reads: Reads | None = None) -> None:
        """
        Args:
            table: The opened dataset.
            space: The columns that place, name and group its rows.
            identity: What the table is to the app, part of every chunk's id; its location alone where none is given.
            reads: How the table is read, for an app that counts or traces its reads.

        Raises:
            SpaceError: The table lacks a column the space names, its x or y holds no number, or two of its keys or of
                its channels have one name.
        """
        self._table = table
        self._space = space
        self._plan = points_plan(space, table.schema)
        self._identity = identity if identity is not None else TableIdentity(location=table.uri)
        self._reads = reads if reads is not None else Reads()

    @property
    def version(self) -> str:
        """The version this reads, as ``<number>@<commit time>``: a table made again under its name counts from 1 again,
        and only the commit time tells its versions from the old table's."""
        return _written(self._table)

    @cached_property
    def rows(self) -> int:
        """The table's live rows, from its fragments' metadata."""
        return sum(live_rows(fragment) for fragment in self._table.get_fragments())

    def at(self, version: str) -> Atlas:
        """This atlas at ``version`` (:attr:`version`, as a manifest names it), so a sample's points lie in the chunks its
        manifest lists whatever was committed between the two reads.

        An app that opens versions in a way of its own (a catalog's, bounded) hands their dataset to a new `Atlas` instead.

        Raises:
            GoneError: The table holds that version no more, or was made again since.
        """
        if version == self.version:
            return self
        number = version.partition("@")[0]
        gone = GoneError(f"the table no longer holds the version {version}")
        if not (number.isascii() and number.isdigit()):
            raise gone
        try:
            opened = self._table.checkout_version(int(number))
        except (OSError, ValueError, OverflowError) as exc:
            # A version kept no more and a store that does not answer are both an OSError: only the versions listed tell.
            if isinstance(exc, OSError) and int(number) in {held["version"] for held in self._table.versions()}:
                raise
            raise gone from exc
        if _written(opened) != version:
            raise gone
        return Atlas(opened, self._space, identity=self._identity, reads=self._reads)

    def manifest(self, *, whole: int = WHOLE_POINTS, detail: int = DETAIL_POINTS) -> Answer:
        """Every chunk of the space, one Arrow row each in scan order: its ``id``, ``fragment``, ``start``, ``end`` and
        ``rows``, the ``bytes`` it is expected to take on the wire and, where the table keeps a zone map of its x and of its
        y, the box its points lie in as drawn (null where it does not: a chunk then says its box itself).

        The metadata carries the :attr:`version`, the ``count`` of rows in all, and the most points a page reads ``whole``
        and holds in ``detail`` past that. Planned from what the table's manifest records of each fragment and from its
        zone maps alone, so no row is read.
        """
        group = self._plan.group
        box_of = self._zone_boxes()
        spans = whole_fragments(self._table)
        boxes = [box_of(span) for span in spans]
        rows = [span.end - span.start for span in spans]

        def edge(at: int) -> pa.Array:
            return pa.array([None if box is None else box[at] for box in boxes], pa.float32())

        listed = pa.table(
            {
                "id": pa.array(chunk_ids(self._table, self._identity, spans, group), pa.string()),
                "fragment": pa.array([span.fragment for span in spans], pa.uint32()),
                "start": pa.array([span.start for span in spans], pa.uint32()),
                "end": pa.array([span.end for span in spans], pa.uint32()),
                "rows": pa.array(rows, pa.uint32()),
                "group": pa.array([group.name] * len(spans), pa.string()).dictionary_encode().cast(pa.dictionary(pa.int32(), pa.string())),
                "bytes": pa.array([count * POINT_BYTES for count in rows], pa.uint32()),
                "min_x": edge(0),
                "min_y": edge(1),
                "max_x": edge(2),
                "max_y": edge(3),
            }
        )
        said = {"space": self._space.name, "version": self.version, "count": str(sum(rows)), "whole": str(whole), "detail": str(detail)}
        return Answer(body=stream(listed.replace_schema_metadata(said)), rows=len(spans))

    def require_current(self, ref: ChunkRef) -> None:
        """Refuse a chunk this table does not hold, reading no row: what an app that keeps chunks asks before it answers one
        from what it kept.

        Raises:
            RangeError: The range is empty or longer than a chunk, or the id is none.
            GoneError: The rows changed since the id was found, or are gone: the page reads the manifest again.
        """
        require_current(self._table, self._identity, ref, self._plan.group, ref.id)

    def chunk(self, ref: ChunkRef) -> Answer:
        """The points of one chunk: ``x``, ``y``, the keys, ``rowid``, ``doc``, ``cluster`` and the channels, with each
        document's label in ``docFiles`` and the points' box in the metadata. The id fixes the bytes, so a browser may keep
        them for good.

        Raises:
            RangeError, GoneError: As :meth:`require_current`, which it asks first.
            SpaceError: The cluster column holds a number too large to be a group.
        """
        fragment = require_current(self._table, self._identity, ref, self._plan.group, ref.id)
        rows = self._reads.scan(fragment, columns=list(self._plan.read), offset=ref.start, limit=ref.end - ref.start, with_row_id=True)
        return encode_points(self._plan, rows)

    def sample(self, points: int = SAMPLE_POINTS) -> Answer:
        """The points at ``points`` evenly spaced live rows (every one where the table holds no more), encoded as a chunk
        is, each with the ``fragment`` and live-row ``offset`` that say which chunk holds it; the metadata's ``rows`` are the
        live rows it was drawn from, and ``each`` how many of them one of its points stands for. What a page draws first of
        a space past what it reads whole. Read through Lance's random read (Lance's documentation,
        `guide/read_and_write.md` § Random read)."""
        fragments = self._table.get_fragments()
        live = np.array([live_rows(f) for f in fragments], dtype=np.int64)
        total = int(live.sum())
        positions = np.arange(total, dtype=np.int64) if total <= points else (np.arange(points, dtype=np.int64) * total) // points
        firsts = np.concatenate([[0], np.cumsum(live)[:-1]]) if len(live) else np.zeros(0, dtype=np.int64)
        at = np.searchsorted(firsts, positions, side="right") - 1
        ids = np.array([f.fragment_id for f in fragments], dtype=np.int64)
        read = self._reads.take(self._table, positions.tolist(), self._plan.read)
        carried = {"fragment": pa.array(ids[at] if len(at) else [], pa.uint32()), "offset": pa.array(positions - firsts[at] if len(at) else [], pa.uint32())}
        return encode_points(self._plan, read, carried=carried, rows=str(total), each=repr(total / max(1, len(positions))))

    def distribution(
        self,
        column: str,
        *,
        rowids: Sequence[int] | None = None,
        of: int | None = None,
        like: Distribution | None = None,
        check: Callable[[], None] = _never,
    ) -> Distribution:
        """How the values of ``column``, any of the table's, are spread: a number's over equal steps of its range, any
        other's (and the space's cluster's) by its most frequent values. Over the whole table, or over the rows ``rowids``
        (the points' own) name; ``of`` says how many were selected where those are only some of them, evenly spaced, as a page
        sends of a selection past :data:`~lance_atlas.SELECTED_ROWS`, which are all that is read of one. ``like`` counts them
        in the steps or categories of another, so a selection's bars stand beside the whole's.

        Bounded (:mod:`lance_atlas.distribution`): what is read is spread evenly over what was asked of, ``read`` of
        ``rows`` says how much of it that was, and ``cut`` which bound stopped it.

        ``check`` is called before each step of the read, and what it raises ends the read there: how an app stops one
        nobody waits for any more. A step Lance is reading runs to its end first.

        Raises:
            SpaceError: The table has no such column, or it holds neither numbers nor names.
            RangeError: A row id is no whole number from 0 to 2^64-1, or more are named than ``of``.
        """
        grouped = column == self._space.cluster
        if rowids is None:
            return over_table(self._table, column, self._reads, like=like, grouped=grouped, check=check)
        return over_rows(self._table, column, rowids, self._reads, of_rows=of, like=like, grouped=grouped, check=check)

    def _zone_boxes(self) -> Callable[[Span], Box | None]:
        """Each chunk's box from the table's zone maps of the space's x and y, where it keeps both: one row per zone of
        8,192 rows, its min and max, read from the index alone (Lance's documentation, `format/index/scalar/zonemap.md`: a
        zone's bounds may be wider than its values but never narrower, and its offsets are physical). A chunk's live rows
        lie in the physical rows from its start up to its end plus its fragment's deletions, so the zones over those bound
        it. A fragment no index covers (appended after it was built), a zone with no bounds, or with bounds that are no
        number a point is drawn at (a date's), gives no box. As drawn (:func:`lance_atlas.points.drawn_within`). Measured on
        pylance 15.0.0: 1,230 zones of a 10,000,000-row column in 4 to 8 ms."""
        x, y = self._space.x, self._space.y
        zones: dict[str, dict[int, list[tuple[int, int, object, object]]]] = {}
        indices = self._table.describe_indices()
        for column in (x, y):
            named = [i for i in indices if i.index_type == "ZoneMap" and i.field_names == [column]]
            if not named:
                return lambda _span: None
            covered = {int(f) for segment in named[0].segments for f in segment.fragment_ids}
            by_fragment: dict[int, list[tuple[int, int, object, object]]] = {}
            for zone in self._reads.zones(self._table, named[0].name):
                if zone["fragment_id"] in covered:
                    start = int(zone["zone_start"])
                    by_fragment.setdefault(int(zone["fragment_id"]), []).append((start, start + int(zone["zone_length"]), zone["min"], zone["max"]))
            zones[column] = by_fragment
        deletions = {f.fragment_id: f.metadata.deletion_file for f in self._table.get_fragments()}

        def bounds(column: str, span: Span) -> tuple[float, float] | None:
            deletion = deletions[span.fragment]
            last = span.end + ((deletion.num_deleted_rows or 0) if deletion is not None else 0)
            found = [bound for start, end, *zone in zones[column].get(span.fragment, []) if start < last and span.start < end for bound in zone]
            values = [float(bound) for bound in found if isinstance(bound, int | float | Decimal)]
            return drawn_within(min(values), max(values)) if found and len(values) == len(found) else None

        def box(span: Span) -> Box | None:
            across, along = bounds(x, span), bounds(y, span)
            return None if across is None or along is None else (across[0], along[0], across[1], along[1])

        return box


def _written(table: lance.LanceDataset) -> str:
    committed = table.get_version()["timestamp"]
    if not isinstance(committed, datetime):
        raise TypeError(f"Lance answered a version's timestamp as {type(committed).__name__}, not a datetime")
    # An app that writes versions itself (a query it takes them on) writes them so too, or `Atlas.at` finds none.
    # Lance answers a naive datetime in the process's local time (pylance 15.0.0).
    return f"{table.version}@{committed.astimezone(UTC).isoformat().removesuffix('+00:00')}Z"
