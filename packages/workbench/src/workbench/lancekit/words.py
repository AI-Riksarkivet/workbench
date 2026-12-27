"""The full-text query a person's words make, in the one form that the search which ranks its hits and the map which marks
every match ask Lance."""

from __future__ import annotations

from typing import Final

from lance.query import MatchQuery, PhraseQuery

from workbench.exceptions import ValidationError
from workbench.lancekit.introspect import TableInfo


#: The most characters one search's words take.
MAX_WORDS: Final = 4096
#: The most misspelt letters a word may be found by.
MOST_FUZZY: Final = 2


def finds_phrases(info: TableInfo, column: str) -> bool:
    """Whether ``column``'s text index can find a phrase: not one that keeps no word positions."""
    return not any(index.positions is False and index.columns == [column] for index in info.indexes)


def words_query(words: str, info: TableInfo, column: str, *, phrase: bool = False, fuzziness: int = 0) -> MatchQuery | PhraseQuery:
    """``words`` asked of the text index on ``column``, as a phrase or with the misspellings ``fuzziness`` allows.

    Raises:
        ValidationError: A phrase is asked of an index that keeps no word positions to find one by.
    """
    if not phrase:
        return MatchQuery(words, column, fuzziness=fuzziness)
    if not finds_phrases(info, column):
        raise ValidationError("this dataset's text index keeps no word positions, so it cannot find a phrase")
    return PhraseQuery(words, column)


__all__ = ["MAX_WORDS", "MOST_FUZZY", "finds_phrases", "words_query"]
