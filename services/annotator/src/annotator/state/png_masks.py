"""Label format 3's brush masks, base64 PNG `data:` URLs, as label format 4's run lengths: the one step of the migration to
schema revision 6 that SQL cannot take, since SQL cannot decode a PNG.

The migration Job (`annotator.state.migrate`) runs :func:`convert` in its one transaction, before it applies
`schema.sql`, wherever a mask is kept: each draft's shapes, the shapes the saves in a draft's history can undo to, and a
task's pre-annotations. Every mask kept there is then held to what format 4's doors hold a mask to
(`annotator.projects.masks.check_mask_fields`): format 3 took any text as a mask, and a pod reads a stored mask without
checking it again, so one that does not hold stops the migration, named by its row and shape, rather than being stored
for every read to fail on. `schema.sql` then names format 4 on every draft. A run over a database already moved finds
every mask holding and rewrites nothing.

A pixel is in the mask where its alpha is not zero, the rule format 3 published: no pixel a stored mask painted is
dropped. A picture with no alpha is opaque, every pixel in. The picture's own size is the mask's height and width.

Memory: the Job runs under a 512 MiB limit, and a mask may be 8192 x 8192. The rows are read through a server-side cursor
:data:`ROWS_AT_A_TIME` at a time; a picture is decoded once (Pillow holds the whole picture, 256 MiB of RGBA at that
size), and its alpha read into runs a band of :data:`BAND` columns at a time, so neither a converted copy of the picture
nor its whole alpha plane is made beside it. Measured 2026-12-10 on an 8192 x 8192 brushed RGBA PNG (557 KB), the Job's
process: a peak resident set of 442 MiB (179 MiB of it the Job's imports before a mask is read), and 463 MiB for
one of alternate rows, refused once its counts pass `MAX_MASK`.

Imported only by the migration step (`annotator.state.migrate`), so a serving pod never loads Pillow.
"""

from __future__ import annotations

import base64
import binascii
import io
from collections.abc import Callable, Iterator
from typing import Any, Final, cast

import numpy as np
import psycopg
from PIL import Image, UnidentifiedImageError
from psycopg.types.json import Jsonb

from annotator.projects.masks import MAX_MASK_SIDE, check_mask_fields, encode_counts
from annotator.text import MAX_MASK


#: How label format 3 held a mask.
PNG_URL: Final = "data:image/png;base64,"

#: How many rows the server-side cursor hands over at a time: one, since a draft may be 8 MiB and its shapes several times
#: that once parsed, beside a decoded picture in the Job's 512 MiB.
ROWS_AT_A_TIME: Final = 1

#: How many columns of a picture's alpha are read into runs at a time: an 8192-row band is half a MiB, and its runs at
#: most half a million.
BAND: Final = 64


class UnreadableMask(ValueError):
    """A stored mask format 4 cannot hold: the migration commits nothing, and names it."""


def run_lengths(alpha: Callable[[int, int], np.ndarray], width: int) -> Iterator[int]:
    """The run lengths of a mask ``width`` columns wide whose pixel is in where its alpha is not zero: column-major, the
    first run of pixels not in it, each given as it ends. ``alpha(start, end)`` is the alpha of columns ``start`` to
    ``end`` (rows by columns), asked for :data:`BAND` columns at a time."""
    inside = False
    run = 0
    for start in range(0, width, BAND):
        flat = alpha(start, min(start + BAND, width)).T.ravel() != 0
        if flat.size and bool(flat[0]) != inside:
            yield run
            run = 0
            inside = not inside
        edges = np.flatnonzero(flat[1:] != flat[:-1]) + 1
        lengths = np.diff(np.concatenate(([0], edges, [flat.size]))).tolist()
        run += lengths[0]
        for length in lengths[1:]:
            yield run
            run = length
            inside = not inside
    yield run


def _band(picture: Image.Image) -> Callable[[int, int], np.ndarray]:
    """A decoded picture's alpha, a band of columns at a time: its own alpha band where it has one, the one its palette or
    colour key marks, or, with neither, every pixel opaque. A band is cut from the picture before its alpha is taken, so
    no copy of the whole picture, or of its whole alpha, is made beside it."""
    opaque = "A" not in picture.getbands() and "transparency" not in picture.info

    def band(start: int, end: int) -> np.ndarray:
        if opaque:
            return np.full((picture.height, end - start), 255, np.uint8)
        tile = picture.crop((start, 0, end, picture.height))
        return np.asarray((tile if "A" in tile.getbands() else tile.convert("RGBA")).getchannel("A"))

    return band


