"""A few rows' cells, read holding a few of those rows at a time, however long the cells are and however their table is
written: the one way the services read cells of any length by row (a page, an item, a hit, a published label).

Measured on pylance 15.0.0, 2026-12-25 and 2026-12-26, a read holds two things past its answer:

- What is DECODED. Lance decodes a batch's cells whole before any expression cuts them, whatever `batch_size_bytes` says, so
  what a batch holds is its rows' cells whole, and a repeated text of 40 MiB is a few KB on disk: no size a table states tells
  of it. So the columns whose cells may be of any length are read a few rows a batch
  (:func:`_rows_a_batch`), and the columns of fixed width beside them in one batch. Lance also decodes about four batches ahead
  of a reader that is slow, as one on a busy host is, whatever `batch_readahead` says: sixteen texts of 24 MiB held 143 MiB one
  a batch and 383 four a batch. So Lance itself cuts each text as it is decoded (:func:`_cut_by_lance`), and what waits is
  short: 23 and 94 MiB, however slow the reader.
- What is FETCHED. Lance fetches all it is asked for of a file before the first batch comes, whatever `io_buffer_size` says, and
  holds up to about twice that. A read fetches no more than its files hold, which the manifest says, so the rows are asked for
  together while that is little (:func:`row_bytes`, :func:`asked_together`); else in steps, which grow while what came was short
  (:func:`_read`). What the columns take of the files only the files' footers say, a request each, so a read of rows the files'
  whole sizes say are short, or of fewer than a table of more than :data:`FOOTERS_ASKED` files has, goes by those. They are
  never less, so the steps may be smaller for it and never larger.

The rows' cells are read on the caller's own thread and the columns of fixed width beside them on one of :data:`_BESIDE`'s; when
all of those are taken that read waits for one, its page with it, and nothing else does.

What no bound here holds is one row's own cells, about twice over: nothing says how long a cell is before it is read. For the same
reason a step whose rows are all longer than the rows just before them is fetched whole: up to 16 rows, or as many as 4 MiB holds
at their table's average. After it the next three steps are small, a row each where the longest is past 8 MiB. Nor is a
cell cut by Lance that is no plain text (a list, a struct, a dictionary's word): about five batches of those can be held.
"""

from __future__ import annotations

import contextvars
import threading
from collections import OrderedDict, deque
from collections.abc import Callable, Generator, Iterable, Mapping, Sequence
from concurrent.futures import ThreadPoolExecutor, wait
from contextlib import closing
from typing import TYPE_CHECKING, Any, Final, cast

import lance
import pyarrow as pa
import pyarrow.compute as pc
from lance import FieldStatistics

from workbench.arrow_answers import compute
from workbench.lancekit.answers import compacted
from workbench.lancekit.introspect import TableAt, is_text_type
from workbench.lancekit.read_summary import columns_read, cut, read_apart, scan, scan_batches


if TYPE_CHECKING:
    from lance.lance.schema import LanceField


MiB: Final = 1024 * 1024
#: Lance's own row id: stable across compaction where the table was created with stable row ids, else the row's address
#: at the version read, which is why a row is read back at the version its page named.
ROW_ID: Final = "_rowid"
#: Where Lance says a row is: its fragment, in the high 32 bits, and its place there.
ROW_ADDRESS: Final = "_rowaddr"

