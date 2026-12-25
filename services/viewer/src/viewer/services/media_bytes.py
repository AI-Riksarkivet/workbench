"""How the media a table holds is answered: what its bytes are, the type they are served as, and the range of them a request
asks for."""

from __future__ import annotations

import re
from enum import Enum
from typing import Final

from pydantic import BaseModel


#: Magic-byte prefixes of the formats media is commonly kept in.
_MAGIC: Final[tuple[tuple[bytes, str], ...]] = (
    (b"\xff\xd8\xff", "image/jpeg"),
    (b"\x89PNG\r\n\x1a\n", "image/png"),
    (b"%PDF", "application/pdf"),
    (b"GIF87a", "image/gif"),
    (b"GIF89a", "image/gif"),
    (b"II*\x00", "image/tiff"),
    (b"MM\x00*", "image/tiff"),
    (b"OggS", "audio/ogg"),
    (b"fLaC", "audio/flac"),
    (b"\x1a\x45\xdf\xa3", "video/webm"),
)
#: How many leading bytes name a payload's type: the longest prefix is 8, and a RIFF container says its format in the four
#: bytes at offset 8.
SNIFF_BYTES: Final = 12

#: A media type's essence as RFC 9110 § 8.3.1 spells it (``type/subtype``, tokens only), so nothing else reaches a header.
_MEDIA_TYPE: Final = re.compile(r"^(image|audio|video|application)/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$")


def sniff_media_type(payload: bytes) -> str:
    """What a payload whose table states no type is, by its first :data:`SNIFF_BYTES`; ``application/octet-stream`` where
    they name none, since a guess would say something false of the bytes."""
    for prefix, media_type in _MAGIC:
        if payload.startswith(prefix):
            return media_type
    if payload.startswith(b"RIFF") and len(payload) >= SNIFF_BYTES:
        return {b"WAVE": "audio/wav", b"AVI ": "video/x-msvideo", b"WEBP": "image/webp"}.get(payload[8:12], "application/octet-stream")
    return "application/octet-stream"


def served_media_type(mime: str) -> tuple[str, dict[str, str]]:
    """The type a stored payload is served as, and the headers that keep a browser from reading it as anything else.

    A payload's type comes from the data, which any writer of the table chose, so a type a browser would run (HTML,
    SVG, JavaScript, XML) must never be served inline from this origin. Only ``image/*`` but SVG, ``audio/*``,
    ``video/*`` and ``application/pdf`` go out as themselves; anything else is ``application/octet-stream`` with
    ``Content-Disposition: attachment`` (RFC 6266 § 4.2). Every answer carries ``X-Content-Type-Options: nosniff``
    (WHATWG Fetch § X-Content-Type-Options), so the browser does not sniff past the declared type (WHATWG MIME Sniffing
    § 7).
    """
    essence = mime.split(";", 1)[0].strip().lower()
    inline = bool(_MEDIA_TYPE.match(essence)) and essence != "image/svg+xml" and (not essence.startswith("application/") or essence == "application/pdf")
    if inline:
        return essence, {"X-Content-Type-Options": "nosniff"}
    return "application/octet-stream", {"X-Content-Type-Options": "nosniff", "Content-Disposition": "attachment"}


class RangeVerdict(Enum):
    """A Range header the server will not serve as a 206, and why, since the two answers differ: IGNORE means serve the
    full 200 body (RFC 9110 §14.2: an unrecognized unit or an unsupported form must not become a 416); UNSATISFIABLE means
    a well-formed single ``bytes=`` range the body cannot satisfy (→ 416)."""

    IGNORE = "ignore"
    UNSATISFIABLE = "unsatisfiable"


class ByteRange(BaseModel):
    """A satisfiable inclusive byte range: the 206 answer."""

    start: int
    end: int


def parse_range(header: str, total: int) -> ByteRange | RangeVerdict:
    """What ``header`` asks of a body of ``total`` bytes: a :class:`ByteRange` for a satisfiable single ``bytes=`` range,
    :attr:`RangeVerdict.IGNORE` for a header to ignore (another unit, a malformed one, several ranges), or
    :attr:`RangeVerdict.UNSATISFIABLE` for a well-formed single range the body cannot satisfy."""
    m = re.match(r"^\s*bytes=(\d*)-(\d*)\s*$", header)
    if not m:
        return RangeVerdict.IGNORE
    s, e = m.group(1), m.group(2)
    if s == "" and e == "":
        return RangeVerdict.IGNORE
    if s == "":
        start, end = max(0, total - int(e)), total - 1
    else:
        start, end = int(s), int(e) if e else total - 1
    if start > end or start >= total:
        return RangeVerdict.UNSATISFIABLE
    return ByteRange(start=start, end=min(end, total - 1))
