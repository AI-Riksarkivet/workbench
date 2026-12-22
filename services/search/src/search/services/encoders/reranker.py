"""Score texts against a query by asking a vLLM server to read each pair together (``POST /v1/rerank``)."""

from __future__ import annotations

from typing import Final

from search.services.encoders.base import DEFAULT_TIMEOUT_S, Deadline, RerankResponse, VLLMTransport


RERANK_MODEL = "Qwen/Qwen3-VL-Reranker-2B"

RERANK_INSTRUCTION = "Given a search query, retrieve relevant candidates that answer the query."

#: The most tokens the server reads of the query and of each document; it cuts what is longer. It answers 400 to a whole
#: request when one pair and the prompt around it pass its context, and when a limit is not under its context: these two
#: and the prompt fit the 4,096 tokens `docs/DEPLOY.md` starts the reranker with.
_QUERY_TOKENS: Final = 1024
_DOCUMENT_TOKENS: Final = 2048

#: The score of a candidate the server gave none. The server's own lie in [0, 1], so the candidate ranks last.
_UNSCORED: Final = -1.0


class VLLMReranker:
    """A client of one vLLM reranking server.

    The server writes the model's prompt around each pair, from the chat template it is started with (`docs/DEPLOY.md`), so
    the query and the documents are sent as they are.
    """

    def __init__(
        self,
        rerank_url: str,
        *,
        model: str = RERANK_MODEL,
        instruction: str = RERANK_INSTRUCTION,
        timeout_s: float = DEFAULT_TIMEOUT_S,
    ) -> None:
        self.model = model
        self.instruction = instruction
        self._t = VLLMTransport(rerank_url, timeout_s=timeout_s, pool_size=1)

    def close(self) -> None:
        """Release the pooled HTTP connections."""
        self._t.close()

    def rerank(self, query: str, candidates: list[str], *, deadline: Deadline) -> list[float]:
        """Return each candidate's relevance to ``query``, in the candidates' order; -1 where the server gave no score.

        Raises:
            httpx.HTTPError: The server did not answer within ``deadline``, or answered an error.
            ValueError: The server scored a candidate it was not sent.
        """
        if not candidates:
            return []
        body = {
            "model": self.model,
            "query": query,
            "documents": candidates,
            "instruction": self.instruction,
            "max_tokens_per_query": _QUERY_TOKENS,
            "max_tokens_per_doc": _DOCUMENT_TOKENS,
        }
        results = self._t.post("/v1/rerank", body, into=RerankResponse, deadline=deadline).results
        by_index: dict[int, float] = {}
        for item in results:
            if not 0 <= item.index < len(candidates):
                raise ValueError(f"rerank server returned index {item.index} out of range for {len(candidates)} candidates")
            by_index[item.index] = item.relevance_score
        return [by_index.get(i, _UNSCORED) for i in range(len(candidates))]
