"""A dataset's keys and references are checked when a person asks: the null keys, the keys several rows hold, and the
references to rows that are not there, each counted per table and column (`viewer.services.integrity`).

Driven through the real viewer app over HTTP on small tables written with each fault in them, so every count is worked out
by hand.
"""

from __future__ import annotations

import itertools
import json
from collections.abc import Iterator, Sequence
from pathlib import Path
from typing import Any

import lance
import numpy as np
import pyarrow as pa
import pytest
from fastapi.testclient import TestClient

from tests.media_catalog import LAKE, lakehouse_dir, write_table
from viewer.core.config import ViewerSettings
from viewer.main import create_viewer_app
from viewer.services import integrity
from workbench.build_slots import BuildSlots
from workbench.lancekit import scans
from workbench.lancekit.read_summary import READ_SUMMARY_HEADER


BROKEN = f"{LAKE}~acme$broken"
LONG = f"{LAKE}~acme$long"
APART = f"{LAKE}~acme$apart"
PLAIN = f"{LAKE}~acme$plain"

STAMP = {
    "identity": {"key_fields": ["doc_id", "chunk_id"], "doc_key": "doc_id"},
    "document": {"table": "documents", "media_blob": "media"},
    "display": {"title": ["doc_id"]},
    "search": {"row_table": "chunks"},
}


def _documents(ids: list[Any]) -> pa.Table:
    kind = pa.int64() if isinstance(ids[0], int) else pa.utf8()
    return pa.table(
        {"doc_id": ids, "media": lance.blob_array([b"one"] * len(ids))},
        schema=pa.schema([pa.field("doc_id", kind), lance.blob_field("media")]),
    )


def _chunks(keys: Sequence[tuple[str | None, int | None]]) -> pa.Table:
    return pa.table({"doc_id": pa.array([d for d, _ in keys], pa.utf8()), "chunk_id": pa.array([c for _, c in keys], pa.int64())})


@pytest.fixture
def root(tmp_path: Path) -> Path:
    write_table(tmp_path, ["acme", "broken", "documents"], _documents(["d1", "d2", "d2", None]))
    chunks = _chunks([("d1", 0), ("d1", 0), ("d2", 1), ("d9", 2), (None, 3), ("d9", 4), ("d2", None)])
    write_table(tmp_path, ["acme", "broken", "chunks"], chunks, descriptor=STAMP)
    # Ten thousand pages, a key each but the first two, which share one, and one in each hundred of a document not there.
    long = [("d9" if i % 100 == 50 else "d1", 0 if i == 1 else i) for i in range(10_000)]
    write_table(tmp_path, ["acme", "long", "documents"], _documents(["d1"]))
    write_table(tmp_path, ["acme", "long", "chunks"], _chunks(long), descriptor=STAMP)
    write_table(tmp_path, ["acme", "apart", "documents"], _documents([1, 2]))
    write_table(tmp_path, ["acme", "apart", "chunks"], _chunks([("1", 0)]), descriptor=STAMP)
    write_table(tmp_path, ["acme", "plain", "notes"], pa.table({"line": ["one", "two"]}))
    return tmp_path


@pytest.fixture
def viewer(root: Path) -> Iterator[TestClient]:
    with TestClient(create_viewer_app(ViewerSettings.model_validate(lakehouse_dir(root)))) as client:
        yield client


def _check(client: TestClient, dataset: str) -> dict[str, Any]:
    answer = client.get(f"/api/datasets/{dataset}/check")
    assert answer.status_code == 200, answer.text
    return answer.json()


def _found(report: dict[str, Any]) -> dict[str, dict[str, Any]]:
    """Each finding by what it is of: ``chunks.doc_id+chunk_id``, or ``chunks.doc_id>documents.doc_id``."""
    return {
        f"{f['table']}.{'+'.join(f['columns'])}" + (f">{f['references']}.{'+'.join(f['referenced_columns'])}" if f["kind"] == "reference" else ""): f
        for f in report["findings"]
    }


def test_null_keys_repeated_keys_and_references_with_no_target_are_counted_with_an_example_of_each(viewer: TestClient) -> None:
    versions = {name: table["version"] for name, table in viewer.get(f"/api/datasets/{BROKEN}").json()["tables"].items()}

    report = _check(viewer, BROKEN)

    whole = {"sampled": False, "stopped": None, "unchecked": None}
    assert {
        name: {k: v for k, v in finding.items() if k not in ("table", "columns", "references", "referenced_columns")}
        for name, finding in _found(report).items()
    } == {
        "documents.doc_id": whole
        | {"kind": "key", "rows": 4, "read": 4, "nulls": {"doc_id": 1}, "keys": 1, "bad_rows": 2, "examples": [{"values": {"doc_id": "d2"}, "rows": 2}]},
        "chunks.doc_id+chunk_id": whole
        | {
            "kind": "key",
            "rows": 7,
            "read": 7,
            "nulls": {"doc_id": 1, "chunk_id": 1},
            "keys": 1,
            "bad_rows": 2,
            "examples": [{"values": {"doc_id": "d1", "chunk_id": "0"}, "rows": 2}],
        },
        "chunks.doc_id>documents.doc_id": whole
        | {"kind": "reference", "rows": 7, "read": 7, "nulls": {"doc_id": 1}, "keys": 1, "bad_rows": 2, "examples": [{"values": {"doc_id": "d9"}, "rows": 2}]},
    }
    # It says which versions it read, when, and that it wrote nothing: each table is at the version it was.
    assert {name: at["version"] for name, at in report["tables"].items()} == versions
    assert {name: t["version"] for name, t in viewer.get(f"/api/datasets/{BROKEN}/versions").json()["tables"].items()} == versions
    assert report["made_at"].endswith("Z")


