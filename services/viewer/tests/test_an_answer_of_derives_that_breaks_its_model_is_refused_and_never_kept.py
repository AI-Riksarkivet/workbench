"""What `derive` answers is validated whole before the viewer keeps or serves any of it.

The viewer keeps a document's waveform and its spectrogram per document version, so an answer it admitted wrongly would be served to
everyone until the document changed. Driven through the real viewer on its own socket over a documents table on the
``dir`` catalog, beside a stand-in `derive` whose answer the test sets: each answer that breaks one rule of
`workbench.derived_media.Peaks` (levels that are not three bytes a bucket, sound claimed where there is none, a scale
with no floor, more decoded than there is, buckets that are not the ones the decoded samples fill) gives the person a
502 naming the rule, and nothing of it is kept: the same request, once the stand-in answers a waveform, is served it.
A spectrogram whose cells are not its coarse levels is refused and never kept the same way, and so is a finer tile that
is not the one asked for, whose cells are not its columns, or that holds fewer columns than its stretch and names no
bound that cut it. A tile's door refuses a level or tile no spectrogram can have before anything is asked (422), and one
this spectrogram does not have once its plan is read (404); and a finer tile kept already is answered from the answers,
with no build of the coarse levels it was cut against.
"""

from __future__ import annotations

import base64
import io
import json
import wave
from collections.abc import Generator, Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any

import httpx
import pyarrow as pa
import pytest
from fastapi import FastAPI, Response
from lance import blob_array, blob_field

from tests.arrow_answer import read_table
from tests.loopback import listening, served
from tests.media_catalog import lakehouse_dir, write_table
from tests.openbao import WorkbenchStore
from viewer.core.config import ViewerSettings, get_viewer_settings
from viewer.main import create_viewer_app
from workbench.derived_media import SpectrogramAsked


#: What the page asks of the one recording the dataset holds, a second of a tone.
_TONE = "/api/datasets/lake~wh$sound/documents/{}?key=tone"


def _levels(buckets: int) -> str:
    return base64.b64encode(bytes(3 * buckets)).decode()


#: A second of sound at 8 kHz in buckets of 8 samples: what `derive` answers for the recording below.
_GOOD: dict[str, Any] = {
    "duration": 1.0,
    "decoded": 1.0,
    "sample_rate": 8_000,
    "samples_per_bucket": 8,
    "audio": True,
    "floor_db": -60.0,
    "levels": _levels(1_000),
    "cut": None,
}


def _cells(columns: int) -> str:
    return base64.b64encode(bytes(96 * columns)).decode()


#: The same second as a spectrogram: 100 base columns of 80 samples, one level, coarse.
_GOOD_SPECTROGRAM: dict[str, Any] = {
    "duration": 1.0,
    "decoded": 1.0,
    "sample_rate": 8_000,
    "samples_per_column": 80,
    "window": 320,
    "bands": 96,
    "low_hz": 0.0,
    "high_hz": 4_000.0,
    "floor_db": -100.0,
    "columns": 100,
    "levels": 1,
    "coarse_level": 0,
    "audio": True,
    "cells": _cells(100),
    "cut": None,
}
#: The same second built coarse at level 1 (50 columns), so its base level is built a tile at a time.
_FINER: dict[str, Any] = {**_GOOD_SPECTROGRAM, "levels": 2, "coarse_level": 1, "cells": _cells(50)}
#: Tile 0 of its base level: all 100 columns.
_GOOD_TILE: dict[str, Any] = {"level": 0, "tile": 0, "columns": 100, "bands": 96, "cells": _cells(100), "cut": None}
#: Four hours at 100 columns a second built coarse at level 7 (11,250 columns): the levels kept are 1.9 MB of cells,
#: more than a viewer whose answers hold 1 MiB keeps, while a base tile (0.39 MB) is kept.
_LONG: dict[str, Any] = {
    **_GOOD_SPECTROGRAM,
    "duration": 14_400.0,
    "decoded": 14_400.0,
    "columns": 1_440_000,
    "levels": 10,
    "coarse_level": 7,
    "cells": _cells(11_250 + 5_625 + 2_813),
}


