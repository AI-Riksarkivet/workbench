"""Turn query text and images into vectors by asking a vLLM server (``POST /v1/embeddings``)."""

from __future__ import annotations

from typing import Protocol

import numpy as np

from search.services.encoders.base import (
    DEFAULT_TIMEOUT_S,
    ChatMessage,
    Deadline,
    EmbeddingResponse,
    ImagePart,
    ImageUrl,
    TextPart,
    VLLMTransport,
)
from search.services.encoders.image import image_to_data_url, l2_normalize


EMBED_MODEL = "Qwen/Qwen3-VL-Embedding-2B"

#: The model's own default. A query compares only with vectors made with the same instruction.
EMBED_INSTRUCTION = "Represent the user's input."

#: The most requests one call sends at once; the server batches them.
TEXT_CONCURRENCY = 32
IMAGE_CONCURRENCY = 8


class EmbeddingClient(Protocol):
    """What a search needs of an embedding model."""

    def embed_text(self, texts: list[str], *, dim: int, deadline: Deadline) -> np.ndarray: ...
    def embed_image(self, images: list[bytes], *, dim: int, deadline: Deadline) -> np.ndarray: ...


class VLLMEmbeddingClient:
    """A client of one vLLM embedding server.

    Every method raises ``httpx.HTTPError`` when the server does not answer within the deadline or answers an error, and
    ``ValueError`` when its vectors are not ``dim`` long.
    """

    def __init__(
        self,
        embed_url: str,
        *,
        model: str = EMBED_MODEL,
        instruction: str = EMBED_INSTRUCTION,
        timeout_s: float = DEFAULT_TIMEOUT_S,
        text_concurrency: int = TEXT_CONCURRENCY,
        image_concurrency: int = IMAGE_CONCURRENCY,
    ) -> None:
        self.model = model
        self.instruction = instruction
        self.text_concurrency = text_concurrency
        self.image_concurrency = image_concurrency
        self._t = VLLMTransport(embed_url, timeout_s=timeout_s, pool_size=max(text_concurrency, image_concurrency))

    def close(self) -> None:
        """Release the pooled HTTP connections."""
        self._t.close()

    def embed_text(self, texts: list[str], *, dim: int, deadline: Deadline) -> np.ndarray:
        """Return one unit vector per text, as an ``(N, dim)`` float32 array; ``dim`` is the searched column's."""
        if not texts:
            return np.zeros((0, dim), dtype=np.float32)
        messages = [self._text_message(t) for t in texts]
        return l2_normalize(
            self._t.map(lambda m: self._embed_one(m, deadline), messages, concurrency=self.text_concurrency),
            expected_dim=dim,
        )

    def embed_image(self, images: list[bytes], *, dim: int, deadline: Deadline) -> np.ndarray:
        """Return one unit vector per encoded image, as an ``(N, dim)`` float32 array."""
        if not images:
            return np.zeros((0, dim), dtype=np.float32)
        messages = [self._image_message(img) for img in images]
        return l2_normalize(
            self._t.map(lambda m: self._embed_one(m, deadline), messages, concurrency=self.image_concurrency),
            expected_dim=dim,
        )

    def _embed_one(self, messages: list[ChatMessage], deadline: Deadline) -> list[float]:
        body = {
            "model": self.model,
            "messages": [m.model_dump() for m in messages],
            "encoding_format": "float",
            "continue_final_message": True,
            "add_special_tokens": True,
        }
        return self._t.post("/v1/embeddings", body, into=EmbeddingResponse, deadline=deadline).data[0].embedding

    def _text_message(self, text: str) -> list[ChatMessage]:
        return [
            ChatMessage(role="system", content=[TextPart(text=self.instruction)]),
            ChatMessage(role="user", content=[TextPart(text=text)]),
            ChatMessage(role="assistant", content=[TextPart(text="")]),
        ]

    def _image_message(self, image: bytes) -> list[ChatMessage]:
        return [
            ChatMessage(role="system", content=[TextPart(text=self.instruction)]),
            ChatMessage(
                role="user",
                content=[
                    ImagePart(image_url=ImageUrl(url=image_to_data_url(image))),
                    # vLLM's own request for this model ends an image with an empty text.
                    TextPart(text=""),
                ],
            ),
            ChatMessage(role="assistant", content=[TextPart(text="")]),
        ]
