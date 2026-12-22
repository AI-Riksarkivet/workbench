"""A search of several datasets (``?corpus=a&corpus=b``) skips those that refuse it, and fuses the rest by rank."""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any, NoReturn

import pyarrow as pa
import pytest
from fastapi import Response

from search.api.v1 import router as router_mod
from search.services.fuse import RRF_SCORE
from search.services.spec import SearchSpec
from workbench.exceptions import ValidationError
from workbench.governed.deps import ANONYMOUS_CALLER
from workbench.lancekit.answers import Answers


class _Declared:
    def __init__(self, keys: list[str]) -> None:
        self.identity = type("I", (), {"key_fields": keys})()
        self.search = type("S", (), {"filterable": []})()

    def search_named(self, _name: str | None) -> Any:
        return self.search


class _Handle:
    def __init__(self, dataset_id: str, keys: list[str]) -> None:
        self.descriptor = type("D", (), {"id": dataset_id, "declared": _Declared(keys)})()

    @property
    def declared(self) -> Any:
        return self.descriptor.declared


def _install(
    monkeypatch: pytest.MonkeyPatch,
    *,
    results: dict[str, list[dict[str, Any]]],
    refuse: set[str] | None = None,
) -> list[str]:
    """Replace what `_fused_search` reads a dataset through, and answer the list of the datasets it searches."""
    searched: list[str] = []
    refuse = refuse or set()

    def dataset_handle(_state: Any, dataset_id: str | None = None, _caller_token: str | None = None) -> _Handle:
        if dataset_id in refuse:
            raise ValidationError(f"corpus {dataset_id} has no search bindings")
        return _Handle(str(dataset_id), ["doc_id"])

    def cached(_state: Any, handle: _Handle, *_a: Any, **_kw: Any) -> pa.Table:
        searched.append(handle.descriptor.id)
        rows = results.get(handle.descriptor.id, [])
        return pa.Table.from_pylist(rows) if rows else pa.table({})

    monkeypatch.setattr(router_mod, "dataset_handle", dataset_handle)
    monkeypatch.setattr(router_mod, "_cached_search", cached)
    monkeypatch.setattr(router_mod, "_search_key", lambda *_a: None)
    return searched


class _Request:
    query_params: dict[str, str] = {}


def _spec(n: int = 10) -> SearchSpec:
    return SearchSpec(q="vasa", n=n)


def hit(dataset: str, doc: str, score: float = 0.0) -> dict[str, Any]:
    return {"_dataset": dataset, "_table": "default", "doc_id": doc, "_score": score}


def _no_model() -> NoReturn:
    pytest.fail("the replaced search asked for a model client")


def fan(corpora: list[str], **kw: Any) -> list[dict[str, Any]]:
    # `_install` replaces all that is read from the state but its kept answers.
    state: Any = SimpleNamespace(answers=Answers(0))
    request: Any = _Request()
    fused = router_mod._fused_search(state, corpora, request, _spec(kw.pop("n", 10)), _no_model, _no_model, ANONYMOUS_CALLER, None)
    assert not isinstance(fused, Response)
    return fused.rows.to_pylist()


def test_the_result_is_RANK_fused_not_score_sorted(monkeypatch: pytest.MonkeyPatch) -> None:
    _install(
        monkeypatch,
        results={"a": [hit("a", "low", score=0.01)], "b": [hit("b", "high", score=999.0)]},
    )

    fused = fan(["a", "b"])

    assert all(RRF_SCORE in h for h in fused)
    # Each is first in its own list, so they tie. By score, ``high`` would come first.
    assert {h[RRF_SCORE] for h in fused} == {fused[0][RRF_SCORE]}


def test_a_REFUSING_corpus_is_skipped_not_fatal(monkeypatch: pytest.MonkeyPatch) -> None:
    searched = _install(monkeypatch, results={"a": [hit("a", "x")], "c": [hit("c", "z")]}, refuse={"b"})

    fused = fan(["a", "b", "c"])

    assert searched == ["a", "c"]
    assert {h["_dataset"] for h in fused} == {"a", "c"}


def test_a_corpus_is_searched_ONCE_even_if_named_twice(monkeypatch: pytest.MonkeyPatch) -> None:
    """Searched twice, its hits would count twice in the fusion."""
    searched = _install(monkeypatch, results={"a": [hit("a", "x")]})

    fan(["a", "a"])

    assert searched == ["a"]


def test_the_LIMIT_is_the_spec_n(monkeypatch: pytest.MonkeyPatch) -> None:
    _install(
        monkeypatch,
        results={"a": [hit("a", f"x{i}") for i in range(5)], "b": [hit("b", f"y{i}") for i in range(5)]},
    )

    assert len(fan(["a", "b"], n=3)) == 3


def test_all_corpora_refusing_yields_an_empty_list_not_an_error(monkeypatch: pytest.MonkeyPatch) -> None:
    _install(monkeypatch, results={}, refuse={"a", "b"})

    assert fan(["a", "b"]) == []