class _StandIn:
    """`derive`'s doors, answering what the test last set."""

    def __init__(self) -> None:
        self.answer: dict[str, Any] = _GOOD
        self.spectrogram: dict[str, Any] = _GOOD_SPECTROGRAM
        self.tile: dict[str, Any] = _GOOD_TILE
        #: What each ask of the spectrogram door asked for: ``None`` the coarse levels, else ``(level, tile)``.
        self.asked: list[tuple[int, int] | None] = []
        self.app = FastAPI(title="derive stand-in")
        self.app.post("/api/v1/peaks")(self._peaks)
        self.app.post("/api/v1/spectrogram")(self._spectrogram)

    def _peaks(self) -> Response:
        # Python's own JSON writes a float that is no number as ``NaN``, which a careless decoder would send.
        return Response(json.dumps(self.answer), media_type="application/json")

    def _spectrogram(self, asked: SpectrogramAsked) -> Response:
        picked = None if asked.level is None or asked.tile is None else (asked.level, asked.tile)
        self.asked.append(picked)
        return Response(json.dumps(self.spectrogram if picked is None else self.tile), media_type="application/json")


def _wav() -> bytes:
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as out:
        out.setnchannels(1)
        out.setsampwidth(2)
        out.setframerate(8_000)
        out.writeframes(bytes(16_000))
    return buffer.getvalue()


@contextmanager
def _asked(tmp_path: Path, secret_store: WorkbenchStore, **settings_given: object) -> Generator[tuple[httpx.Client, _StandIn]]:
    catalog = tmp_path / "catalog"
    schema = pa.schema([pa.field("doc_id", pa.string()), blob_field("media"), pa.field("mime", pa.string())])
    docs = pa.table({"doc_id": ["tone"], "media": blob_array([_wav()]), "mime": ["audio/wav"]}, schema=schema)
    descriptor = {"identity": {"key_fields": ["doc_id"]}, "document": {"table": "docs", "media_blob": "media", "kind": "audio", "mime": "mime"}}
    write_table(catalog, ["wh", "sound", "docs"], docs, descriptor=descriptor)
    stand_in = _StandIn()
    with listening() as derive_socket, served(stand_in.app, derive_socket) as derive_url:
        settings = ViewerSettings.model_validate({**lakehouse_dir(catalog), **secret_store.viewer(tmp_path), "VIEWER_DERIVE_URL": derive_url, **settings_given})
        viewer = create_viewer_app(settings)
        viewer.dependency_overrides[get_viewer_settings] = lambda: settings
        with (
            listening() as viewer_socket,
            served(viewer, viewer_socket) as viewer_url,
            httpx.Client(base_url=viewer_url, timeout=60) as client,
        ):
            yield client, stand_in


@pytest.fixture
def asked(tmp_path: Path, secret_store: WorkbenchStore) -> Iterator[tuple[httpx.Client, _StandIn]]:
    with _asked(tmp_path, secret_store) as pair:
        yield pair


@pytest.mark.parametrize(
    ("broken", "rule"),
    [
        pytest.param({"levels": base64.b64encode(bytes(2_999)).decode()}, "levels is three bytes a bucket", id="levels-not-three-a-bucket"),
        pytest.param({"audio": False}, "a waveform with no sound has no levels", id="no-sound-yet-levels"),
        pytest.param({"floor_db": 0.0}, "floor_db: Input should be less than 0", id="a-scale-with-no-floor"),
        pytest.param({"floor_db": float("nan")}, "floor_db: Input should be a finite number", id="a-floor-that-is-no-number"),
        pytest.param({"decoded": 2.0, "levels": _levels(2_000)}, "decoded is longer than duration", id="more-decoded-than-there-is"),
        pytest.param({"levels": _levels(999)}, "levels does not hold the buckets its decoded samples fill", id="a-bucket-missing"),
        pytest.param({"samples_per_bucket": 80}, "levels does not hold the buckets its decoded samples fill", id="buckets-of-another-size"),
    ],
)
def test_an_answer_that_breaks_a_rule_is_a_502_naming_it_and_the_next_good_answer_is_served(
    asked: tuple[httpx.Client, _StandIn], broken: dict[str, Any], rule: str
) -> None:
    client, stand_in = asked
    stand_in.answer = {**_GOOD, **broken}

    refused = client.get(_TONE.format("peaks"))

    assert (refused.status_code, rule in refused.json()["detail"]) == (502, True), refused.text
    assert refused.json()["detail"].startswith("derive answered something that is not a waveform: ")

    stand_in.answer = _GOOD
    [served_now] = read_table(client.get(_TONE.format("peaks"))).to_pylist()
    assert (served_now["samples_per_bucket"], len(served_now["levels"])) == (8, 3_000)


