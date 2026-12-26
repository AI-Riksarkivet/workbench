"""Every blob a service reads is opened here, and an external one only where its source is declared to read media.

A blob v2 cell holds its bytes in its table, or names an object outside it (`lance_docs/lance/format/table/blob.md` §
External Resolution): an absolute URI, or a path under a storage base the table's manifest registers. Lance follows that
name through its object-store registry with the dataset's storage options, wherever it points. Measured 2026-11-29 on
pylance 13.0.0, through a ``tables`` source's :class:`~workbench.lancekit.confined.ConfinedNamespace`: a row naming
``file://`` anywhere on the reader's disk, a ``..`` the writer normalised away, a registered base outside the table, and
an ``s3://`` bucket the source never named (asked on the process's own identity) were each followed; the namespace sees
a table's location, never what its rows name. Python's pylance offers no session policy that refuses them (Rust's
``UnregisteredExternalBlobPolicy``), so whoever writes a table could serve the viewer's files through a signed link.

So :func:`open_blob` reads the cell's descriptor first (no payload byte) and, for an external one, resolves where it
lies, applies the first of the source's declared ``media`` rewrites whose prefix it lies under, and reads it only when
the result lies under a location the source declares (:func:`workbench.sources.media_locations`), under the table itself
or under a storage base the table registers, which its open has already held to the same locations
(:func:`workbench.sources.require_bases_declared`); anything else is refused before a byte is read
(:class:`~workbench.lancekit.confined.OutsideDeclaredMedia`, 403). A local file a row names, as written or rewritten, is
read here and never through Lance: it is opened from the top declared root it lies under, one component at a time with
no link below that root followed (`workbench.lancekit.walk`), as a regular file only, so a link on the way to a file a
row names reads nothing. Its window is the one the descriptor records, checked against the file's own length. An object
in a store is read by Lance, on the source's storage options. A file that is not there is a 404 naming where it was
looked for (:class:`MediaFileMissing`); one that is there and cannot be read is a 422 (:class:`MediaFileUnreadable`).

WHAT THIS DOES NOT HOLD. A blob stored in its table (Inline, Packed, Dedicated) is read by Lance from the table's own
files, as is every row: Lance opens the table's manifest, data files and blob sidecars as the filesystem gives them,
links included, inside the table and inside a base its open admitted. A writer with file access to a local source's
storage is therefore trusted not to plant links there; that is the operator's to grant (`docs/DEPLOY.md`).
"""

from __future__ import annotations

import errno
import io
import os
import stat
from http import HTTPStatus
from typing import TYPE_CHECKING, Final, Self

from lance.blob import BlobFile
from pydantic import BaseModel, ConfigDict

from workbench.exceptions import DomainError, NotFoundError
from workbench.lancekit.blobs import EXTERNAL
from workbench.lancekit.confined import OutsideDeclaredMedia, split_location, under
from workbench.lancekit.read_summary import read_apart, scan_as_held
from workbench.lancekit.walk import Escapes, Missing, Unreadable, open_file_beneath
from workbench.sources import media_locations, require_bases_declared


if TYPE_CHECKING:
    from collections.abc import Buffer, Callable

    import lance

    from workbench.sources import MediaRewrite, NamespaceSource, SjobodSource, TablesSource


#: How Lance renders an object that is not there (pylance 13.0.0, ``lance-io`` ``object_store.rs``): ``Not found: <path>``,
#: raised by the take when it looks the length up and by the first read otherwise. A store's 404 for a missing bucket
#: is ``404 Not Found: ...`` and does not start so (`workbench.lancekit.absence`).
_LANCE_NOT_FOUND: Final = "Not found: "

#: The Managed kinds (`blob.md` § Managed Resolution), whose relative path is appended to a base. pylance 13.0.0 writes
#: and reads neither ("Unknown blob kind 4", measured 2026-11-29 on a hand-built prepared descriptor); a reader that does
#: must still meet only a canonical relative path, which the spec requires and this holds it to before Lance sees it.
MANAGED: Final = frozenset({4, 5})


