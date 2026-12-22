"""Which modes need the query embedded, which costs a call to a model server."""

from __future__ import annotations

from typing import cast

import pytest

from search.services.service import _mode_needs_query_vector
from search.services.spec import SearchMode
from search.services.target import SearchTarget


class _Fake:
    """The one method of a target that is asked."""

    def __init__(self, declared: set[str]) -> None:
        self._declared = declared

    def binding(self, mode: str) -> object | None:
        return object() if mode in self._declared else None


def _Target(declared: set[str]) -> SearchTarget:
    return cast("SearchTarget", _Fake(declared))


class TestCompositeModesAlwaysEmbed:
    @pytest.mark.parametrize("mode", [SearchMode.HYBRID.value])
    def test_it_needs_a_vector_even_when_nothing_is_declared(self, mode: str) -> None:
        assert _mode_needs_query_vector(_Target(set()), mode) is True


class TestKeywordModesNeverEmbed:
    def test_plain_fts_does_not(self) -> None:
        assert _mode_needs_query_vector(_Target(set()), SearchMode.FTS.value) is False

    def test_a_key_fts_leg_does_not(self) -> None:
        """``scene_fts`` ranks the captions of ``scene`` by keyword."""
        assert _mode_needs_query_vector(_Target({"scene"}), SearchMode.SCENE_FTS.value) is False

    def test_the_suffix_is_matched_at_the_END_not_anywhere(self) -> None:
        assert _mode_needs_query_vector(_Target({"fts_caption"}), "fts_caption") is True


class TestDeclaredVectorSpaces:
    def test_a_declared_key_needs_its_embedding(self) -> None:
        assert _mode_needs_query_vector(_Target({"semantic"}), SearchMode.SEMANTIC.value) is True

    def test_an_UNDECLARED_key_does_not(self) -> None:
        assert _mode_needs_query_vector(_Target(set()), SearchMode.SEMANTIC.value) is False
