"""A unit key names one row by the dataset's declared identity: one segment per identity field, each of its column's type.

`annotator.annotations.unit.parse_unit` over a descriptor built as the viewer serves one. The doors' own wiring (a key
that does not parse is a 422 at the save door) is pinned in `test_a_projects_roles_are_grants_in_the_workbench_store.py`.
"""

from __future__ import annotations

from datetime import UTC, datetime

import pytest

from annotator.annotations.unit import UnitKeyError, parse_unit, unit_of_row
from workbench.lancekit.descriptor import Declared
from workbench.lancekit.introspect import ColumnInfo, TableInfo


def _dataset(fields: dict[str, str], **stated: str) -> tuple[Declared, dict[str, TableInfo]]:
    """A dataset whose rows table carries `fields` (name -> arrow type), its identity in that order and as ``stated``."""
    columns = [ColumnInfo(name=name, arrow_type=arrow_type, nullable=False, text="string" in arrow_type) for name, arrow_type in fields.items()]
    declared = Declared.model_validate({"identity": {"key_fields": list(fields), **stated}, "search": {"row_table": "rows"}})
    return declared, {
        "rows": TableInfo(
            name="rows", row_count=1, version=1, committed_at=datetime(2026, 12, 21, tzinfo=UTC), fragments=1, deleted_rows=0, columns=columns, indexes=[]
        )
    }


@pytest.mark.parametrize(
    ("fields", "key", "values"),
    [
        pytest.param({"doc_id": "string", "page": "int64"}, "letter-001/3", {"doc_id": "letter-001", "page": 3}, id="an-integer-field"),
        pytest.param({"doc_id": "string", "side": "string"}, "letter-001/recto", {"doc_id": "letter-001", "side": "recto"}, id="a-string-field"),
        pytest.param({"doc_id": "int64", "page": "int64"}, "17/3", {"doc_id": 17, "page": 3}, id="a-document-named-by-a-number"),
        # As the app's `encodeURIComponent` writes each part.
        pytest.param(
            {"register": "string", "page": "int64"},
            "(%C3%85sa's)%2C%20no%203%2F1712/3",
            {"register": "(Åsa's), no 3/1712", "page": 3},
            id="a-text-of-spaces-a-quote-and-a-slash",
        ),
    ],
)
def test_a_key_of_the_identitys_shape_names_its_typed_values_and_is_written_from_them(fields: dict[str, str], key: str, values: dict[str, str | int]) -> None:
    dataset = _dataset(fields)

    assert parse_unit(*dataset, key).values == values
    assert unit_of_row(*dataset, values).key == key


@pytest.mark.parametrize(
    ("fields", "key", "detail"),
    [
        pytest.param(
            {"doc_id": "string", "page": "int64"}, "letter-001/three", "unit key 'letter-001/three': page is an integer, not 'three'", id="not-an-integer"
        ),
        pytest.param(
            {"doc_id": "string", "at": "timestamp[us]"},
            "letter-001/1",
            "unit key 'letter-001/1': at is timestamp[us], which a unit key cannot name",
            id="an-unnameable-type",
        ),
    ],
)
def test_a_key_the_identity_cannot_name_is_refused_in_plain_words(fields: dict[str, str], key: str, detail: str) -> None:
    with pytest.raises(UnitKeyError) as refused:
        parse_unit(*_dataset(fields), key)

    assert (refused.value.status_code, refused.value.detail) == (422, detail)


def test_the_pattern_a_dataset_states_holds_its_document_key_alone() -> None:
    dataset = _dataset({"doc_id": "string", "clip": "string"}, doc_key_pattern="^[0-9a-f]{8}$")

    assert parse_unit(*dataset, "0123abcd/c-01").values == {"doc_id": "0123abcd", "clip": "c-01"}
    with pytest.raises(UnitKeyError, match="'c-01' is not a doc_id"):
        parse_unit(*dataset, "c-01/c-01")