def _canonical_relative(uri: str) -> bool:
    """A Managed ``blob_uri`` as the spec requires it: no ``://``, backslash, leading or trailing slash, empty, ``.`` or
    ``..`` component (`blob.md` § Managed Resolution)."""
    return bool(uri) and "://" not in uri and "\\" not in uri and all(part not in ("", ".", "..") for part in uri.split("/"))


#: The buffer an external file is read through; Lance's own blob buffer is 512 KiB (``lance.blob``).
_BUFFER_BYTES: Final = 512 * 1024


class MediaFileMissing(NotFoundError):
    """The media a row names is not where it resolves to."""

    problem_type = "about:blank#media-file-missing"


class MediaFileUnreadable(DomainError):
    """The media a row names is there and cannot be read: no permission, not a file a read can open, or shorter than
    the row records."""

    status_code = HTTPStatus.UNPROCESSABLE_ENTITY
    title = "Unprocessable Content"
    problem_type = "about:blank#media-file-unreadable"


class _Place(BaseModel):
    """A location split as :func:`~workbench.lancekit.confined.split_location` splits it: its scheme and authority, and its
    percent-decoded, normalised path, which is what Lance reads."""

    model_config = ConfigDict(frozen=True)

    where: str
    path: str

    @classmethod
    def of(cls, location: str) -> Self:
        where, path = split_location(location)
        return cls(where=where, path=path)

    def under_any(self, locations: list[str]) -> bool:
        return any(self.where == root.where and under(self.path, root.path) for root in map(_Place.of, locations))

    @property
    def shown(self) -> str:
        """As a person reads it: a local file by its path, anything else by its URI."""
        return self.path if self.where == "file://" else f"{self.where}{self.path}"

    def missing(self) -> MediaFileMissing:
        return MediaFileMissing(f"this item's media file is not at {self.shown}")

    def unreadable(self, why: str) -> MediaFileUnreadable:
        return MediaFileUnreadable(f"this item's media file at {self.shown} cannot be read: {why}")


class _Descriptor(BaseModel):
    """A blob v2 cell's descriptor (`blob.md` § Data File Schema); a legacy blob column's carries no ``kind``."""

    kind: int | None = None
    position: int = 0
    size: int = 0
    blob_id: int = 0
    blob_uri: str = ""


class _Window(io.RawIOBase):
    """``length`` bytes of an open local file from ``start``, read by position, so a seek costs no system call."""

    def __init__(self, fd: int, start: int, length: int) -> None:
        super().__init__()
        self._fd, self._start, self.length, self._at = fd, start, length, 0

    def readable(self) -> bool:
        return True

    def seekable(self) -> bool:
        return True

    def readinto(self, buffer: Buffer) -> int:
        view = memoryview(buffer).cast("B")
        data = self.pread(self._at, len(view))
        view[: len(data)] = data
        self._at += len(data)
        return len(data)

    def pread(self, offset: int, length: int) -> bytes:
        """At most ``length`` bytes from ``offset`` in the window, which is fixed at open: a file that shrank since is an
        error, never fewer bytes than the window holds, so a response that declared the window's length is cut off
        (the client sees a truncated body) rather than padded or left waiting.

        Raises:
            OSError: The file ends before the window does.
        """
        if offset >= self.length or length <= 0:
            return b""
        wanted = min(length, self.length - offset)
        data = os.pread(self._fd, wanted, self._start + offset)
        if len(data) < wanted:
            raise OSError(errno.EIO, f"the media file ends {wanted - len(data)} bytes before the window opened on it")
        return data

    def seek(self, offset: int, whence: int = io.SEEK_SET) -> int:
        base = {io.SEEK_SET: 0, io.SEEK_CUR: self._at, io.SEEK_END: self.length}[whence]
        if base + offset < 0:
            raise ValueError(f"a seek to {base + offset} is before the start of the media")
        self._at = base + offset
        return self._at

    def tell(self) -> int:
        return self._at

    def close(self) -> None:
        if not self.closed:
            os.close(self._fd)
        super().close()


