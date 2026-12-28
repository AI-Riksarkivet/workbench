"""A column's distribution over a real Lance table: what has no value or falls outside the steps is counted apart, one with
nothing to count is empty, a read a bound stopped is spread over the table and names the bound and how much it read, a long text
is never held nor answered whole, an app ends a read it no longer waits for, and what cannot be counted or drawn is refused
by name."""

from __future__ import annotations

import os
from typing import TYPE_CHECKING, Any

import lance
import pyarrow as pa
import pytest
from pydantic import ValidationError

from lance_atlas import Atlas, Channel, ChunkRef, Distribution, RangeError, Reads, Space, SpaceError, distribution


if TYPE_CHECKING:
    from collections.abc import Sequence
    from pathlib import Path

_SPACE = Space(x="x", y="y", document="doc", cluster="theme")


def _atlas(path: Path, columns: dict[str, pa.Array], *, rows_per_file: int = 1024, reads: Reads | None = None) -> Atlas:
    rows = len(next(iter(columns.values())))
    placed = {
        "x": pa.array([0.0] * rows, pa.float64()),
        "y": pa.array([0.0] * rows, pa.float64()),
        "doc": pa.array(["d"] * rows, pa.string()),
        "theme": pa.array([at % 2 for at in range(rows)], pa.int32()),
    }
    return Atlas(
        lance.write_dataset(pa.table(placed | columns), str(path / "t.lance"), max_rows_per_file=rows_per_file, enable_stable_row_ids=True), _SPACE, reads=reads
    )


def test_values_that_are_missing_or_past_what_is_counted_are_counted_apart(tmp_path: Path) -> None:
    words = [f"w{at:02}" for at in range(60)] + ["often"] * 3 + [None]
    atlas = _atlas(tmp_path, {"length": pa.array([float("nan"), None, *[at / 62 for at in range(62)]]), "word": pa.array(words), "one": pa.array([1.5] * 64)})

    length, word, one, theme = (atlas.distribution(column) for column in ("length", "word", "one", "theme"))
    apart = atlas.distribution("length", rowids=[0, 1, 2, 63], like=length.model_copy(update={"edges": (0.0, 0.5), "counts": (31,)}))
    rare = atlas.distribution("word", rowids=[59, 60], like=word)

    assert (len(length.counts), sum(length.counts), length.others, length.missing, length.read) == (32, 62, 0, 2, 64)
    # The 50 most frequent, equals in the order of their names; the ten others and the row with none beside them.
    assert (word.categories[:3], len(word.categories), word.counts[:3], word.others, word.missing) == (("often", "w00", "w01"), 50, (3, 1, 1), 11, 1)
    assert (one.counts, one.edges[0]) == ((64,), 1.5)
    # The space's cluster is a name though it is a number.
    assert (theme.kind, theme.categories, theme.counts) == ("category", ("0", "1"), (32, 32))
    assert (apart.counts, apart.others, apart.missing, apart.read) == ((1,), 1, 2, 4)
    assert (rare.counts[0], sum(rare.counts), rare.others) == (1, 1, 1)


