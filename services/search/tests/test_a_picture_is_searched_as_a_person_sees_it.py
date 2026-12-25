"""The picture a search is made with reaches the embedding server as a person sees it on their screen."""

from __future__ import annotations

import base64
import io
import re
from pathlib import Path

import numpy as np
import pytest
from PIL import Image

from search.services.encoders import image as reader
from search.services.encoders.image import image_to_data_url
from workbench.build_slots import BuildsBusy
from workbench.exceptions import ValidationError


#: A white page wider than it is tall, with a black block high on its left and a grey one low on its right, both inside
#: its centred square.
_PAGE = Image.new("L", (1000, 700), 255)
_PAGE.paste(0, (200, 50, 450, 200))
_PAGE.paste(128, (600, 500, 840, 650))


def _file(image: Image.Image, kind: str, **options: object) -> bytes:
    sink = io.BytesIO()
    image.save(sink, format=kind, **options)
    return sink.getvalue()


def _held_sideways() -> bytes:
    """As a phone stores it: the pixels as the sensor lay, and how to turn them."""
    turned = Image.Exif()
    turned[0x0112] = 6  # Orientation: turned a quarter clockwise to be shown
    return _file(_PAGE.transpose(Image.Transpose.ROTATE_90), "JPEG", exif=turned)


def _drawn_on_nothing() -> Image.Image:
    """The two blocks alone, on see-through black."""
    ink = Image.new("RGBA", _PAGE.size)
    ink.paste((0, 0, 0, 255), (200, 50, 450, 200))
    ink.paste((128, 128, 128, 255), (600, 500, 840, 650))
    return ink


@pytest.mark.parametrize(
    "file",
    [
        pytest.param(_held_sideways(), id="a-phone-held-sideways"),
        pytest.param(_file(_drawn_on_nothing(), "PNG"), id="see-through"),
        pytest.param(_file(_drawn_on_nothing().quantize(8), "PNG"), id="see-through-with-a-palette"),
        pytest.param(_file(Image.fromarray(np.asarray(_PAGE).astype(np.uint16) * 257), "TIFF"), id="sixteen-bits-of-grey"),
    ],
)
def test_a_picture_is_searched_as_a_person_sees_it(file: bytes) -> None:
    sent = base64.b64decode(image_to_data_url(file).removeprefix("data:image/jpeg;base64,"))

    seen = np.asarray(Image.open(io.BytesIO(sent)).convert("L"))
    high_left, high_right, low_left, low_right = seen[80, 120], seen[80, 330], seen[320, 60], seen[320, 310]
    assert [int(v) for v in (high_left, high_right, low_left, low_right)] == pytest.approx([0, 255, 255, 128], abs=8)


def _of_many_scans_and_pixels() -> bytes:
    """A small progressive JPEG whose header says it is 13,000 pixels a side: a reader holds two bytes a sample of all of
    them, 1 GiB, however small it is asked to decode the picture."""
    file = bytearray(_file(Image.new("RGB", (64, 64)), "JPEG", progressive=True, subsampling=0))
    size = file.index(b"\xff\xc2") + 5  # past the marker, its length and the bits of a sample
    file[size : size + 4] = (13_000).to_bytes(2, "big") * 2
    return bytes(file)


def _peak() -> int:
    """The most memory this process has held since its peak was last forgotten, in MiB."""
    return int(re.findall(r"VmHWM:\s+(\d+)", Path("/proc/self/status").read_text())[0]) // 1024


def test_a_picture_that_needs_more_than_the_pod_keeps_for_one_is_refused_and_costs_the_service_nothing() -> None:
    Path("/proc/self/clear_refs").write_text("5")  # the peak starts again from what is held now
    before = _peak()

    with pytest.raises(ValidationError, match="too many pixels"):
        image_to_data_url(_of_many_scans_and_pixels())

    assert _peak() - before < 64


def test_a_picture_that_takes_too_long_to_read_is_refused(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(reader, "_READ_SECONDS", 0.001)

    with pytest.raises(ValidationError, match="try a smaller copy"):
        image_to_data_url(_file(_PAGE, "PNG"))


def test_a_search_told_to_wait_past_its_turn_is_asked_to_come_back(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(reader, "_WAIT_SECONDS", 0.01)

    with reader._reading, pytest.raises(BuildsBusy) as busy:
        image_to_data_url(_file(_PAGE, "PNG"))

    assert busy.value.headers == {"Retry-After": "5"}
