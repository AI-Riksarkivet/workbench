"""A table's newest version left as one Lance cannot open, for the suites that prove what such a table costs.

pylance writes no such version, so its manifest is changed where it lies: as a newer Lance would have written it (a
feature flag, or a format of data files, that the installed one does not know: `lance_docs/lance/format/table/
versioning.md` § Feature Flags), or as a write or a disk that failed leaves it (the file cut short, or its message
overwritten). Lance itself then refuses the table, in its own words.

A manifest file is its message, a protobuf after its own length, and a footer that says where the message starts
(measured on pylance 15.0.0). In a protobuf a field written again replaces the one before it, so what is added to the end
of the message is what Lance reads.
"""

from __future__ import annotations

import struct
from collections.abc import Callable, Sequence
from pathlib import Path
from typing import Final

import lance

from tests.media_catalog import namespace_client


#: Where the message starts, the format's version and the magic: the last 16 bytes of the file.
_FOOTER: Final = struct.Struct("<QHH4s")
_LENGTH: Final = struct.Struct("<I")


def _varint(n: int) -> bytes:
    out = b""
    while n > 0x7F:
        out, n = out + bytes([n & 0x7F | 0x80]), n >> 7
    return out + bytes([n])


def _with_message(manifest: bytes, changed: Callable[[bytes], bytes]) -> bytes:
    start, *_ = _FOOTER.unpack(manifest[-_FOOTER.size :])
    body = start + _LENGTH.size
    (length,) = _LENGTH.unpack(manifest[start:body])
    message = changed(manifest[body : body + length])
    return manifest[:start] + _LENGTH.pack(len(message)) + message + manifest[body + length :]


def flagged_by_a_newer_lance(manifest: bytes) -> bytes:
    """The manifest with a reader feature flag no Lance knows yet (``reader_feature_flags``, field 9, its bit 40)."""
    return _with_message(manifest, lambda message: message + _varint(9 << 3) + _varint(1 << 40))


def in_a_newer_file_format(manifest: bytes) -> bytes:
    """The manifest naming data files of a format no Lance writes yet (``data_format``, field 15: its ``version``, field 2)."""
    named = _varint(2 << 3 | 2) + _varint(3) + b"9.9"
    return _with_message(manifest, lambda message: message + _varint(15 << 3 | 2) + _varint(len(named)) + named)


def cut_short(manifest: bytes) -> bytes:
    """The first bytes of the manifest alone."""
    return manifest[:40]


def its_end_alone(manifest: bytes) -> bytes:
    """The footer of the manifest alone, naming a place past the end of what is left."""
    return manifest[-_FOOTER.size :]


def overwritten(manifest: bytes) -> bytes:
    """The manifest with its message overwritten, its footer as it was."""
    return _with_message(manifest, lambda message: b"\xff" * len(message))


def leave_version(uri: str, version: int, as_: Callable[[bytes], bytes]) -> None:
    """Leave ``version`` of the table at ``uri`` as ``as_`` makes its manifest, whose name counts down from the largest
    64-bit number."""
    manifest = Path(uri.removeprefix("file://")) / "_versions" / f"{2**64 - 1 - version}.manifest"
    manifest.write_bytes(as_(manifest.read_bytes()))


def leave_newest(root: Path, table_id: Sequence[str], as_: Callable[[bytes], bytes]) -> Callable[[], object]:
    """Leave the newest version of ``table_id``, in the directory catalog at ``root``, as ``as_`` makes its manifest; the
    callable puts back what was written. A manifest's name counts down from the largest version, so the newest sorts first
    (`lance_docs/lance/format/table/transaction.md` § Manifest Naming Schemes, V2)."""
    location = lance.dataset(namespace_client=namespace_client(root), table_id=list(table_id)).uri.removeprefix("file://")
    newest = min((Path(location) / "_versions").glob("*.manifest"))
    written = newest.read_bytes()
    newest.write_bytes(as_(written))
    return lambda: newest.write_bytes(written)
