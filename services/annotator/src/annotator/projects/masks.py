"""A brush mask as run lengths: how label format 4 holds a raster mask in the draft, the wire table and the published table.

The convention is COCO's (pycocotools' `maskApi.c`, `rleEncode` and `rleToString`), so a reader decodes a published mask
with `pycocotools.mask.decode` and no conversion of its bytes (`docs/PUBLISHED-LABELS.md` § Masks):

- a mask is a picture of `mask_height` rows and `mask_width` columns, each pixel in it or not;
- its counts are the lengths of the runs of equal pixels in **column-major** order (down the first column, then the
  next), the first run of pixels **not** in it (0 when the first pixel is in it), alternating from there, summing to
  `mask_height * mask_width`;
- they are written as COCO's compressed string: each count past the third as its difference from the count two before
  it, each number in 5-bit groups, least significant first, a group a byte of `48 + group`, bit 5 set while more groups
  of the number follow and bit 4 the sign of the last. Every byte is printable ASCII (48 to 111), so the draft's JSON
  and both tables hold the counts as the same string, as COCO's own JSON does.

Measured 2026-12-09 against the base64 PNG `data:` URL label format 3 held (`docs/PUBLISHED-LABELS.md` § Masks): on 500
masks brushed at the canvas's default radius on a 900 x 1200 demo page the string is 13 % of the URL's length, beside 12 %
for plain LEB128 varints (which a reader must convert before pycocotools takes them, and JSON must base64) and 35 % for
little-endian uint32 counts.
"""

from __future__ import annotations

from collections.abc import Iterable, Iterator
from typing import Final

import numpy as np


#: The most rows or columns a mask has: WebGPU's default `maxTextureDimension2D`, the largest texture every adapter
#: gives the canvas, which uploads a mask as one. It also keeps every count and their sum a safe integer in every reader.
MAX_MASK_SIDE: Final = 8192

#: The first byte of COCO's compressed counts, `'0'`: a byte is `48` plus a 6-bit group.
_ZERO: Final = 48
#: The most 5-bit groups one number takes: a count of at most `MAX_MASK_SIDE ** 2` (2^26) differs from another by less
#: than 2^27, which six groups hold with its sign.
_MOST_GROUPS: Final = 6


def encode_counts(counts: Iterable[int], limit: int | None = None) -> str:
    """The run lengths ``counts`` (column-major, the first of pixels not in the mask) as COCO's compressed string, read
    one at a time, so a caller may hand them over as they are found.

    Raises:
        ValueError: The string passes ``limit`` bytes.
    """
    out = bytearray()
    before: list[int] = []
    for index, count in enumerate(counts):
        x = count - before[0] if index > 2 else count
        before = [*before[-1:], count]
        more = True
        while more:
            group = x & 0x1F
            x >>= 5
            more = x != -1 if group & 0x10 else x != 0
            out.append(_ZERO + (group | 0x20 if more else group))
        if limit is not None and len(out) > limit:
            raise ValueError(f"a mask's counts take more than {limit} bytes")
    return out.decode("ascii")


def _numbers(groups: np.ndarray) -> np.ndarray:
    """The numbers a run of whole numbers' groups (each `byte - 48`, every group checked to be one) holds, each as COCO
    wrote it: a count, or a count's difference from the count two before it."""
    last = (groups & 0x20) == 0
    ends = np.flatnonzero(last)
    starts = np.concatenate(([0], ends[:-1] + 1))
    taken = ends - starts + 1
    if (taken > _MOST_GROUPS).any():
        raise ValueError(f"a mask's count takes more than {_MOST_GROUPS} groups: no mask has a run that long")
    if (taken == 1).all():
        values = groups & 0x1F
    else:
        place = np.arange(groups.size) - np.repeat(starts, taken)
        values = np.add.reduceat((groups & 0x1F) << (5 * place), starts)
    # A number whose last group carries bit 4 is negative: its bits read as two's complement over its groups.
    return values - np.where((groups[ends] & 0x10) != 0, np.left_shift(1, 5 * taken), 0)


