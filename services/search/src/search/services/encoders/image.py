"""Encode a query image for the embedding server, and scale its vectors to unit length."""

from __future__ import annotations

import base64
import io

import numpy as np
from numpy.typing import ArrayLike
from PIL import Image


#: The side, in pixels, of the centred square an image is cut to. A dataset's image vectors must be made from the same cut
#: (`docs/DEPLOY.md`): the whole picture gives another vector (its cosine to its own cut was 0.93 for a 1000 by 700 picture
#: and 0.88 for a 3000 by 4200 one, vLLM 0.35.0, 2026-12-22).
_IMAGE_SIDE = 392

_EMBED_JPEG_QUALITY = 88


def l2_normalize(vectors: ArrayLike, *, expected_dim: int) -> np.ndarray:
    """Return ``vectors`` as float32 rows of unit length; a row of zeros stays zeros.

    Raises:
        ValueError: The vectors are not ``expected_dim`` long: the server runs another model than the dataset's.
    """
    arr = np.asarray(vectors, dtype=np.float32)
    if arr.ndim == 1:
        arr = arr.reshape(1, -1)
    if arr.shape[1] != expected_dim:
        raise ValueError(f"expected {expected_dim}-d embeddings, got {arr.shape[1]}-d")
    norms = np.linalg.norm(arr, axis=1, keepdims=True)
    norms = np.where(norms == 0, 1.0, norms)
    return (arr / norms).astype(np.float32)


def image_to_data_url(image: Image.Image | bytes | bytearray) -> str:
    """Return the image's centred square, `_IMAGE_SIDE` pixels a side, as a JPEG ``data:`` URL."""
    if isinstance(image, bytes | bytearray):
        image = Image.open(io.BytesIO(bytes(image)))
    if not isinstance(image, Image.Image):
        raise TypeError(f"expected PIL.Image or bytes, got {type(image).__name__}")
    if image.mode not in ("RGB", "L"):
        image = image.convert("RGB")
    image = _square_crop(image)
    buf = io.BytesIO()
    image.save(buf, format="JPEG", quality=_EMBED_JPEG_QUALITY)
    return f"data:image/jpeg;base64,{base64.b64encode(buf.getvalue()).decode('ascii')}"


def _square_crop(image: Image.Image) -> Image.Image:
    w, h = image.size
    side = min(w, h)
    left, top = (w - side) // 2, (h - side) // 2
    image = image.crop((left, top, left + side, top + side))
    if image.size != (_IMAGE_SIDE, _IMAGE_SIDE):
        image = image.resize((_IMAGE_SIDE, _IMAGE_SIDE), Image.Resampling.LANCZOS)
    return image
