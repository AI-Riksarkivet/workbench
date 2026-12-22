"""The model clients an app holds, each made by its first use and kept on the app's state."""

from __future__ import annotations

import logging
from typing import TYPE_CHECKING, cast

from workbench.exceptions import ServiceUnavailableError


if TYPE_CHECKING:
    from search.services.encoders.embedding import EmbeddingClient
    from search.services.encoders.reranker import VLLMReranker
    from workbench.media.state import AppState

logger = logging.getLogger(__name__)


def ensure_embedder(state: AppState) -> EmbeddingClient:
    """The app's embedding client, made on the first call without asking its server anything.

    Raises:
        ServiceUnavailableError: The client could not be made.
    """
    if state.embedder is not None:
        # Only this function fills the slot, which the shared state types by its ``close`` alone.
        return cast("EmbeddingClient", state.embedder)
    try:
        from search.services.encoders.embedding import VLLMEmbeddingClient

        embedder = VLLMEmbeddingClient(state.settings.embed_url)
        state.embedder = embedder
        return embedder
    except Exception as e:
        logger.exception("failed to initialize embedding client")
        raise ServiceUnavailableError("embedding service unavailable") from e


def ensure_reranker(state: AppState) -> VLLMReranker:
    """The app's reranker client, made on the first call without asking its server anything.

    Raises:
        ServiceUnavailableError: The client could not be made.
    """
    if state.reranker is not None:
        # Only this function fills the slot, which the shared state types by its ``close`` alone.
        return cast("VLLMReranker", state.reranker)
    try:
        from search.services.encoders.reranker import VLLMReranker

        reranker = VLLMReranker(state.settings.rerank_url)
        state.reranker = reranker
        return reranker
    except Exception as e:
        logger.exception("failed to initialize reranker client")
        raise ServiceUnavailableError("rerank service unavailable") from e
