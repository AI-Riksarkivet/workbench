"""The query text has a longest length, and an answer's key overlooks only its spacing."""

from __future__ import annotations

import pytest
from pydantic import ValidationError

from search.services.answer_keys import normalized_query
from search.services.spec import MAX_QUERY_CHARS, SearchSpec


class TestTheQueryStringIsBounded:
    def test_an_oversized_q_is_refused(self) -> None:
        with pytest.raises(ValidationError):
            SearchSpec(q="x" * (MAX_QUERY_CHARS + 1))

    def test_a_query_AT_the_limit_is_accepted(self) -> None:
        assert len(SearchSpec(q="x" * MAX_QUERY_CHARS).q) == MAX_QUERY_CHARS


class TestTheCacheKeyIsNormalized:
    def _hash(self, q: str) -> str:
        return normalized_query(SearchSpec(q=q).q)

    def test_surrounding_whitespace_shares_an_entry(self) -> None:
        assert self._hash("harbour") == self._hash("  harbour  ")

    def test_GENUINELY_different_queries_do_not_collide(self) -> None:
        assert self._hash("harbour") != self._hash("harbor")
        assert self._hash("the harbour") != self._hash("harbour the")
        # An embedder, a reranker and a case-sensitive index tell these apart.
        assert self._hash("Apple") != self._hash("apple")

    def test_normalization_does_not_change_what_is_SEARCHED(self) -> None:
        """The model trims the text's ends, and only the key collapses the spacing inside it."""
        spec = SearchSpec(q="  The   Harbour  ")

        assert spec.q == "The   Harbour", "the model stopped stripping, or started over-normalizing"
        assert "The" in spec.q, "case was folded into what is searched, not just into the key"
        assert "   " in spec.q, "internal spacing was folded into what is searched, not just the key"
