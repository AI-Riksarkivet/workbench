"""The flat parameters of a query string make one `SearchSpec`."""

from __future__ import annotations

from typing import cast

import pytest

from search.api.v1 import router as router_module
from search.api.v1.router import _spec_from_query
from workbench.exceptions import ValidationError


class _Req:
    """The one attribute of a request that is read."""

    def __init__(self, params: dict[str, str]) -> None:
        self.query_params = params


def test_flat_params_bind_with_coercion() -> None:
    spec = _spec_from_query(cast("router_module.Request", _Req({"q": "vasa", "n": "5", "mode": "fts", "phrase": "true"})))
    assert (spec.q, spec.n, spec.mode, spec.phrase) == ("vasa", 5, "fts", True)


def test_filter_and_corpus_params_are_ignored_not_rejected() -> None:
    spec = _spec_from_query(cast("router_module.Request", _Req({"q": "x", "topic": "ships", "corpus": "a"})))
    assert spec.q == "x"


def test_type_error_is_the_clean_domain_400() -> None:
    with pytest.raises(ValidationError):
        _spec_from_query(cast("router_module.Request", _Req({"n": "not-a-number"})))