#: The most bytes the files read together may hold.
FETCHED_BYTES: Final = 32 * MiB
#: The most bytes the first rows asked for together from larger files may be expected to take on disk, at their table's average.
EXPECTED_BYTES: Final = 4 * MiB
#: The widest row, on disk and at its table's average, whose average the first rows are asked for by; of wider ones the first
#: :data:`FIRST_ROWS` are.
LONG_ROW: Final = 64 * 1024
FIRST_ROWS: Final = 2
#: The most bytes the rows of a later step take decoded, were each as long as the longest of the :data:`STEPS_TOLD_BY` steps before
#: it, and the most rows of a step where the first was smaller: what a step of rows longer than those holds is that many of them.
STEP_BYTES: Final = 16 * MiB
MOST_ROWS: Final = 16
STEPS_TOLD_BY: Final = 3
#: The most data files whose footers a read of a few long rows asks for, once a version. With them a page of rows beside inline
#: media is asked for at once, and without them in about six steps. Measured on a public table of 226 files, 3.8 TB, over the
#: internet: 227 requests once and then 7 a page (0.5 to 1.2 s), or 42 a page (2.3 to 2.9 s). A store near by answers more of
#: them at once (528 in 0.1 to 0.3 s at 20 ms each); one that limits its callers does not, and never got to the end of 1,455.
FOOTERS_ASKED: Final = 256
#: A row so short that no page of them needs its columns' own bytes looked up.
_SHORT_ROW: Final = 4 * 1024
#: The most rows asked for at once.
GROUP_ROWS: Final = 1024
#: How many bytes of rows, decoded whole, are gathered before their cells are cut: a row that holds more is cut by itself.
GATHERED_BYTES: Final = 4 * MiB
#: The most characters of a text cell any answer holds whole: one more than an item's text may have (`annotator.text`), so one
#: that is longer is still refused where it is saved.
CELL_CHARS: Final = MiB + 1
#: The most bytes of such cells one answer holds, past which each is cut to :data:`SHORT_CHARS`: a thousand rows of 32 KB, the
#: most rows a selection answers.
ANSWER_BYTES: Final = 32 * MiB
SHORT_CHARS: Final = 240

_SCAN: Final[dict[str, Any]] = {"fragment_readahead": 1, "batch_readahead": 1}
#: The threads the columns of fixed width are read on beside the cells, as many as a service has for its requests' own reads
#: (anyio's 40). Nothing run here hands anything to these threads, so one of them always comes free.
_BESIDE: Final = ThreadPoolExecutor(max_workers=40, thread_name_prefix="cells-beside")


def _rows_a_batch(rows: int) -> int:
    """How many of ``rows`` rows are decoded at once. A batch costs about 0.05 ms, so a page of 50 rows costs 5 ms more
    one a batch than read together and 3 ms two a batch, and one of 200 rows 4 ms four a batch."""
    return 2 if rows <= 100 else 4


#: What is made of the rows gathered before the next are read: their cells cut.
type Cut = Callable[[pa.Table], pa.Table]


def of_fixed_width(kind: pa.DataType) -> bool:
    """Whether every value of ``kind`` takes the same few bytes."""
    if isinstance(kind, pa.BaseExtensionType):
        return of_fixed_width(kind.storage_type)
    if pa.types.is_fixed_size_list(kind):
        return of_fixed_width(kind.value_type)
    return pa.types.is_primitive(kind) or pa.types.is_boolean(kind) or pa.types.is_fixed_size_binary(kind) or pa.types.is_null(kind)


def file_bytes(fragment: lance.LanceFragment) -> int | None:
    """The bytes of ``fragment``'s data files as the table's manifest has them, which Lance reads each by; ``None`` where it
    names none for one."""
    sizes = [file.file_size_bytes for file in fragment.data_files()]
    return sum(size for size in sizes if size) if all(sizes) else None


class _Kept:
    """What a version of a table was found to be, kept by the process, since a version never changes: the last 1,024."""

    def __init__(self) -> None:
        self._guard = threading.Lock()
        self._found: OrderedDict[tuple[object, ...], Any] = OrderedDict()

    def get[T](self, ds: lance.LanceDataset, what: tuple[str, ...], find: Callable[[], T]) -> T:
        key = (ds.uri, TableAt.of(ds), *what)
        with self._guard:
            if key in self._found:
                self._found.move_to_end(key)
                return self._found[key]
        found = find()
        with self._guard:
            self._found[key] = found
            while len(self._found) > 1024:
                self._found.popitem(last=False)
        return found

    def holds(self, ds: lance.LanceDataset, what: tuple[str, ...]) -> bool:
        with self._guard:
            return (ds.uri, TableAt.of(ds), *what) in self._found