def test_a_table_past_the_cap_is_read_in_even_blocks_and_says_so(viewer: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    """A fifth of the pages read, a block in every five from the first: a key repeated in what was read is found, and a
    reference is judged against every document."""
    monkeypatch.setattr(integrity, "CHECK_ROWS", 2_000)
    monkeypatch.setattr(integrity, "BLOCK_ROWS", 100)

    answer = viewer.get(f"/api/datasets/{LONG}/check")
    found, said = _found(answer.json()), json.loads(answer.headers[READ_SUMMARY_HEADER])

    key, reference = found["chunks.doc_id+chunk_id"], found["chunks.doc_id>documents.doc_id"]
    assert (key["rows"], key["read"], key["sampled"], key["keys"], key["examples"]) == (
        10_000,
        2_000,
        True,
        1,
        [{"values": {"doc_id": "d1", "chunk_id": "0"}, "rows": 2}],
    )
    assert (reference["read"], reference["sampled"], reference["bad_rows"]) == (2_000, True, 20)
    assert (found["documents.doc_id"]["sampled"], found["documents.doc_id"]["read"]) == (False, 1)
    assert (said["asked"], said["columns"]) == ("whether 2 keys and 1 reference hold", ["doc_id", "chunk_id"])
    assert said["cut"] == [{"bound": "rows a check reads of a table", "value": "2,000 of 10,000 of chunks"}]
    assert said["bytes"] > 0


def test_a_check_past_its_time_says_what_it_did_not_reach_and_is_not_kept(viewer: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    with monkeypatch.context() as patched:
        patched.setattr(integrity, "CHECK_SECONDS", 0.0)
        cut = _check(viewer, BROKEN)["findings"]

    assert {(f["read"], f["keys"], f["unchecked"]) for f in cut} == {(0, None, "the check stopped after 0 s, before it was reached")}
    assert _found(_check(viewer, BROKEN))["documents.doc_id"]["keys"] == 1


def test_a_check_out_of_time_part_way_answers_what_it_read_until_then(viewer: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    """The clock moves a second each time it is read: past the documents' key and into the pages' second block."""
    monkeypatch.setattr(integrity, "CHECK_ROWS", 2_000)
    monkeypatch.setattr(integrity, "BLOCK_ROWS", 100)
    monkeypatch.setattr(integrity, "CHECK_SECONDS", 4.0)
    seconds = itertools.count()
    monkeypatch.setattr(integrity, "clock", lambda: float(next(seconds)))

    answer = viewer.get(f"/api/datasets/{LONG}/check")
    found = _found(answer.json())

    assert found["documents.doc_id"]["stopped"] is None
    pages = found["chunks.doc_id+chunk_id"]
    assert (pages["read"], pages["stopped"], pages["keys"], pages["bad_rows"]) == (100, "the check stopped after 4 s", 1, 2)
    assert found["chunks.doc_id>documents.doc_id"]["unchecked"] == "the check stopped after 4 s, before it was reached"
    assert {"bound": "time of a check", "value": "4 s"} in json.loads(answer.headers[READ_SUMMARY_HEADER])["cut"]


def test_a_check_takes_the_pods_scan_slot_or_is_refused_with_when_to_ask_again(viewer: TestClient) -> None:
    slots = viewer.app.state.resources.sort_slots = BuildSlots("sort or filter", scans.SCAN_SLOTS)

    with slots.acquire():
        busy = viewer.get(f"/api/datasets/{BROKEN}/check")

    assert (busy.status_code, busy.headers["Retry-After"]) == (503, "5")
    assert viewer.get(f"/api/datasets/{BROKEN}/check").status_code == 200


def test_a_reference_that_cannot_be_judged_says_why_and_is_not_counted_broken(viewer: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    """A document named by text whose key is a number, and one whose documents are more to read than a check may."""
    apart = _found(_check(viewer, APART))["chunks.doc_id>documents.doc_id"]
    monkeypatch.setattr(scans, "FILTER_READ_BYTES", 1)
    past = _found(_check(viewer, LONG))["chunks.doc_id>documents.doc_id"]

    assert (apart["bad_rows"], apart["unchecked"]) == (None, "chunks.doc_id holds string and documents.doc_id int64, so no row of one can name the other")
    assert past["bad_rows"] is None
    assert past["unchecked"].startswith("checking against documents reads 'doc_id' whole")


def test_a_dataset_whose_description_names_no_key_and_no_reference_answers_nothing_to_check(viewer: TestClient) -> None:
    assert _check(viewer, PLAIN)["findings"] == []


def test_two_keys_hash_alike_exactly_where_they_are_equal() -> None:
    """Text of every length (empty, past the cut where a value is hashed whole), and a slice of an array that starts within
    its buffers; integers of any width alike."""
    draws = np.random.default_rng(3)
    texts = ["", "a", "b", "aa", "\x00", "\x00\x00", "å", "x" * 5_000, "x" * 5_001, "x" * 4_999 + "y", *(f"doc-{n}" for n in draws.integers(0, 400, 2_000))]
    held = pa.array(["padding", *texts])

    hashed = integrity.key_hashes(held.slice(1))
    numbers = integrity.key_hashes(pa.array([1, -1, 1, 2**62], pa.int64()))

    assert len(set(hashed.tolist())) == len(set(texts))
    assert len(set(zip(texts, hashed.tolist(), strict=True))) == len(set(texts))
    assert (numbers[0] == numbers[2], len(set(numbers.tolist()))) == (True, 3)
    assert numbers[0] == integrity.key_hashes(pa.array([1], pa.int16()))[0]
