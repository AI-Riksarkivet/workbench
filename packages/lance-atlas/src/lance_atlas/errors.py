"""What the library refuses, each its own class so an app can answer it in its own way."""

from __future__ import annotations


class AtlasError(Exception):
    """Anything this library refuses."""


class SpaceError(AtlasError, ValueError):
    """The space names a column the table does not hold, or one that cannot be what the space says it is."""


class RangeError(AtlasError, ValueError):
    """A row range no chunk has."""


class GoneError(AtlasError, LookupError):
    """What was asked for is no longer the table's: a chunk whose rows changed, or a version cleaned up. The page reads the
    manifest again."""