def test_a_read_a_bound_stops_is_spread_over_what_was_asked_and_says_how_much_it_read(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    # Eight fragments of ten rows, each holding its own number.
    atlas = _atlas(tmp_path, {"part": pa.array([at // 10 for at in range(80)], pa.int64()), "word": ["the same long word"] * 80}, rows_per_file=10)
    whole = atlas.distribution("part")
    monkeypatch.setattr(distribution, "READ_BYTES", 4 * 10 * 8)
    monkeypatch.setattr(distribution, "NAMES_BYTES", 4 * 10 * 8)
    monkeypatch.setattr(distribution, "SELECTED_ROWS", 8)

    cut = atlas.distribution("part", like=whole)
    selected = atlas.distribution("part", rowids=[*range(80), 0, 1], like=whole)
    none = atlas.distribution("part", rowids=[], like=whole)
    # Of names, what is held is each block's distinct ones, not its texts, 180 bytes a block.
    word = atlas.distribution("word")

    assert (whole.counts, whole.read, whole.rows, whole.cut) == ((10,) * 8, 80, 80, ())
    # Four blocks are what the bytes admit: every other one, not the first four.
    assert (cut.counts, cut.read, cut.rows, cut.cut) == ((10, 0, 10, 0, 10, 0, 10, 0), 40, 80, ("bytes",))
    assert (selected.counts, selected.read, selected.rows, selected.cut) == ((1,) * 8, 8, 80, ("rows",))
    assert (word.counts, word.read) == ((80,), 80)
    assert (none.counts, none.read, none.rows) == ((0,) * 8, 0, 0)


def test_the_names_of_a_large_table_are_read_at_places_spread_evenly_over_it(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(distribution, "NAMES_ROWS", 40)
    monkeypatch.setattr(distribution, "PLACE_ROWS", 4)
    # Ten names, each a run of twenty rows, in files of 21 rows, so that some places lie across two.
    names = pa.array([f"n{at // 20}" for at in range(200)])
    atlas = _atlas(tmp_path / "large", {"name": names, "at": pa.array(range(200), pa.int64())}, rows_per_file=21)

    sampled, numbers = atlas.distribution("name"), atlas.distribution("at")
    whole = _atlas(tmp_path / "most", {"name": names.slice(0, 40)}, rows_per_file=21).distribution("name")

    assert (sampled.categories, sampled.counts) == (tuple(f"n{at}" for at in range(10)), (4,) * 10)
    assert (sampled.read, sampled.rows, sampled.cut) == (40, 200, ("rows",))
    assert (numbers.read, numbers.cut) == (200, ())
    assert (whole.counts, whole.read, whole.cut) == ((20, 20), 40, ())


def test_a_time_bound_stops_a_read_after_its_first_step_and_rows_gone_are_told_from_rows_left_out(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    atlas = _atlas(tmp_path, {"part": pa.array(range(30), pa.int64())}, rows_per_file=10)
    monkeypatch.setattr(distribution, "SELECTED_STEP_ROWS", 10)
    every = atlas.distribution("part", rowids=[*range(30), 1_000, 2_000])
    monkeypatch.setattr(distribution, "READ_SECONDS", 0.0)

    whole, selected = atlas.distribution("part"), atlas.distribution("part", rowids=[0, 1, 500, *range(10, 30)])

    assert (every.read, every.gone, every.rows, every.cut) == (30, 2, 32, ())
    assert (whole.read, whole.gone, whole.rows, whole.cut) == (10, 0, 30, ("seconds",))
    # The first ten of the ids in order were looked for, and none of those is gone: the one that is lies past them.
    assert (selected.read, selected.gone, selected.rows, selected.cut) == (10, 0, 23, ("seconds",))


def test_nothing_to_count_is_an_empty_distribution(tmp_path: Path) -> None:
    columns = {"word": pa.array(["a", None, None]), "none": pa.nulls(3, pa.string()), "length": pa.array([1.0, None, None])}
    atlas = _atlas(tmp_path / "some", columns)
    empty = _atlas(tmp_path / "empty", {name: values[:0] for name, values in columns.items()})
    whole = atlas.distribution("word")

    found = [
        atlas.distribution("word", rowids=[1, 2]),
        atlas.distribution("word", rowids=[7, 8], like=whole),
        atlas.distribution("word", rowids=[]),
        atlas.distribution("none"),
        atlas.distribution("length", rowids=[1, 2]),
        empty.distribution("word"),
        empty.distribution("length"),
    ]

    assert [(one.categories, one.edges, one.counts, one.others, one.missing, one.read, one.gone, one.rows) for one in found] == [
        ((), (), (), 0, 2, 2, 0, 2),
        (("a",), (), (0,), 0, 0, 0, 2, 2),
        ((), (), (), 0, 0, 0, 0, 0),
        ((), (), (), 0, 3, 3, 0, 3),
        ((), (), (), 0, 2, 2, 0, 2),
        ((), (), (), 0, 0, 0, 0, 0),
        ((), (), (), 0, 0, 0, 0, 0),
    ]


def test_numbers_at_the_ends_of_what_a_float_holds_are_counted(tmp_path: Path) -> None:
    most = 1.7976931348623157e308
    atlas = _atlas(
        tmp_path, {"far": pa.array([-1e308, 0.0, 1e308]), "most": pa.array([most] * 3), "whole": pa.array([2**62, 2**62 + 1, 2**63 - 1], pa.int64())}
    )

    far, one, whole = (atlas.distribution(column) for column in ("far", "most", "whole"))

    assert (far.whole, whole.whole) == (False, True)
    assert (far.edges[0], far.edges[16], far.edges[-1], len(far.edges)) == (-1e308, 0.0, 1e308, 33)
    assert (far.counts[0], far.counts[16], far.counts[-1], far.others) == (1, 1, 1, 0)
    assert (one.edges, one.counts) == ((most, most), (3,))
    assert (whole.counts[0], whole.counts[-1], whole.others) == (2, 1, 0)


class _Told(Reads):
    """Lance's reads, and what each scan answered and how it was asked."""

    def __init__(self) -> None:
        self.scans: list[tuple[int, int, dict[str, Any]]] = []
        self.weighed: list[str] = []

    def scan(self, source: lance.LanceDataset | lance.LanceFragment, **options: Any) -> pa.Table:
        table = super().scan(source, **options)
        self.scans.append((table.num_rows, table.nbytes, options))
        return table

    def bytes_on_disk(self, ds: lance.LanceDataset, column: str) -> int:
        self.weighed.append(column)
        return super().bytes_on_disk(ds, column)


def test_a_long_text_is_cut_as_it_is_read_and_never_answered_whole(tmp_path: Path) -> None:
    told = _Told()
    # A run of long texts among short ones, forty of which begin alike for as long as they are read.
    long = [f"{'a' * 200 if at < 40 else f'{at:0200}'}{os.urandom(50_000).hex()}" for at in range(200)]
    atlas = _atlas(tmp_path, {"text": pa.array([*["short"] * 300, *long, *["short"] * 1500])}, rows_per_file=2000, reads=told)

    whole, selected = atlas.distribution("text"), atlas.distribution("text", rowids=range(1000))

    assert (whole.categories[:2], whole.counts[:2], whole.read) == (("short", "a" * 200), (1800, 40), 2000)
    assert (selected.categories[:2], selected.counts[:2], selected.read) == (("short", "a" * 200), (800, 40), 1000)
    assert max(len(name) for name in (*whole.categories, *selected.categories)) == 200
    # 20 MB of texts, of which each scan answered its rows' first characters, and asked for some half a megabyte at their mean.
    assert max(size for _, size, _ in told.scans) < 100_000
    assert max(rows for rows, *_ in told.scans) < 200
    assert told.weighed == ["text", "text"]
    assert {(asked["batch_size"], asked["batch_readahead"]) for *_, asked in told.scans} == {(distribution.TEXTS_AT_ONCE, 1)}


@pytest.mark.parametrize("rowids", [None, range(30)])
@pytest.mark.parametrize("column", ["part", "word"])
def test_an_app_ends_a_read_between_two_steps(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, column: str, rowids: Sequence[int] | None) -> None:
    atlas = _atlas(tmp_path, {"part": pa.array(range(30), pa.int64()), "word": [f"w{at}" for at in range(30)]}, rows_per_file=10)
    monkeypatch.setattr(distribution, "SELECTED_STEP_ROWS", 10)
    asked: list[int] = []

    def check() -> None:
        asked.append(len(asked))
        if len(asked) == 3:
            raise InterruptedError("nobody waits")

    with pytest.raises(InterruptedError, match="nobody waits"):
        atlas.distribution(column, rowids=rowids, check=check)

    assert len(asked) == 3
    asked.extend([0] * 3)
    assert atlas.distribution(column, rowids=rowids, check=check).read == 30


@pytest.mark.parametrize("row", [-1, 2**64, 1.5, "7", None])
def test_a_row_id_that_is_none_is_refused(tmp_path: Path, row: Any) -> None:
    atlas = _atlas(tmp_path, {"part": pa.array(range(3), pa.int64())})

    with pytest.raises(RangeError, match="a row id is a whole number from 0 to 2\\^64-1"):
        atlas.distribution("part", rowids=[0, row])


def test_a_chunk_that_names_no_id_or_no_fragment_is_refused(tmp_path: Path) -> None:
    atlas = _atlas(tmp_path, {"part": pa.array(range(3), pa.int64())})

    with pytest.raises(RangeError, match="a chunk's id is 32 hexadecimal digits"):
        atlas.chunk(ChunkRef(id="points", fragment=0, start=0, end=3))
    with pytest.raises(RangeError, match="a fragment is numbered from 0"):
        atlas.chunk(ChunkRef(id="0" * 32, fragment=-1, start=0, end=3))


@pytest.mark.parametrize(
    ("space", "twice"),
    [
        (Space(x="x", y="y", document="doc", keys=("theme", "theme")), "two keys of the space 'points' are called 'theme'"),
        (Space(x="x", y="y", document="doc", channels=(Channel(name="a", column="doc"),) * 2), "two channels of the space 'points' are called 'a'"),
    ],
)
def test_two_keys_or_two_channels_of_one_name_are_refused(tmp_path: Path, space: Space, twice: str) -> None:
    ds = lance.write_dataset(pa.table({"x": [1.0], "y": [1.0], "doc": ["d"], "theme": [1]}), str(tmp_path / "t.lance"))

    with pytest.raises(SpaceError, match=twice):
        Atlas(ds, space)


@pytest.mark.parametrize("edges", [[1.0], [2.0, 1.0], [0.0, float("inf")], [float(at) for at in range(34)]], ids=["one", "falling", "endless", "too many"])
def test_steps_handed_back_that_are_none_are_refused(tmp_path: Path, edges: list[float]) -> None:
    whole = _atlas(tmp_path, {"part": pa.array(range(3), pa.int64())}).distribution("part")

    with pytest.raises(ValidationError):
        Distribution.model_validate({**whole.model_dump(), "edges": edges})


def test_a_space_or_a_column_that_cannot_be_what_it_is_named_as_is_refused(tmp_path: Path) -> None:
    ds = lance.write_dataset(
        pa.table({"x": [1.0], "y": [1.0], "doc": ["d"], "vector": pa.array([[1.0, 2.0]], pa.list_(pa.float32(), 2))}), str(tmp_path / "t.lance")
    )

    with pytest.raises(SpaceError, match="the table has no column 'z', 'theme', which the space 'points' names"):
        Atlas(ds, Space(x="x", y="z", document="doc", cluster="theme"))
    with pytest.raises(SpaceError, match="'doc' holds string, which places no point"):
        Atlas(ds, Space(x="doc", y="y", document="doc"))
    with pytest.raises(SpaceError, match="a distribution of 'x' is counted like another of it"):
        atlas = Atlas(ds, Space(x="x", y="y", document="doc"))
        atlas.distribution("x", like=atlas.distribution("y"))
    with pytest.raises(SpaceError, match="'vector' holds .*, whose values are neither numbers nor names"):
        Atlas(ds, Space(x="x", y="y", document="doc")).distribution("vector")
