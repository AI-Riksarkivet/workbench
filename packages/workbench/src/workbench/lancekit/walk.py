"""Opening a local path beneath a declared root without following a link below that root.

Whoever writes a table, or a file under a directory a source reads, may plant a link; the operator who declared the
root may not be second-guessed about how its own path is reached (a claim mounted through a link). So a path is opened
from the top root it lies under: the root itself is opened following links, and every component below it one at a time
with ``os.open(component, ..., dir_fd=parent)`` and ``O_NOFOLLOW``, so a link anywhere below the root, as a directory on
the way or as the last component, fails to open (``ELOOP``, or ``ENOTDIR`` for a directory), and nothing is resolved
after the fact.
"""

from __future__ import annotations

import errno
import os
from typing import Final

from workbench.lancekit.confined import split_location, under


#: Opening the declared root: links in its own path are the operator's and are followed. ``O_PATH`` opens a directory
#: to walk from without reading it, so a directory the process may search but not list (mode 0111) is walked, not
#: skipped (measured 2026-11-29 on Linux: ``O_RDONLY`` answers EACCES there, ``O_PATH`` opens it).
#: Linux's ``O_PATH``. Where the platform offers none, the walk refuses when it is used (`_open_beneath`), so importing
#: this module, and everything that reads a source, still works there.
_O_PATH: Final[int | None] = getattr(os, "O_PATH", None)
ROOT_FLAGS: Final = (_O_PATH or 0) | os.O_DIRECTORY | os.O_CLOEXEC
#: Every directory below it: a link there is ``ENOTDIR`` under ``O_PATH | O_DIRECTORY | O_NOFOLLOW`` (measured the same
#: day), never followed.
DIRECTORY_FLAGS: Final = (_O_PATH or 0) | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
#: The file itself: never a link, and never blocking on a FIFO with no writer.
FILE_FLAGS: Final = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC


class Escapes(Exception):
    """The path lies under no root, names a ``.``, ``..`` or empty component, or meets a link or a non-directory on the
    way: it does not lie beneath a declared root."""


class Missing(Exception):
    """Nothing is at the path."""


class Unreadable(Exception):
    """Something is at the path that cannot be opened for reading (no permission, a socket, a store fault)."""


def top_roots(locations: list[str]) -> list[str]:
    """The local ``locations``' paths (normalised) that lie under no other of them: a location under another adds no
    trust, since it is reached by walking down from the one above it."""
    paths = sorted({split_location(location)[1] for location in locations if split_location(location)[0] == "file://"})
    return [path for path in paths if not any(other != path and under(path, other) for other in paths)]


def _components(path: str, root: str) -> list[str]:
    rest = path[len(root.rstrip("/")) :].split("/")[1:]
    if not rest or any(component in ("", ".", "..") for component in rest):
        raise Escapes(f"{path} names no file beneath {root}")
    return rest


def _opened(name: str, flags: int, parent: int | None) -> int:
    try:
        return os.open(name, flags, dir_fd=parent) if parent is not None else os.open(name, flags)
    except FileNotFoundError as exc:
        raise Missing(name) from exc
    except OSError as exc:
        if exc.errno in (errno.ELOOP, errno.ENOTDIR):
            raise Escapes(f"{name} is a link or not a directory") from exc
        raise Unreadable(os.strerror(exc.errno or 0) or str(exc)) from exc


def _open_beneath(path: str, roots: list[str], last: int) -> int:
    if _O_PATH is None:
        # Without it a directory would be opened for reading, and one the process may search but not list would hide a
        # link: refuse rather than walk with a weaker check.
        raise Unreadable("a local path is walked with O_PATH, which this platform does not offer: local sources are read on Linux")
    if "\x00" in path:
        # A percent-decoded `%00`: no kernel path holds one, and `os.open` would raise rather than answer.
        raise Escapes(f"{path!r} holds a NUL")
    root = next((root for root in top_roots(roots) if under(path, root)), None)
    if root is None:
        raise Escapes(f"{path} lies beneath no declared location")
    if path == root and last == DIRECTORY_FLAGS:
        return _opened(root, ROOT_FLAGS, None)
    *directories, name = _components(path, root)
    parent = _opened(root, ROOT_FLAGS, None)
    try:
        for directory in directories:
            child = _opened(directory, DIRECTORY_FLAGS, parent)
            os.close(parent)
            parent = child
        return _opened(name, last, parent)
    finally:
        os.close(parent)


def open_file_beneath(path: str, roots: list[str]) -> int:
    """A descriptor on the file at the normalised local ``path``, opened from the top root of ``roots`` it lies under with
    no link below that root followed (:data:`FILE_FLAGS` for the file). The caller owns it; every descriptor opened on
    the way is closed here.

    Raises:
        Escapes: As the class says.
        Missing: A component is not there.
        Unreadable: A component could not be opened for another reason.
    """
    return _open_beneath(path, roots, FILE_FLAGS)


def open_directory_beneath(path: str, roots: list[str]) -> int:
    """As :func:`open_file_beneath`, for a directory (:data:`DIRECTORY_FLAGS`; the root itself as :data:`ROOT_FLAGS`)."""
    return _open_beneath(path, roots, DIRECTORY_FLAGS)


__all__ = ["DIRECTORY_FLAGS", "FILE_FLAGS", "ROOT_FLAGS", "Escapes", "Missing", "Unreadable", "open_directory_beneath", "open_file_beneath", "top_roots"]
