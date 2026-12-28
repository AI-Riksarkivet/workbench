"""Request/response models for the atlas endpoints (``/api/atlas/*``)."""

from __future__ import annotations

from typing import Annotated

from pydantic import BaseModel, Field

from lance_atlas import SELECTED_ROWS, Distribution


class AtlasStatusResponse(BaseModel):
    """Which projection spaces are built, and whether the requested one is.

    ``spaces`` always reports every DECLARED space's built-ness (so the UI can gate its toggle);
    ``projected`` reflects the requested ``space``.

    ``space`` is a plain string — the descriptor names its own projection spaces, so a fixed enum
    here could not describe a corpus that declares any others.
    """

    projected: bool
    space: str
    spaces: dict[str, bool]


class ChunkRowIds(BaseModel):
    """A batch of stable Lance row addresses (``_rowid``) for selected points.

    The frontend reads these from /points (one per scatter point) and sends back
    exactly the selected subset — far cheaper than re-deriving rows from keys.
    """

    rowids: list[int]


class SelectedPoints(BaseModel):
    """The selected points, by the ``rowid`` each was sent with, and the whole's distribution they are counted like. Of a
    selection past what is read of one, that many of them, evenly spaced, and ``of`` how many there are."""

    rowids: list[Annotated[int, Field(ge=0, lt=2**64)]] = Field(max_length=SELECTED_ROWS)
    of: int | None = Field(default=None, ge=0)
    like: Distribution


class RowKey(BaseModel):
    """One row addressed the way a TASK carries it: its document's key, and a value for each other field an item is named
    by (`Identity.item_fields`), as text, which holds a 64-bit number whole."""

    doc_id: str
    keys: list[str] = Field(default_factory=list, max_length=16)


class ChunkKeys(BaseModel):
    """A batch of rows addressed BY KEY rather than by ``_rowid``.

    ``ChunkRowIds`` above is the cheaper address and stays the right one for anything that came
    from /points — the atlas hands back the very ids it was given. But a labelling TASK does not
    carry a ``_rowid``: it carries the descriptor key-path it was sent with, and row addresses are
    only stable for the table version they were read at, so a task minted last week cannot hold
    one. Joining the corpus row back onto a queue row therefore needs this door (#60).
    """

    keys: list[RowKey] = Field(default_factory=list)
    #: The table the items were read from, by its qualified name, as each records it at send: one the dataset's searches
    #: list, whose rows another's keys may name too. The default search's where none is named.
    table: str | None = Field(default=None, max_length=1024)
