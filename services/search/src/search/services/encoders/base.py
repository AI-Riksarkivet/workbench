"""The HTTP transport to a vLLM server, a search's deadline, and the parts of vLLM's requests and replies search uses."""

from __future__ import annotations

import contextvars
import time
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from typing import TYPE_CHECKING, Any, Literal

import httpx
from pydantic import BaseModel


if TYPE_CHECKING:
    from collections.abc import Iterable

DEFAULT_TIMEOUT_S = 120.0


class DeadlinePassed(httpx.TimeoutException):
    """A search's time for the model servers ran out before a call could be made; an `httpx.HTTPError`, as a call that
    timed out is, so its callers answer it as one."""


class Deadline:
    """When one search's calls to the model servers must all have answered: each is given what is left of it, so the
    embedding and the rerank together never wait past it, where each alone would be given its own timeout."""

    def __init__(self, seconds: float, *, clock: Callable[[], float] = time.monotonic) -> None:
        self._clock = clock
        self._at = clock() + seconds

    def remaining(self) -> float:
        """The seconds left.

        Raises:
            DeadlinePassed: none are.
        """
        left = self._at - self._clock()
        if left <= 0:
            raise DeadlinePassed("the search's time for the model servers ran out")
        return left


class VLLMTransport:
    """JSON requests to one vLLM server over pooled connections."""

    def __init__(self, base_url: str, *, timeout_s: float = DEFAULT_TIMEOUT_S, pool_size: int = 32) -> None:
        self.base_url = base_url.rstrip("/")
        self._timeout = timeout_s
        self._http = httpx.Client(
            timeout=timeout_s,
            limits=httpx.Limits(max_connections=pool_size * 2, max_keepalive_connections=pool_size),
        )

    def close(self) -> None:
        """Release the pooled HTTP connections."""
        self._http.close()

    def post[Resp: BaseModel](self, path: str, body: dict[str, Any], *, into: type[Resp], deadline: Deadline) -> Resp:
        """Send ``body`` to ``path`` and return the reply as ``into``, waiting no longer than what is left of ``deadline``, or
        the transport's own timeout where that is shorter.

        Raises:
            httpx.HTTPError: the server did not answer in time (`DeadlinePassed` among them), or answered an error.
        """
        r = self._http.post(f"{self.base_url}{path}", json=body, timeout=min(deadline.remaining(), self._timeout))
        r.raise_for_status()
        return into.model_validate(r.json())

    def map[In, Out](self, fn: Callable[[In], Out], items: Iterable[In], *, concurrency: int) -> list[Out]:
        """Return ``fn`` of each item, in the items' order, run on at most ``concurrency`` threads, each in the caller's
        context, so what it sends is part of the caller's trace."""
        context = contextvars.copy_context()
        with ThreadPoolExecutor(max_workers=concurrency) as pool:
            return list(pool.map(lambda item: context.copy().run(fn, item), items))


class ImageUrl(BaseModel):
    """Where an image part's picture is: a ``data:`` or an HTTP URL."""

    url: str


class TextPart(BaseModel):
    """A piece of text in a message."""

    type: Literal["text"] = "text"
    text: str


class ImagePart(BaseModel):
    """A picture in a message."""

    type: Literal["image_url"] = "image_url"
    image_url: ImageUrl


ContentPart = TextPart | ImagePart


class ChatMessage(BaseModel):
    """One turn of an OpenAI-style conversation; its ``model_dump()`` is what the server is sent."""

    role: Literal["system", "user", "assistant"]
    content: str | list[ContentPart]


class _EmbeddingItem(BaseModel):
    embedding: list[float]


class EmbeddingResponse(BaseModel):
    """What search reads of an answer to ``POST /v1/embeddings``."""

    data: list[_EmbeddingItem]


class RerankResult(BaseModel):
    """One document's score, by its place in the request; results come in any order."""

    index: int
    relevance_score: float


class RerankResponse(BaseModel):
    """What search reads of an answer to ``POST /v1/rerank``."""

    results: list[RerankResult]