kept: Final = _Kept()
#: What :func:`bytes_on_disk` found, among the :data:`kept`.
_ON_DISK: Final = ("on disk",)


def bytes_on_disk(ds: lance.LanceDataset) -> Mapping[str, int]:
    """Each column's bytes in the table's data files, by its name, from the table's own statistics, which count a list's
    items and a struct's members under fields of their own (measured on pylance 15.0.0: a list column's own field holds 0).

    Lance reads the footer of every data file for them, a request each (measured: 300 requests of 300 files, and a scan of a
    column after them reads its files' own again). So a read of a few rows of a table of many files does without (:func:`row_bytes`)."""

    def found() -> dict[str, int]:
        # pylance 15.0.0 annotates `fields` as one FieldStatistics; it is a list of them, one per field id (measured).
        stats = cast("list[FieldStatistics]", ds.stats.data_stats().fields)
        held = {stat.id: stat.bytes_on_disk for stat in stats}
        return {field.name(): sum(held.get(each, 0) for each in _field_ids(field)) for field in ds.lance_schema.fields()}

    return kept.get(ds, _ON_DISK, found)


def _field_ids(field: LanceField) -> list[int]:
    """The ids of ``field`` and of everything within it, which a data file names what it holds by."""
    return [field.id(), *(each for child in field.children() for each in _field_ids(child))]


def _in_files(ds: lance.LanceDataset, names: tuple[str, ...]) -> tuple[int | None, int]:
    """The bytes of the data files that hold anything of the columns ``names``, whole, ``None`` where the table's manifest does
    not say one's; and how many data files the table has. It costs no request."""
    of = {each for field in ds.lance_schema.fields() if field.name() in names for each in _field_ids(field)}
    files = [file for fragment in ds.get_fragments() for file in fragment.data_files()]
    sizes = [file.file_size_bytes for file in files if not of.isdisjoint(file.fields)]
    return sum(size for size in sizes if size) if all(sizes) else None, len(files)


