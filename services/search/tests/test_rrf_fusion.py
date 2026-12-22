"""Ranked lists are fused by the rank of each hit, whatever its score."""

from __future__ import annotations

from typing import Any

import pyarrow as pa

from search.services.fuse import DEFAULT_K, RRF_SCORE, reciprocal_rank_fusion


def hit(dataset: str, doc: str, score: float = 0.0, table: str = "default") -> dict[str, Any]:
    return {"_dataset": dataset, "_table": table, "doc_id": doc, "_score": score}


KEYS = ["doc_id"]


def fuse(*lists: list[dict[str, Any]], **kw: Any) -> list[dict[str, Any]]:
    tables = [pa.Table.from_pylist(rows) if rows else pa.table({}) for rows in lists]
    return reciprocal_rank_fusion(tables, key_fields=KEYS, **kw).to_pylist()


def test_the_engine_SCORE_is_ignored_entirely() -> None:
    pages = [hit("A", "shared", score=0.1, table="pages"), hit("A", "b", score=999.0, table="pages")]
    lines = [hit("A", "shared", score=0.1, table="lines")]

    fused = fuse(pages, lines)

    assert fused[0]["doc_id"] == "shared"


def test_the_fused_score_is_the_published_formula() -> None:
    once = fuse([hit("A", "x")])
    assert once[0][RRF_SCORE] == 1.0 / (DEFAULT_K + 1)

    # First in two tables of one dataset, so the two terms add.
    twice = fuse([hit("A", "x", table="pages")], [hit("A", "x", table="lines")])
    assert twice[0][RRF_SCORE] == 2.0 / (DEFAULT_K + 1)


def test_the_SAME_key_in_two_corpora_stays_two_documents() -> None:
    fused = fuse([hit("A", "x")], [hit("B", "x")])

    assert len(fused) == 2
    assert {h["_dataset"] for h in fused} == {"A", "B"}


def test_the_fused_score_lands_under_its_OWN_name() -> None:
    fused = fuse([hit("A", "x", score=3.2)])

    assert RRF_SCORE in fused[0]
    assert fused[0]["_score"] == 3.2, "the engine's own score survives untouched"


def test_a_LIMIT_cuts_after_fusing_not_before() -> None:
    pages = [hit("A", "top", table="pages"), hit("A", "mid", table="pages")]
    lines = [hit("A", "other", table="lines"), hit("A", "mid", table="lines")]

    fused = fuse(pages, lines, limit=1)

    assert len(fused) == 1
    assert fused[0]["doc_id"] == "mid", "agreed-on-second beats first-in-one-table"


def test_an_EMPTY_corpus_contributes_nothing_and_breaks_nothing() -> None:
    assert [h["doc_id"] for h in fuse([hit("A", "x")], [])] == ["x"]
    assert fuse([], []) == []


def test_one_corpus_fuses_to_its_own_order() -> None:
    a = [hit("A", "first"), hit("A", "second"), hit("A", "third")]

    assert [h["doc_id"] for h in fuse(a)] == ["first", "second", "third"]
