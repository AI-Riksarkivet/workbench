"""What a search asks, in words, and the filters a table of frames can be narrowed by."""

from __future__ import annotations

from collections.abc import Sequence
from typing import Final

import pyarrow as pa

from search.services.spec import SearchMode, SearchSpec
from workbench.exceptions import UnprocessableError
from workbench.lancekit.row_filters import RowFilter, where_of


#: How each named mode ranks, in words; any other is called by its key.
_BY: Final = {
    SearchMode.FTS.value: "by keyword",
    SearchMode.SEMANTIC.value: "by meaning",
    SearchMode.HYBRID.value: "by keyword and meaning",
    SearchMode.ALL.value: "every way there is",
}


def search_in_words(spec: SearchSpec, filters: Sequence[RowFilter]) -> list[str]:
    """What a search asks, as phrases for `workbench.lancekit.read_summary.asked`, which drops the empty ones."""
    words = [f"“{spec.q or spec.q_vec}” {_BY.get(spec.mode, f'by {spec.mode}')}"] if spec.q or spec.q_vec else []
    return [*words, *(one.words for one in filters), "reranked" if spec.rerank else "", f"the best {spec.n}"]


def where_both_hold(frames: pa.Schema, filters: Sequence[RowFilter]) -> str | None:
    """The filter over the frames themselves, or ``None`` where they lack a column of it: their rows are then filtered once
    joined, which ranks fewer than were asked for and never one the filter leaves out."""
    try:
        return where_of(frames, filters) or None
    except UnprocessableError:
        return None