def row_bytes(ds: lance.LanceDataset, wide: Iterable[str], *, asked: int) -> int:
    """How many bytes on disk a row's cells of the columns ``wide`` take at the average of the table, or more, for a read of
    ``asked`` rows; 0 where no more than :data:`FETCHED_BYTES` could be fetched of them whatever is asked for.

    It is the average of the files that hold those columns, everything else in them counted too, where that is little, or where
    the files are more than :data:`FOOTERS_ASKED` and than the rows ``asked``, whose footers (:func:`bytes_on_disk`) would cost
    more requests than the read itself. An average is what whoever writes a table makes it, so it decides the first rows asked for and no more
    (:func:`_read`)."""
    names = tuple(sorted(wide))
    held, files = kept.get(ds, ("in files", *names), lambda: _in_files(ds, names))
    rows = max(1, ds.count_rows())
    if held is not None and held <= FETCHED_BYTES:
        return 0
    # Of files whose size nothing says, a row may be of any length.
    most = LONG_ROW + 1 if held is None else -(-held // rows)
    if most <= _SHORT_ROW or (most <= LONG_ROW and asked * most <= EXPECTED_BYTES):
        return most
    if files > max(asked, FOOTERS_ASKED) and not kept.holds(ds, _ON_DISK):
        return most
    read = sum(bytes_on_disk(ds).get(name, 0) for name in names)
    return 0 if read <= FETCHED_BYTES else -(-read // rows)


def asked_together(
    ds: lance.LanceDataset, found: pa.Table, wide: Iterable[str] | None = None, *, slot_bytes: int | None = None
) -> tuple[list[list[int]], bool]:
    """The rows ``found`` (their row ids and addresses) in the groups each read asks for, so that the files of one group hold
    at most :data:`FETCHED_BYTES` and a row in a larger file is a group of its own. Where a caller may take a slot for its read,
    ``slot_bytes`` is what a group's files may hold in it, and the second answer says whether any file needs one. A file larger
    than the bound without the slot counts, where the columns ``wide`` are named, as their bytes in the whole table if those are
    fewer, which costs every file's footer (:func:`bytes_on_disk`)."""
    ids, fragments = found.column(ROW_ID).to_pylist(), [address >> 32 for address in found.column(ROW_ADDRESS).to_pylist()]
    read = set(fragments)
    sizes = {fragment.fragment_id: file_bytes(fragment) for fragment in ds.get_fragments() if fragment.fragment_id in read}
    if wide is None:
        sizes = {fragment: FETCHED_BYTES + 1 if size is None else size for fragment, size in sizes.items()}
    elif any(size is None or size > FETCHED_BYTES for size in sizes.values()):
        on_disk = bytes_on_disk(ds)
        cells = sum(on_disk.get(name, 0) for name in wide)
        sizes = {fragment: cells if size is None else min(size, cells) for fragment, size in sizes.items()}
    held = {fragment: size or 0 for fragment, size in sizes.items()}
    slotted = slot_bytes is not None and max(held.values(), default=0) > FETCHED_BYTES
    most = slot_bytes if slotted and slot_bytes is not None else FETCHED_BYTES
    groups: list[list[int]] = []
    of: set[int] = set()
    for row, fragment in zip(ids, fragments, strict=True):
        if not groups or len(groups[-1]) == GROUP_ROWS or sum(held[each] for each in of | {fragment}) > most:
            groups.append([])
            of = set()
        groups[-1].append(row)
        of.add(fragment)
    return groups, slotted


def size_in_words(n: int) -> str:
    """``n`` bytes as a person reads them: whole mebibytes, a part of one counted as one, or bytes below one."""
    return f"{-(-n // MiB):,} MiB" if n >= MiB else f"{n:,} byte" + ("" if n == 1 else "s")


def as_it_is(name: str) -> str:
    """What a read takes of the column ``name`` where it takes it whole."""
    return f"`{name}`"


def rows_named(rows: Iterable[int]) -> str:
    """The predicate for the rows of these ids."""
    return f"{ROW_ID} IN ({', '.join(map(str, rows))})"


def within(read: pa.Table, room: int) -> pa.Table:
    """The first rows of ``read`` that take at most ``room`` bytes."""
    if read.nbytes <= room:
        return read
    for rows in range(read.num_rows):
        if (room := room - read.slice(rows, 1).nbytes) < 0:
            return read.slice(0, rows)
    return read


def _cut_by_lance(schema: pa.Schema, columns: Mapping[str, str], longest: int) -> tuple[dict[str, str], dict[str, pa.Field]]:
    """Of ``columns``, those that take a text column whole, whatever they are answered as: each cut by Lance to one character
    more than the ``longest`` its reader answers, so the cut made of it after is still seen to be one, and the field it was,
    which an expression's answer does not keep."""
    texts = {as_it_is(field.name): field for field in schema if pa.types.is_string(field.type) or pa.types.is_large_string(field.type)}
    of = {name: texts[said].with_name(name) for name, said in columns.items() if said in texts}
    return {name: f"left({columns[name]}, {longest + 1})" for name in of}, of


def _typed(read: pa.Table, fields: Mapping[str, pa.Field]) -> pa.Table:
    """``read`` with its columns ``fields`` names under those fields."""
    for name, field in fields.items():
        read = read.set_column(read.schema.get_field_index(name), field, read.column(name).cast(field.type))
    return read


def _wide(
    ds: lance.LanceDataset,
    columns: Mapping[str, str],
    cut_cells: Cut,
    *,
    a_batch: int,
    longest: int,
    room: int | None,
    check: Callable[[], None] | None,
    which: dict[str, Any],
) -> tuple[pa.Table, bool]:
    """The rows' cells of the ``columns`` of any length, ``a_batch`` rows decoded at once and cut before more are held."""
    kept_rows: list[pa.Table] = []
    gathered: list[pa.RecordBatch] = []
    size = 0

    def settle() -> bool:
        nonlocal room, size
        table = _typed(pa.Table.from_batches(gathered), fields)
        # Many short rows in one piece first, since Arrow's kernels take each batch of one row apart: 3 ms of 200 rows.
        table = cut_cells(compacted(table) if size < GATHERED_BYTES else table)
        # Copied again, since Arrow makes a cut text's buffer as long as the whole text's was.
        table = compacted(table)
        gathered.clear()
        size = 0
        kept_rows.append(table if room is None else within(table, room))
        if room is not None:
            room -= kept_rows[-1].nbytes
        return kept_rows[-1].num_rows == table.num_rows

    cut_first, fields = _cut_by_lance(ds.schema, columns, longest)
    asked = {**columns, **cut_first}
    # Closed at its end or a bound's, so nothing more of it is fetched.
    read = scan_batches(ds, columns=asked, with_row_id=True, batch_size=a_batch, **_SCAN, **which)
    with closing(cast("Generator[pa.RecordBatch]", read)) as batches:
        for batch in batches:
            if check is not None:
                check()
            gathered.append(batch)
            size += batch.get_total_buffer_size()
            if size >= GATHERED_BYTES and not settle():
                return pa.concat_tables(kept_rows), False
    if gathered:
        whole = settle()
        return pa.concat_tables(kept_rows), whole
    if kept_rows:
        return pa.concat_tables(kept_rows), True
    # No row: the answer has its columns all the same.
    return cut_cells(_typed(scan(ds, columns=asked, with_row_id=True, filter="false"), fields)), True


def put_together(names: Sequence[str], of: Mapping[str, pa.Table]) -> pa.Table:
    """One table of the columns ``names``, each as the table ``of`` it holds it, its field as it is there."""
    return pa.table([of[name].column(name) for name in names], schema=pa.schema([of[name].schema.field(name) for name in names]))


def read_together(
    ds: lance.LanceDataset,
    columns: Mapping[str, str],
    cut_cells: Cut,
    *,
    a_batch: int = 1,
    longest: int = CELL_CHARS,
    room: int | None = None,
    check: Callable[[], None] | None = None,
    **which: Any,
) -> tuple[pa.Table, bool]:
    """The rows ``which`` names (a scan's ``filter``, ``offset`` and ``limit``), each answered column by its expression, and the
    ``_rowid``, asked for of Lance at once: the first of them that take at most ``room`` bytes, and whether that is all.
    ``cut_cells`` cuts the cells of any length, a few rows at a time, none of them to more than ``longest`` characters."""
    fixed = {name: said for name, said in columns.items() if name in ds.schema.names and said == as_it_is(name) and of_fixed_width(ds.schema.field(name).type)}
    wide = {name: said for name, said in columns.items() if name not in fixed}
    if not wide:
        read = scan(ds, columns=list(fixed), with_row_id=True, **_SCAN, **which)
        fits = read if room is None else within(read, room)
        return fits, fits.num_rows == read.num_rows

    def cells() -> tuple[pa.Table, bool]:
        return _wide(ds, wide, cut_cells, a_batch=a_batch, longest=longest, room=room, check=check, which=which)

    if not fixed:
        return cells()
    # Told in the order asked, not in the order the two reads end.
    columns_read(columns)
    context = contextvars.copy_context()
    under_way = _BESIDE.submit(lambda: context.run(scan, ds, columns=list(fixed), with_row_id=True, **_SCAN, **which))
    try:
        long, whole = cells()
        beside = under_way.result()
    finally:
        # Nothing of it outlives the call, whatever ended the cells' read.
        if not under_way.cancel():
            wait([under_way])
    beside = beside.take(compute("index_in", long.column(ROW_ID), options=pc.SetLookupOptions(beside.column(ROW_ID))))
    read = put_together((*columns, ROW_ID), {name: beside if name in fixed else long for name in (*columns, ROW_ID)})
    fits = read if room is None else within(read, room)
    return fits, whole and fits.num_rows == read.num_rows


def _length_of(field: pa.Field) -> str | None:
    """The bytes a cell of ``field`` holds whole, as Lance says them of a text, a dictionary's word or a JSON value; ``None``
    of another kind, which no expression of Lance's measures."""
    kind, quoted = field.type, as_it_is(field.name)
    if pa.types.is_dictionary(kind) and is_text_type(kind.value_type):
        quoted = f"cast({quoted} as string)"
    elif isinstance(kind, pa.BaseExtensionType) and kind.extension_name in ("lance.json", "arrow.json"):
        quoted = f"json_extract({quoted}, '$')"
    elif not is_text_type(kind):
        return None
    return f"coalesce(octet_length({quoted}), 0)"


class _Longest:
    """The most bytes a row of a read's last :data:`STEPS_TOLD_BY` steps took decoded, by what Lance says of its texts before it
    cuts them and by what came of the rest. No more steps than that, so that one long row does not have all after it read alone."""

    def __init__(self, ds: lance.LanceDataset, columns: Mapping[str, str], fields: Sequence[pa.Field]) -> None:
        lengths = {field.name: _length_of(field) for field in fields}
        told = [said for said in lengths.values() if said is not None]
        untold = [as_it_is(name) for name, said in lengths.items() if said is None]
        self._whole = [name for name, said in columns.items() if any(quoted in said for quoted in untold)]
        # A name neither the table nor the answer has.
        self._octets = "_octets" + "_" * max(map(len, (*ds.schema.names, *columns)))
        self.columns = {**columns, self._octets: " + ".join(told) or "0"}
        self._steps: deque[int] = deque(maxlen=STEPS_TOLD_BY)

    @property
    def bytes(self) -> int:
        return max(self._steps, default=0)

    def cutting(self, cut_cells: Cut) -> Cut:
        """``cut_cells`` for the next step, whose rows are measured as they come."""
        self._steps.append(0)

        def measured(read: pa.Table) -> pa.Table:
            octets = read.column(self._octets)
            rest = read.select(self._whole)
            whole = max((rest.slice(row, 1).nbytes for row in range(rest.num_rows)), default=0) if self._whole else 0
            self._steps[-1] = max(self._steps[-1], (compute("max", octets).as_py() or 0) + whole)
            return cut_cells(read.drop_columns([self._octets])).append_column(self._octets, octets)

        return measured


def _read(ds: lance.LanceDataset, columns: Mapping[str, str], cut_cells: Cut, *, rows: int, **which: Any) -> pa.Table:
    """The at most ``rows`` rows ``which`` names, asked for together where that fetches little, and else in steps, each no more
    rows than the longest of the rows just before it says fit :data:`STEP_BYTES`, and at most twice the step before it."""
    a_batch = _rows_a_batch(rows)
    of_any_length = {as_it_is(field.name): field for field in ds.schema if not of_fixed_width(field.type)}
    # An answered column may have a name of its own, so the table's are found in what is read of it.
    wide = [field for quoted, field in of_any_length.items() if any(quoted in said for said in columns.values())]
    a_row = row_bytes(ds, [field.name for field in wide], asked=rows) if rows and wide else 0
    step = rows if a_row == 0 else EXPECTED_BYTES // a_row if a_row <= LONG_ROW else FIRST_ROWS
    if rows <= step:
        return read_together(ds, columns, cut_cells, a_batch=a_batch, **which)[0]
    found = scan(ds, columns=[], with_row_id=True, with_row_address=True, **which)
    ids = found.column(ROW_ID).to_pylist()
    # Rows of small files are asked for together whatever they hold, since no more than their files can be fetched.
    groups = asked_together(ds, found)[0] if a_row > LONG_ROW else []
    together = {group[0]: len(group) for group in groups if len(group) > 1}
    longest = _Longest(ds, columns, wide)
    most, read, at = max(step, MOST_ROWS), [], 0
    while at < len(ids):
        asked = together.get(ids[at], 0)
        if not asked:
            asked = next((n for n, row in enumerate(ids[at : at + step]) if n and row in together), step)
        named = rows_named(ids[at : at + asked])
        read.append(read_together(ds, longest.columns, longest.cutting(cut_cells), a_batch=a_batch, filter=named)[0].select([*columns, ROW_ID]))
        at += asked
        step = max(1, min(2 * step, most, STEP_BYTES // max(1, longest.bytes)))
    return pa.concat_tables(read) if read else read_slice(ds, columns, cut_cells, limit=0)


def read_slice(ds: lance.LanceDataset, columns: Mapping[str, str], cut_cells: Cut, *, limit: int, offset: int | None = None, **where: Any) -> pa.Table:
    """``limit`` rows of the table (or of the ``fragments`` named) from ``offset`` on, each answered column by its expression,
    and the ``_rowid``."""
    return _read(ds, columns, cut_cells, rows=limit, limit=limit, offset=offset, **where)


def read_rows(ds: lance.LanceDataset, columns: Mapping[str, str], cut_cells: Cut, rowids: pa.Array | pa.ChunkedArray) -> pa.Table:
    """The rows ``rowids`` name, in that order, as :func:`read_slice` answers them; one the table does not hold is left out.
    None named is a read of no rows: a filter nothing meets has Lance look at the whole table (7.5 s of 10,000,000 rows)."""
    ids = (rowids.combine_chunks() if isinstance(rowids, pa.ChunkedArray) else rowids).cast(pa.uint64())
    if not len(ids):
        return read_slice(ds, columns, cut_cells, limit=0)
    found = _read(ds, columns, cut_cells, rows=len(ids), filter=rows_named(ids.to_pylist()))
    return found.take(compute("index_in", ids, options=pc.SetLookupOptions(found.column(ROW_ID).combine_chunks())).drop_null())


def read_found(
    ds: lance.LanceDataset, columns: Mapping[str, str], cut_cells: Cut, *, ranked: Sequence[str] = (), found_by: Sequence[str] = (), **which: Any
) -> pa.Table:
    """The rows a scan of ``which`` finds, in its order, as :func:`read_slice` answers them, with what it ``ranked`` them by.
    They are found by their ids first: Lance fetches and decodes a ranking's rows in one batch, and a filter read one row a batch
    looks at the whole table so (12 s of 1,000,000 rows with no index, 45 ms by its ids). A filter's scan answers the columns of
    fixed width and those it is ``found_by``, whose cells it has read already, so that they cost no request of their own."""
    if ranked:
        found = scan(ds, columns=list(ranked), with_row_id=True, disable_scoring_autoprojection=True, **which)
        rows = read_rows(ds, columns, cut_cells, found.column(ROW_ID))
        for name in ranked:
            rows = rows.append_column(found.schema.field(name), found.column(name))
        return rows
    plain = {name for name, said in columns.items() if name in ds.schema.names and said == as_it_is(name)}
    known = [name for name in columns if name in plain and (name in found_by or of_fixed_width(ds.schema.field(name).type))]
    found = scan(ds, columns=known, with_row_id=True, **which)
    rest = {name: said for name, said in columns.items() if name not in known}
    if not rest:
        return found.select([*columns, ROW_ID])
    rows = read_rows(ds, rest, cut_cells, found.column(ROW_ID))
    return put_together((*columns, ROW_ID), {name: found if name in known else rows for name in (*columns, ROW_ID)})


def shorter(column: pa.ChunkedArray, chars: int) -> pa.ChunkedArray:
    """``column``'s texts cut to ``chars``: a dictionary's words are cut and its codes kept (Arrow's slice kernel takes no
    dictionary, measured on pyarrow 25.0.0)."""
    options = pc.SliceOptions(0, chars)
    if pa.types.is_dictionary(column.type):
        chunks = [pa.DictionaryArray.from_arrays(chunk.indices, compute("utf8_slice_codeunits", chunk.dictionary, options=options)) for chunk in column.chunks]
        return pa.chunked_array(chunks, column.type)
    plain = column.cast(pa.string()) if pa.types.is_string_view(column.type) else column
    return cast("pa.ChunkedArray", compute("utf8_slice_codeunits", plain, options=options))


def _longest(column: pa.ChunkedArray) -> int:
    """The characters of the longest of ``column``'s texts, a dictionary's words among them."""
    words = [chunk.dictionary for chunk in column.chunks] if pa.types.is_dictionary(column.type) else column.chunks
    return max((compute("max", compute("utf8_length", chunk)).as_py() or 0 for chunk in words), default=0)


def joined_chars(rows: int, columns: int) -> int:
    """The most characters a text joined onto each of ``rows`` rows may have, of ``columns`` such, since one read once (a
    document's title) is answered on every row it belongs to."""
    return max(SHORT_CHARS, min(CELL_CHARS, ANSWER_BYTES // max(1, rows * columns)))


def shortened(chars: int = CELL_CHARS, *, answer_bytes: int = ANSWER_BYTES, whole: bool = True, each: str = "each text") -> Cut:
    """A cut of each text to ``chars`` and, once an answer holds ``answer_bytes``, of every text after it to
    :data:`SHORT_CHARS`; a cell of another kind that would pass that is left out, a null. Each is said on the answer, a cut to
    ``chars`` only where its reader asked for the cells ``whole`` rather than listed, of ``each`` as its reader calls them."""
    held = 0

    def cut_cells(read: pa.Table) -> pa.Table:
        nonlocal held
        room = answer_bytes - held
        for at, field in enumerate(read.schema):
            if field.name == ROW_ID or of_fixed_width(field.type):
                continue
            column = read.column(at)
            if not is_text_type(field.type):
                if column.nbytes > room:
                    cut(f"cells past {size_in_words(answer_bytes)}", "left empty")
                    read = read.set_column(at, field, pa.chunked_array([pa.nulls(read.num_rows, field.type)]))
                continue
            most = chars if room > 0 else min(chars, SHORT_CHARS)
            short = shorter(column, most)
            if (whole or most < chars) and _longest(column) > most:
                cut(each if most == chars else f"texts past {size_in_words(answer_bytes)}", f"to {most:,} characters")
            read = read.set_column(at, pa.field(field.name, short.type, field.nullable, field.metadata), short)
        held += read.nbytes
        return read

    return cut_cells


def decoded_widths(ds: lance.LanceDataset, name: str, positions: list[int]) -> list[int]:
    """The bytes Arrow holds of the column ``name`` for each row at one of ``positions``, each decoded by itself."""
    rows = read_apart("take", ds, lambda: ds.take(positions, columns=[ROW_ID])).column(ROW_ID).to_pylist()
    # A row a batch, of as many fragments at once as a scan reads ahead at the most (`workbench.lancekit.scans.FILES_AHEAD`):
    # the sample is a few rows (`scans.decoded_width`), and one fragment after another costs each its round trips.
    return [batch.nbytes for batch in scan_batches(ds, columns=[name], filter=rows_named(rows), batch_size=1, **_SCAN | {"fragment_readahead": 16})]


__all__ = [
    "FETCHED_BYTES",
    "FOOTERS_ASKED",
    "GROUP_ROWS",
    "LONG_ROW",
    "ROW_ID",
    "Cut",
    "MiB",
    "as_it_is",
    "asked_together",
    "bytes_on_disk",
    "decoded_widths",
    "file_bytes",
    "joined_chars",
    "put_together",
    "read_found",
    "read_rows",
    "read_slice",
    "read_together",
    "row_bytes",
    "rows_named",
    "shortened",
    "shorter",
    "size_in_words",
]
