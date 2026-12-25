"""The picture a search is made with, read in a process of its own: ``python -m search.services.encoders.picture``.

`search.services.encoders.image` starts one per picture, with the address space it may map and its seconds, and hands it the
file on stdin. It answers the centred square of the picture as a person sees it, as a JPEG, or ends with :data:`REFUSED` and
says why there is none.

What a picture takes to read is not told by its pixels. A progressive JPEG holds two bytes a sample of the whole picture
however small it is decoded, and is decoded once for each of its scans: one of 2.1 MB held 1,030 MiB, and one of 2.3 MB took
35 s (Pillow 13.0.0, 2026-12-24). So the bounds are the process's own (`workbench.child_process.confine`), set before Pillow
is loaded, and a picture that needs more, or that crashes a decoder, fails alone.
"""

from __future__ import annotations

import io
import sys
from typing import TYPE_CHECKING, Final

from workbench.child_process import confine


if TYPE_CHECKING:
    from PIL import Image


#: The exit status of a process that answers why there is no picture, in words a person reads.
REFUSED: Final = 3
#: Why a picture that needs more than the process may hold is not searched with.
TOO_LARGE: Final = "the picture has too many pixels to search with: make it smaller and try again"

#: The side, in pixels, of the centred square an image is cut to. A dataset's image vectors must be made from the same cut
#: (`docs/DEPLOY.md`): the whole picture gives another vector (its cosine to its own cut was 0.93 for a 1000 by 700 picture
#: and 0.88 for a 3000 by 4200 one, vLLM 0.35.0, 2026-12-22).
_SIDE: Final = 392
_QUALITY: Final = 88

#: The kinds of picture that are read, each by a decoder inside Pillow (its reader of EPS runs Ghostscript).
_KINDS: Final = ("JPEG", "PNG", "WEBP", "AVIF", "GIF", "BMP", "TIFF")


class _Refused(Exception):
    """Why the file is not searched with."""


def _read(encoded: bytes) -> bytes:
    from PIL import Image

    opened = False
    failed: Exception | None = None
    for smaller in (False, True):
        try:
            with Image.open(io.BytesIO(encoded), formats=_KINDS) as image:
                opened = True
                # A JPEG can be decoded at a half, a quarter or an eighth of its size.
                if smaller and image.draft(None, (_SIDE, _SIDE)) is None:
                    break
                sink = io.BytesIO()
                _square(image).save(sink, format="JPEG", quality=_QUALITY)
                return sink.getvalue()
        except _Refused:
            raise
        except Image.DecompressionBombError as exc:
            raise _Refused(TOO_LARGE) from exc
        except Exception as exc:  # Pillow raises whatever the decoder of the file's own kind meets.
            failed = failed or exc
    if isinstance(failed, MemoryError):
        raise _Refused(TOO_LARGE) from failed
    if opened:
        # A decoder that runs out of memory may say only that it could not go on.
        raise _Refused("the picture could not be read: it is damaged, or it needs more memory than a search may use. Try a smaller copy of it") from failed
    raise _Refused("the file is not a picture that can be read: use a JPEG, PNG, WebP, AVIF, GIF, BMP or TIFF") from failed


def _square(image: Image.Image) -> Image.Image:
    """The centred square, turned the way its camera was held, with white behind what is see-through."""
    from PIL import Image, ImageOps

    if image.mode in ("I", "F"):
        raise _Refused("the picture's pixels are 32-bit numbers, which name no brightness: save it with 8 or 16 bits")
    colours = "RGBA" if image.has_transparency_data else "L" if image.mode == "L" else "RGB"
    if image.mode.startswith("I;16"):
        image = image.point(lambda value: value / 256).convert("L")
    elif image.mode != colours:
        image = image.convert(colours)
    side = min(image.size)
    left, top = (image.width - side) // 2, (image.height - side) // 2
    square = image.resize((_SIDE, _SIDE), Image.Resampling.LANCZOS, box=(left, top, left + side, top + side))
    if square.mode == "RGBA":
        square = Image.alpha_composite(Image.new("RGBA", square.size, "white"), square).convert("RGB")
    return ImageOps.exif_transpose(square)


def main() -> None:
    address_bytes, seconds = int(sys.argv[1]), float(sys.argv[2])
    confine(seconds, address_bytes=address_bytes)
    encoded = sys.stdin.buffer.read()
    status = 0
    try:
        answer = _read(encoded)
    except _Refused as exc:
        status, answer = REFUSED, str(exc).encode()
    sys.stdout.buffer.write(answer)
    sys.stdout.buffer.flush()
    sys.exit(status)


if __name__ == "__main__":
    main()