def from_png(url: str) -> tuple[str, int, int]:
    """A label format 3 mask, its PNG `data:` URL, as label format 4's: its counts, its height and its width.

    Raises:
        UnreadableMask: The URL is not a base64 PNG, the picture does not decode, a side passes `MAX_MASK_SIDE`, or its
            counts pass `MAX_MASK`.
    """
    if not url.startswith(PNG_URL):
        raise UnreadableMask(f"a mask that is not a base64 PNG data: URL ({url[:32]!r})")
    try:
        data = base64.b64decode(url.removeprefix(PNG_URL), validate=True)
        with Image.open(io.BytesIO(data), formats=["PNG"]) as picture:
            # Read from the header, before a pixel is decoded: a picture past the bound is refused unread.
            width, height = picture.size
            if not (1 <= width <= MAX_MASK_SIDE and 1 <= height <= MAX_MASK_SIDE):
                raise UnreadableMask(f"a mask {width} x {height} pixels, and a mask's side is 1 to {MAX_MASK_SIDE}")
            picture.load()
            try:
                counts = encode_counts(run_lengths(_band(picture), width), limit=MAX_MASK)
            except ValueError as exc:
                raise UnreadableMask(f"a mask whose run lengths pass the {MAX_MASK} bytes a mask may take") from exc
    except (binascii.Error, UnidentifiedImageError, OSError, ValueError) as exc:
        if isinstance(exc, UnreadableMask):
            raise
        raise UnreadableMask(f"a mask whose PNG does not decode ({exc})") from exc
    return counts, height, width


def _moved(shapes: Any, where: str) -> list[Any] | None:  # noqa: ANN401 - a JSON array as the database holds it
    """``shapes`` with every PNG mask as run lengths, or None when none was a picture.

    Raises:
        UnreadableMask: A mask is a picture this step cannot read, or not one format 4 holds, named by ``where`` and its
            shape's id.
    """
    if not isinstance(shapes, list):
        return None
    moved = False
    out: list[Any] = []
    for shape in shapes:
        if not isinstance(shape, dict):
            out.append(shape)
            continue
        mask = shape.get("mask")
        try:
            if isinstance(mask, str) and mask.startswith("data:"):
                counts, height, width = from_png(mask)
                shape = {**shape, "mask": counts, "mask_height": height, "mask_width": width}
                moved = True
            held, height, width = shape.get("mask"), shape.get("mask_height"), shape.get("mask_width")
            if held is not None and not isinstance(held, str):
                raise UnreadableMask(f"a mask that is not text ({type(held).__name__})")
            for side in (height, width):
                if side is not None and (isinstance(side, bool) or not isinstance(side, int)):
                    raise UnreadableMask(f"a mask's side that is not a whole number ({side!r})")
            check_mask_fields(held, cast("int | None", height), cast("int | None", width))
        except ValueError as exc:
            raise UnreadableMask(f"{where}, shape {shape.get('shape_id')!r}: {exc}") from exc
        out.append(shape)
    return out if moved else None


#: Where a mask is kept: the table, its key, the key of its shapes in the column, and the column.
_KEPT: Final = (
    ("drafts", "task_id", "shapes", "document"),
    ("draft_history", "task_id, revision", "restore", "undo"),
    ("tasks", "task_id", "prediction", "document"),
)


def _holding(shapes: str) -> str:
    """The JSON path filter of a row whose ``shapes`` hold a mask, or a mask's size."""
    return f'$.{shapes}[*] ? ((@.mask.type() == "string" && @.mask != "") || exists(@.mask_height) || exists(@.mask_width))'


def convert(conn: psycopg.Connection[Any]) -> int:
    """Store every PNG mask the database keeps as run lengths, and hold every mask kept to format 4, in the caller's
    transaction; how many rows changed.

    Raises:
        UnreadableMask: A mask is not a PNG picture this step reads, or not one format 4 holds, named by its row and shape;
            the caller rolls back.
    """
    changed = 0
    for table, key, shapes, column in _KEPT:
        if conn.execute("SELECT to_regclass(%s)", (table,)).fetchone() == (None,):
            continue
        keys = [k.strip() for k in key.split(",")]
        with conn.cursor(name=f"masks_of_{table}") as rows:
            rows.itersize = ROWS_AT_A_TIME
            rows.execute(
                f"SELECT {key}, {column} -> %s FROM {table} WHERE jsonb_path_exists({column}, %s::jsonpath) ORDER BY {key}",  # noqa: S608 - names from _KEPT
                (shapes, _holding(shapes)),
            )
            for row in rows:
                ids, held = row[: len(keys)], row[len(keys)]
                moved = _moved(held, f"{table} {dict(zip(keys, ids, strict=True))}")
                if moved is None:
                    continue
                where = " AND ".join(f"{k} = %s" for k in keys)
                conn.execute(
                    f"UPDATE {table} SET {column} = jsonb_set({column}, %s, %s) WHERE {where}",  # noqa: S608 - names from _KEPT
                    ([shapes], Jsonb(moved), *ids),
                )
                changed += 1
    return changed


__all__ = ["UnreadableMask", "convert", "from_png", "run_lengths"]
