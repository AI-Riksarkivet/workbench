"""Encode a query image for the embedding server, and scale its vectors to unit length."""

from __future__ import annotations

import base64
import contextlib
import logging
import subprocess
import threading
from typing import Final

import numpy as np
from numpy.typing import ArrayLike

from search.core.config import PICTURE_BYTES
from search.services.encoders import picture
from workbench.build_slots import BuildsBusy
from workbench.child_process import ended, read_bounded, read_tail, spawn
from workbench.exceptions import ValidationError
from workbench.signals import Bound


#: How long a picture may take to read. The slowest of 35 million pixels took 1.1 s (`PICTURE_BYTES`).
_READ_SECONDS: Final = 15
#: How long a search waits for another's picture to be read.
_WAIT_SECONDS: Final = 5
#: The most a process answers: a JPEG of the square is some tens of kilobytes.
_ANSWER_BYTES: Final = 1024 * 1024
#: The whole environment of the process: one arena, and large blocks given back, keep what it maps close to what it holds.
_ENVIRONMENT: Final = {"LANG": "C", "MALLOC_ARENA_MAX": "1", "MALLOC_TRIM_THRESHOLD_": "131072", "MALLOC_MMAP_THRESHOLD_": "131072"}
#: One picture is read at a time, since the pod's memory holds one (`PICTURE_BYTES`).
_reading: Final = threading.Lock()
log = logging.getLogger(__name__)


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


def image_to_data_url(encoded: bytes) -> str:
    """Return the centred square of a picture as a person sees it, as a JPEG ``data:`` URL, read in a process of its own
    (`search.services.encoders.picture`), one at a time.

    Raises:
        ValidationError: The file is no picture that can be read, or a damaged one, or one that needs more memory or time
            than a search gives it.
        BuildsBusy: Another picture was still being read after :data:`_WAIT_SECONDS` (503 with Retry-After).
    """
    if not _reading.acquire(timeout=_WAIT_SECONDS):
        raise BuildsBusy("picture", 1, Bound.PICTURE_SEARCHES)
    try:
        status, answer, stderr = _read_apart(encoded)
    finally:
        _reading.release()
    if status == 0 and answer:
        return f"data:image/jpeg;base64,{base64.b64encode(answer).decode('ascii')}"
    if status == picture.REFUSED and answer:
        raise ValidationError(answer.decode())
    log.warning("picture_failed", extra={"ended": ended(status), "stderr": stderr.decode("utf-8", "replace")})
    raise ValidationError("the picture could not be read within the memory and time a search gives it: try a smaller copy of it")


def _read_apart(encoded: bytes) -> tuple[int, bytes | None, bytes]:
    """How the process given ``encoded`` ended, what it answered and the end of what it wrote to stderr."""
    child = spawn("search.services.encoders.picture", [str(PICTURE_BYTES), str(_READ_SECONDS)], env=_ENVIRONMENT)
    if child.stdin is None or child.stdout is None or child.stderr is None:
        raise TypeError("a picture's process is started with its three pipes")
    late = threading.Timer(_READ_SECONDS, child.kill)
    late.start()
    tail: list[bytes] = []
    errors = threading.Thread(target=lambda pipe=child.stderr: tail.append(read_tail(pipe)), daemon=True)
    errors.start()
    try:
        # A process that ended before it read the whole file says why by its status.
        with contextlib.suppress(BrokenPipeError):
            child.stdin.write(encoded)
        with contextlib.suppress(BrokenPipeError):
            child.stdin.close()
        answer = read_bounded(child.stdout, _ANSWER_BYTES)
    finally:
        # Its answer is whole or past its bound: it ends by itself, or is ended.
        with contextlib.suppress(subprocess.TimeoutExpired):
            child.wait(timeout=1)
        child.kill()
        status = child.wait()
        late.cancel()
        errors.join()
        child.stdout.close()
        child.stderr.close()
    return status, answer, b"".join(tail)
