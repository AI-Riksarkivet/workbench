"""One search request: its text, its mode and its bounds."""

from __future__ import annotations

from enum import StrEnum

from pydantic import BaseModel, ConfigDict, Field, field_validator


class SearchMode(StrEnum):
    FTS = "fts"
    SEMANTIC = "semantic"
    VISUAL = "visual"
    SCENE = "scene"  # by the vector of a frame's caption
    SCENE_FTS = "scene_fts"  # by the words of a frame's caption
    HYBRID = "hybrid"
    ALL = "all"


#: The most characters of `q` and of `q_vec`. Longer text is refused, since cut short it would ask another question.
MAX_QUERY_CHARS = 4096


class SearchSpec(BaseModel):
    """One search request.

    Numbers outside their range are clamped, so the app may keep raising ``n`` to load more hits. Parameters this model does
    not name are ignored; the router reads the dataset's filters itself.
    """

    model_config = ConfigDict(extra="ignore")

    q: str = Field(default="", max_length=MAX_QUERY_CHARS)
    n: int = 20
    # A `SearchMode`, any other vector space's key, or that key with ``_fts`` for the words of its captions. A mode the
    # dataset does not declare finds nothing.
    mode: str = SearchMode.FTS.value
    rerank: bool = False
    # How many of the best hits the cross-encoder scores again when ``rerank`` is on; the rest keep their order.
    rerank_n: int = 20
    fuzziness: int = 0
    phrase: bool = False
    # How a hybrid search weighs its legs, from 0 (keyword alone) to 1 (vector alone); ``None`` fuses by rank.
    weight: float | None = None
    # Text for the vector legs to embed in place of ``q``, which the keyword leg always uses.
    q_vec: str = Field(default="", max_length=MAX_QUERY_CHARS)
    # SQL the hits must match, as the person wrote it, beside the dataset's filters.
    where: str | None = None
    # Whether the row table's legs filter before they rank, or filter the hits they ranked.
    prefilter: bool = True
    # ``None`` searches the default dataset.
    dataset: str | None = None
    # One of the dataset's declared searches by name; ``None`` takes the first.
    table: str | None = None

    @field_validator("q", "q_vec")
    @classmethod
    def _strip(cls, v: str) -> str:
        # A query of spaces alone is no query.
        return v.strip()

    @field_validator("n")
    @classmethod
    def _clamp_n(cls, v: int) -> int:
        return max(1, min(v, 200))

    @field_validator("rerank_n")
    @classmethod
    def _clamp_rerank_n(cls, v: int) -> int:
        return max(1, min(v, 200))

    @field_validator("fuzziness")
    @classmethod
    def _clamp_fuzziness(cls, v: int) -> int:
        return max(0, min(2, v))

    @field_validator("weight")
    @classmethod
    def _clamp_weight(cls, v: float | None) -> float | None:
        return None if v is None else max(0.0, min(1.0, float(v)))


class PostSearchSpec(SearchSpec):
    """A search made with a picture, hybrid unless the request names a mode."""

    mode: str = SearchMode.HYBRID.value