class ExternalMediaFile(io.BufferedReader):
    """A local external blob, read from its file (as written or rewritten), with :class:`lance.blob.BlobFile`'s
    ``size`` and ``read_range`` beside the file interface. ``seen`` tells the bytes it was opened on from any others: the
    file's inode, its length and when it was last written, and which of its bytes they are."""

    def __init__(self, window: _Window, seen: str) -> None:
        super().__init__(window, buffer_size=_BUFFER_BYTES)
        self._window = window
        self.seen: Final = seen

    @classmethod
    def open(cls, place: _Place, *, roots: list[str], refused: Callable[[str], OutsideDeclaredMedia], position: int, size: int) -> Self:
        """The regular file at ``place``, opened from the top root of ``roots`` it lies under with no link below that root
        followed (`workbench.lancekit.walk`), as the window the descriptor records (`blob.md` § External Resolution):
        ``size`` bytes from ``position``, and for size 0 the object's whole length from ``position``. A writer stores
        position 0 and size 0 for a whole file, which reads all of it; a range reaching past the file's end, the size-0
        one from a position past 0 included, is a truncated payload, which the spec has a read fail.

        Raises:
            OutsideDeclaredMedia: A link or a non-directory is on the way, or it is not a regular file.
            MediaFileMissing: Nothing is there.
            MediaFileUnreadable: It cannot be opened (no permission, a socket), or is shorter than its row records.
        """
        try:
            fd = open_file_beneath(place.path, roots)
        except Escapes as exc:
            raise refused(f"{place.shown} is reached through a link, or lies beneath no location it declares") from exc
        except Missing as exc:
            raise place.missing() from exc
        except Unreadable as exc:
            raise place.unreadable(str(exc)) from exc
        try:
            found = os.fstat(fd)
            if not stat.S_ISREG(found.st_mode):
                raise refused(f"{place.shown} is not a regular file")
            length = size or found.st_size
            if position + length > found.st_size:
                raise place.unreadable(f"it holds {found.st_size} bytes, short of the {position + length} its row records")
        except BaseException:
            os.close(fd)
            raise
        return cls(_Window(fd, position, length), f"{found.st_ino}-{found.st_size}-{found.st_mtime_ns}-{position}-{length}")

    def size(self) -> int:
        return self._window.length

    def read_range(self, offset: int, length: int) -> bytes:
        return self._window.pread(offset, length)


type MediaFile = BlobFile | ExternalMediaFile


class OpenedBlob(BaseModel):
    """A blob cell, opened to be read."""

    model_config = ConfigDict(arbitrary_types_allowed=True, frozen=True)

    file: BlobFile | ExternalMediaFile
    #: Whether its bytes are an object outside its table, which "can change independently of table versions"
    #: (`lance_docs/lance/guide/blob.md`): what was read of it once may not be what is there now.
    external: bool

    @property
    def seen(self) -> str | None:
        """What tells an external object's bytes from any others; None for one in a store, whose handle names neither a tag
        nor a time (pylance 15.0.0)."""
        return self.file.seen if isinstance(self.file, ExternalMediaFile) else None


def _descriptor(ds: lance.LanceDataset, column: str, row: int) -> _Descriptor | None:
    """The cell's blob descriptor, read without a payload byte; ``None`` for a null cell."""
    found = scan_as_held(ds, columns=[column], filter=f"_rowid = {int(row)}", limit=1, blob_handling="blobs_descriptions")
    cell = found.column(column)[0].as_py() if found.num_rows else None
    return _Descriptor.model_validate(cell) if isinstance(cell, dict) else None


def _refused(source: SjobodSource | NamespaceSource | TablesSource, why: str) -> OutsideDeclaredMedia:
    return OutsideDeclaredMedia(f"source {source.name!r} does not admit this item's media: {why}")


def _external_place(ds: lance.LanceDataset, descriptor: _Descriptor, source: SjobodSource | NamespaceSource | TablesSource) -> _Place:
    """Where an External descriptor's object lies: its absolute URI, or its path under the base it names."""
    if not descriptor.blob_id:
        if "://" not in descriptor.blob_uri and not descriptor.blob_uri.startswith("/"):
            raise _refused(source, f"its row names {descriptor.blob_uri!r}, a relative path with no storage base")
        return _Place.of(descriptor.blob_uri)
    base = ds.base_paths().get(descriptor.blob_id)
    if base is None:
        raise _refused(source, f"its row names storage base {descriptor.blob_id}, which its table does not register")
    return _Place.of(f"{str(base.path).rstrip('/')}/{descriptor.blob_uri}")