def _runs(data: bytes, chunk: int) -> Iterator[np.ndarray]:
    """The run lengths COCO's compressed string ``data`` holds, a chunk of about ``chunk`` bytes at a time, cut where a
    number ends, so a reader may stop at the first chunk that settles its answer.

    Raises:
        ValueError: As :func:`decode_counts`.
    """
    every = np.frombuffer(data, np.uint8)
    at = 0
    held = 0
    #: The last count of each parity held so far: each count past the third is its difference from the one two before.
    tail: list[int] = [0, 0]
    while at < every.size:
        # Never less than one number's most groups, so every window of a string that reads holds a whole number.
        groups = every[at : at + max(chunk, _MOST_GROUPS)].astype(np.int64) - _ZERO
        outside = np.flatnonzero((groups < 0) | (groups > 0x3F))
        if outside.size:
            byte = at + int(outside[0])
            raise ValueError(f"a mask's counts are COCO's compressed run lengths, and byte {byte} ({data[byte]}) is not one of them")
        whole = np.flatnonzero((groups & 0x20) == 0)
        to_the_end = at + groups.size >= every.size
        if to_the_end and (whole.size == 0 or whole[-1] != groups.size - 1):
            raise ValueError("a mask's counts end inside a number")
        if whole.size == 0:
            raise ValueError(f"a mask's count takes more than {_MOST_GROUPS} groups: no mask has a run that long")
        groups = groups[: whole[-1] + 1]
        values = _numbers(groups)
        out = values.copy()
        for parity in (0, 1):
            first = (parity - held) % 2
            chain = values[first::2]
            # The first count of this parity that is a difference: from the fourth count on.
            index = held + first + 2 * np.arange(chain.size)
            delta = int(np.searchsorted(index, 3))
            resolved = chain.copy()
            if delta < chain.size:
                before = tail[parity] if delta == 0 else int(chain[delta - 1])
                resolved[delta:] = np.cumsum(chain[delta:]) + before
            out[first::2] = resolved
            if resolved.size:
                tail[parity] = int(resolved[-1])
        yield out
        held += out.size
        at += groups.size


#: How many bytes of a mask's counts are read at a time: a refusal settled early reads no further.
_CHUNK: Final = 1 << 16


def decode_counts(counts: str | bytes, chunk: int = _CHUNK) -> np.ndarray:
    """COCO's compressed string as the run lengths it holds, read in whole-array steps a chunk at a time.

    Raises:
        ValueError: A byte is not one of the string's (48 to 111), a number takes more groups than a mask's count can, the
            string ends inside a number, or a count is negative, or zero past the first.
    """
    data = counts.encode("ascii", errors="replace") if isinstance(counts, str) else counts
    parts = list(_checked(_runs(data, chunk), None))
    return np.concatenate(parts) if parts else np.zeros(0, np.int64)


def _checked(runs: Iterator[np.ndarray], pixels: int | None) -> Iterator[np.ndarray]:
    """``runs`` as they are read, refused at the first chunk holding a negative run, an empty run past the first, or a
    running total past ``pixels``."""
    total = 0
    first = True
    for part in runs:
        if (part < 0).any():
            raise ValueError("a mask's counts hold a negative run")
        if (part[1:] == 0).any() or (not first and part.size and part[0] == 0):
            raise ValueError("a mask's counts hold an empty run past the first, which COCO's encoder never writes")
        first = False
        total += int(part.sum())
        if pixels is not None and total > pixels:
            raise ValueError(f"a mask's counts cover more than its {pixels} pixels")
        yield part


def check_mask(counts: str, height: int | None, width: int | None) -> None:
    """Hold a mask to the convention: its counts read, and cover its `height` rows and `width` columns exactly.

    Raises:
        ValueError: Its height or width is missing or out of range, its counts do not read, or they cover another number
            of pixels than it has.
    """
    if height is None or width is None:
        raise ValueError("a mask names its height and width (mask_height, mask_width) beside its counts")
    for name, side in (("mask_height", height), ("mask_width", width)):
        if not 1 <= side <= MAX_MASK_SIDE:
            raise ValueError(f"{name} is {side}, and a mask's side is 1 to {MAX_MASK_SIDE} pixels")
    data = counts.encode("ascii", errors="replace")
    covered = sum(int(part.sum()) for part in _checked(_runs(data, _CHUNK), height * width))
    if covered != height * width:
        raise ValueError(f"a mask's counts cover {covered} pixels, and a {height} x {width} mask has {height * width}")


def check_mask_fields(mask: str | None, height: int | None, width: int | None) -> None:
    """Hold a row's three mask fields together: no counts and neither side, or counts that :func:`check_mask` holds.

    Raises:
        ValueError: A side is given with no counts, or the mask does not hold (:func:`check_mask`).
    """
    if mask:
        check_mask(mask, height, width)
    elif height is not None or width is not None:
        raise ValueError("a row with no mask names no mask_height or mask_width")


__all__ = ["MAX_MASK_SIDE", "check_mask", "check_mask_fields", "decode_counts", "encode_counts"]