def test_a_spectrogram_whose_cells_are_not_its_coarse_levels_is_a_502_naming_it_and_the_next_good_answer_is_served(
    asked: tuple[httpx.Client, _StandIn],
) -> None:
    client, stand_in = asked
    stand_in.spectrogram = {**_GOOD_SPECTROGRAM, "cells": base64.b64encode(bytes(96 * 99)).decode()}

    refused = client.get(_TONE.format("spectrogram"))

    assert (refused.status_code, refused.json()["detail"]) == (
        502,
        "derive answered something that is not a spectrogram: Value error, cells do not hold its coarse levels",
    )
    stand_in.spectrogram = _GOOD_SPECTROGRAM
    [tile] = read_table(client.get(_TONE.format("spectrogram/0/0"))).to_pylist()
    assert (tile["columns"], len(tile["cells"])) == (100, 9_600)


@pytest.mark.parametrize(
    ("broken", "detail"),
    [
        pytest.param({"tile": 1}, "derive answered tile 1 of level 0 for tile 0 of level 0", id="another-tile"),
        pytest.param(
            {"cells": _cells(99)},
            "derive answered something that is not a spectrogram tile: Value error, cells are not 96 bytes a column",
            id="cells-not-its-columns",
        ),
        pytest.param(
            {"columns": 90, "cells": _cells(90)},
            "derive answered 90 columns for tile 0 of level 0, whose stretch holds 100, and named no bound that cut it",
            id="columns-missing-and-no-cut",
        ),
    ],
)
def test_a_finer_tile_that_is_not_the_one_asked_for_is_a_502_naming_why_and_the_next_good_tile_is_served(
    asked: tuple[httpx.Client, _StandIn], broken: dict[str, Any], detail: str
) -> None:
    client, stand_in = asked
    stand_in.spectrogram, stand_in.tile = _FINER, {**_GOOD_TILE, **broken}

    refused = client.get(_TONE.format("spectrogram/0/0"))

    assert refused.status_code == 502
    assert refused.json()["detail"] == detail
    stand_in.tile = _GOOD_TILE
    [tile] = read_table(client.get(_TONE.format("spectrogram/0/0"))).to_pylist()
    assert (tile["columns"], len(tile["cells"]), stand_in.asked) == (100, 9_600, [None, (0, 0), (0, 0)])


def test_a_finer_tile_cut_short_by_a_bound_it_names_is_served_as_cut(asked: tuple[httpx.Client, _StandIn]) -> None:
    client, stand_in = asked
    stand_in.spectrogram, stand_in.tile = _FINER, {**_GOOD_TILE, "columns": 40, "cells": _cells(40), "cut": "time"}

    [tile] = read_table(client.get(_TONE.format("spectrogram/0/0"))).to_pylist()

    assert (tile["columns"], tile["cut"]) == (40, "time")


@pytest.mark.parametrize(
    ("path", "status"),
    [
        pytest.param("24/0", 422, id="a-level-no-spectrogram-has"),
        pytest.param("0/-1", 422, id="a-tile-before-the-first"),
        pytest.param(f"0/{2**31 + 1}", 422, id="a-tile-past-any-recording"),
        pytest.param("0/1", 404, id="a-tile-past-its-end"),
        pytest.param("2/0", 404, id="a-level-it-does-not-have"),
    ],
)
def test_a_tile_no_spectrogram_has_is_refused_before_derive_is_asked_and_one_this_one_lacks_after_its_plan(
    asked: tuple[httpx.Client, _StandIn], path: str, status: int
) -> None:
    client, stand_in = asked
    stand_in.spectrogram = _FINER

    answer = client.get(_TONE.format(f"spectrogram/{path}"))

    assert (answer.status_code, stand_in.asked) == (status, [None] if status == 404 else [])


def test_a_finer_tile_kept_is_answered_without_building_the_coarse_levels_again(tmp_path: Path, secret_store: WorkbenchStore) -> None:
    with _asked(tmp_path, secret_store, WORKBENCH_ANSWER_BYTES=1024 * 1024) as (client, stand_in):
        stand_in.spectrogram, stand_in.tile = _LONG, {**_GOOD_TILE, "columns": 4_096, "cells": _cells(4_096)}

        first = client.get(_TONE.format("spectrogram/0/0"))
        again = client.get(_TONE.format("spectrogram/0/0"))

    assert (first.status_code, again.status_code, again.content == first.content) == (200, 200, True)
    # The coarse levels are more than the answers keep, so they are built for the first ask alone.
    assert stand_in.asked == [None, (0, 0)]