def _rewritten(place: _Place, rewrites: list[MediaRewrite]) -> _Place | None:
    """``place`` moved by the first rewrite whose prefix it lies under, or ``None`` when none matches or the one that
    matches declares where it already is."""
    for rewrite in rewrites:
        prefix = _Place.of(rewrite.prefix)
        if place.where == prefix.where and under(place.path, prefix.path):
            to = _Place.of(rewrite.location)
            if to == prefix:
                return None
            return _Place(where=to.where, path=to.path.rstrip("/") + place.path[len(prefix.path.rstrip("/")) :])
    return None


def _taken(ds: lance.LanceDataset, column: str, row: int, place: _Place | None, *, probe: bool) -> BlobFile | None:
    """Lance's handle on the cell. For an external object at ``place``, Lance's "not there" is :class:`MediaFileMissing`,
    and ``probe`` reads its first byte first, since a take whose descriptor records the length reads nothing."""

    def taken() -> BlobFile | None:
        blob = ds.take_blobs(column, ids=[row])[0]
        if blob is not None and probe:
            blob.read_range(0, 1)
        return blob

    try:
        # The open alone: its reader reads it in ranges afterwards.
        blob = read_apart("blob", ds, taken)
    except (ValueError, OSError) as exc:
        if place is not None and str(exc).startswith(_LANCE_NOT_FOUND):
            raise place.missing() from exc
        raise
    return blob


def open_blob(ds: lance.LanceDataset, column: str, row: int, source: SjobodSource | NamespaceSource | TablesSource) -> MediaFile | None:
    """The file of :func:`open_cell`, for a reader to whom it is the same wherever its bytes lie."""
    opened = open_cell(ds, column, row, source)
    return None if opened is None else opened.file


def open_cell(ds: lance.LanceDataset, column: str, row: int, source: SjobodSource | NamespaceSource | TablesSource) -> OpenedBlob | None:
    """The blob in ``column`` at stable row id ``row`` of ``ds``, a table of ``source``, as a seekable handle with
    ``size()`` and ``read_range()``; ``None`` for a null cell. Blocking: a scan for the descriptor, then the open.

    Raises:
        OutsideDeclaredBase: The table registers a storage base outside what ``source`` declares (403).
        OutsideDeclaredMedia: The cell names an object outside every location ``source`` declares (403), refused before
            any byte of it is read.
        MediaFileMissing: The object is not where it resolves to (404).
    """
    bases = require_bases_declared(ds, source, ds.uri.rstrip("/").rsplit("/", 1)[-1])
    descriptor = _descriptor(ds, column, row)
    if descriptor is None:
        return None
    if descriptor.kind in MANAGED and not _canonical_relative(descriptor.blob_uri):
        raise _refused(source, f"its row names {descriptor.blob_uri!r}, not a path within its storage base")
    if descriptor.kind != EXTERNAL:
        # A file of the table itself or of a base its manifest registers: the table's open holds the base's location to the
        # source's, and Lance reads the file there as the filesystem gives it.
        kept = _taken(ds, column, row, None, probe=False)
        return None if kept is None else OpenedBlob(file=kept, external=False)
    written = _external_place(ds, descriptor, source)
    moved = _rewritten(written, source.media)
    place = moved or written
    reach = [*media_locations(source), ds.uri, *bases]
    if not place.under_any(reach):
        raise _refused(source, f"{place.shown} lies outside the locations it declares")
    named = (
        ExternalMediaFile.open(place, roots=reach, refused=lambda why: _refused(source, why), position=descriptor.position, size=descriptor.size)
        if place.where == "file://"
        else _taken(ds, column, row, place, probe=descriptor.size > 0)
    )
    return None if named is None else OpenedBlob(file=named, external=True)


__all__ = ["ExternalMediaFile", "MediaFile", "MediaFileMissing", "MediaFileUnreadable", "OpenedBlob", "open_blob", "open_cell"]
