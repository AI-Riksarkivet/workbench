"""The development estate's stand-in for a text-embedding model: a hash of the text, no model.

One implementation, read by the two that must agree: the demo seeder, which writes a page corpus's vectors with it
(`scripts/seed_demo_corpus.py`), and the model stand-in, which answers search's `/v1/embeddings` with it
(`annotator.model_endpoint.stand_in`). A query embedded by the stand-in is the very vector of the row whose text it
repeats, so search's semantic path finds that row first; any other text lands nowhere near it. EXACT TEXT ONLY: it
carries no meaning, two texts that say the same thing in other words are unrelated, and a deployment's real embedding
model is the platform's to supply.
"""

from __future__ import annotations

import hashlib
from typing import Final


#: The name the seeder records its vectors under and the stand-in answers as.
MODEL: Final = "demo-hash-vectors"
#: The stand-in's dimension: what the page corpus's query vectors are written at and every answer carries.
DIM: Final = 8


def hash_vector(text: str, dim: int = DIM) -> list[float]:
    """``text``'s vector: the first ``dim`` bytes of its SHA-256, each spread over [-1, 1).

    Raises:
        ValueError: ``dim`` is not between 1 and 32, the digest's length.
    """
    if not 1 <= dim <= hashlib.sha256().digest_size:
        raise ValueError(f"a hash vector has 1 to {hashlib.sha256().digest_size} dimensions, not {dim}")
    digest = hashlib.sha256(text.encode()).digest()
    return [(digest[i] - 128) / 128 for i in range(dim)]


__all__ = ["DIM", "MODEL", "hash_vector"]
