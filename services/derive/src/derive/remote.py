"""The one cell a signed media link names, read in ranges through the viewer's media door, as FFmpeg reads a file.

The link is the read's only permission: the door verifies its signature, its expiry and that the person it was signed
for may still read its source, on every range (`viewer.api.v1.endpoints.signed_media`). So this reader carries no
credential, and a link that has expired, or was altered to name another cell, is refused by the door on the first
range, which :class:`MediaRefused` reports as the door said it.
"""

from __future__ import annotations

import io
import re
from collections.abc import Buffer
from typing import Final

import httpx
from pydantic import BaseModel


#: The door's ``Content-Range`` on a 206: ``bytes <first>-<last>/<size>``.
_CONTENT_RANGE: Final = re.compile(r"^bytes (\d+)-(\d+)/(\d+)$")
#: How long one range may take to arrive.
RANGE_TIMEOUT_SECONDS: Final = 30.0


class Refusal(BaseModel):
    """What the media door answered instead of the cell's bytes."""

    status: int
    detail: str


class MediaRefused(Exception):
    """The media door refused the link (expired, altered, or its reader may no longer read the source) or holds no bytes."""

    def __init__(self, refusal: Refusal) -> None:
        super().__init__(refusal.detail)
        self.refusal = refusal


def _refusal(answer: httpx.Response) -> Refusal:
    try:
        detail = str(answer.json().get("detail") or answer.reason_phrase)
    except ValueError:
        detail = answer.reason_phrase
    return Refusal(status=answer.status_code, detail=detail[:500])


class RemoteCell(io.RawIOBase):
    """The cell at ``url`` (the media door and a link's token), seekable, each read one ``Range`` request."""

    def __init__(self, client: httpx.Client, url: str) -> None:
        self._client = client
        self._url = url
        self._at = 0
        self.size = self._range(0, 0).size

    def readable(self) -> bool:
        return True

    def seekable(self) -> bool:
        return True

    def tell(self) -> int:
        return self._at

    def seek(self, offset: int, whence: int = io.SEEK_SET) -> int:
        base = {io.SEEK_SET: 0, io.SEEK_CUR: self._at, io.SEEK_END: self.size}[whence]
        self._at = max(0, base + offset)
        return self._at

    def readinto(self, buffer: Buffer, /) -> int:
        view = memoryview(buffer).cast("B")
        if self._at >= self.size or not len(view):
            return 0
        last = min(self.size, self._at + len(view)) - 1
        data = self._range(self._at, last).data
        n = len(data)
        view[:n] = data
        self._at += n
        return n

    class _Range(BaseModel):
        data: bytes
        size: int

    def _range(self, first: int, last: int) -> RemoteCell._Range:
        """Bytes ``first`` to ``last`` inclusive, and the cell's size the door states.

        Raises:
            MediaRefused: the door answered anything but those bytes.
        """
        answer = self._client.get(self._url, headers={"Range": f"bytes={first}-{last}"}, timeout=RANGE_TIMEOUT_SECONDS)
        if answer.status_code != httpx.codes.PARTIAL_CONTENT:
            raise MediaRefused(_refusal(answer))
        matched = _CONTENT_RANGE.match(answer.headers.get("content-range", ""))
        if matched is None or int(matched.group(1)) != first or len(answer.content) != int(matched.group(2)) - first + 1:
            raise MediaRefused(Refusal(status=httpx.codes.BAD_GATEWAY, detail="the media door answered a range other than the one asked for"))
        return RemoteCell._Range(data=answer.content, size=int(matched.group(3)))


__all__ = ["MediaRefused", "Refusal", "RemoteCell"]
