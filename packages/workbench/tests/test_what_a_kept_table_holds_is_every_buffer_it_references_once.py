"""What a kept answer's tables hold (`workbench.lancekit.answers.held_bytes`) is every buffer their columns reference,
each counted once however many of the tables share it: for one table, what Arrow itself counts
(``get_total_buffer_size``), whatever the column's shape, a dictionary's values included, as built in memory and as
pylance reads it back from a Lance table; and a table selected from another's columns adds nothing."""

from __future__ import annotations

from pathlib import Path

import lance
import pyarrow as pa
import pytest

from workbench.lancekit.answers import held_bytes


ROWS = 10_000
#: Long distinct values, so a dictionary's values are far larger than its indices.
WORDS = [f"{i:05d}" + "w" * 1_000 for i in range(ROWS)]


def _shapes() -> dict[str, pa.Array]:
    words = pa.array(WORDS)
    return {
        "dictionary": words.dictionary_encode(),
        "list": pa.array([[i, i + 1, i + 2] for i in range(ROWS)], pa.list_(pa.int64())),
        "struct of a dictionary": pa.StructArray.from_arrays([words.dictionary_encode(), pa.array(range(ROWS))], ["word", "n"]),
        "list of a dictionary": pa.ListArray.from_arrays(pa.array(range(0, ROWS + 1, 10), pa.int32()), words.dictionary_encode()),
        "fixed-size list": pa.FixedSizeListArray.from_arrays(pa.array(range(ROWS * 4), pa.float32()), 4),
        "string view": words.cast(pa.string_view()),
        "a slice of its parent": words.slice(100, 50),
    }


@pytest.mark.parametrize("shape", list(_shapes()))
def test_one_table_holds_what_arrow_counts_its_buffers(shape: str) -> None:
    table = pa.table({"c": _shapes()[shape]})

    assert held_bytes(table) == table.get_total_buffer_size()


def test_a_dictionary_column_read_back_from_lance_holds_its_values(tmp_path: Path) -> None:
    lance.write_dataset(pa.table({"word": pa.array(WORDS).dictionary_encode(), "n": pa.array(range(ROWS))}), tmp_path / "t.lance")
    read = lance.dataset(tmp_path / "t.lance").take(list(range(0, ROWS, 2)))

    assert (pa.types.is_dictionary(read.schema.field("word").type), held_bytes(read)) == (True, read.get_total_buffer_size())


def test_a_table_selected_from_anothers_columns_adds_nothing() -> None:
    shapes = _shapes()
    table = pa.table({name: shapes[name] for name in ("dictionary", "list", "struct of a dictionary", "fixed-size list", "string view")})

    assert held_bytes(table, table.select(["dictionary", "list"])) == table.get_total_buffer_size()
