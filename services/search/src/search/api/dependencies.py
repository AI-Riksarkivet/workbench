"""The model clients a search route is given."""

from __future__ import annotations

from collections.abc import Callable
from typing import TYPE_CHECKING, Annotated

from fastapi import Depends

from search.services.clients import ensure_embedder, ensure_reranker
from workbench.media.deps import ScanSlotsDep, StateDep


if TYPE_CHECKING:
    from search.services.encoders.embedding import EmbeddingClient
    from search.services.encoders.reranker import VLLMReranker

__all__ = ["EmbedderFactoryDep", "RerankerFactoryDep", "ScanSlotsDep", "StateDep", "get_embedder", "get_reranker"]


def get_embedder(state: StateDep) -> Callable[[], EmbeddingClient]:
    """A getter that makes the embedding client on its first call and answers the same one after."""
    return lambda: ensure_embedder(state)


def get_reranker(state: StateDep) -> Callable[[], VLLMReranker]:
    """A getter that makes the reranker client on its first call and answers the same one after."""
    return lambda: ensure_reranker(state)


EmbedderFactoryDep = Annotated[Callable[[], "EmbeddingClient"], Depends(get_embedder)]
RerankerFactoryDep = Annotated[Callable[[], "VLLMReranker"], Depends(get_reranker)]
