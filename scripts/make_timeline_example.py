"""Make the recordings and the films of the timeline package's example, with what a time line draws under them.

    uv run python -m scripts.make_timeline_example

The sounds are made up, from one seed: a bell, gulls and a horn over the sea. Each recording is a FLAC file; its waveform
and the plan and the tiles of its spectrogram are Arrow streams, as `@workbench/timeline`'s README says their columns, made
by the functions `derive` and the viewer make a dataset's with. They are kept in git, so the example needs no server.
"""

import io
import sys
from fractions import Fraction
from pathlib import Path

import av
import numpy as np
import pyarrow as pa

from derive.peaks import peaks_of
from derive.spectrogram import coarse_of
from viewer.services.spectrogram import coarse_tile, kept_coarse, plan_table
from viewer.services.waveform import peaks_table
from workbench.derived_media import TILE_COLUMNS


PUBLIC = Path(__file__).parents[1] / "frontend" / "examples" / "timeline" / "public"
RATE = 16_000
SECONDS = 14

#: What sounds when, in seconds: the example's marks (`src/harbour.ts`) are these, in samples.
MORNING = [("bell", 1.0, 1.4), ("bell", 2.5, 1.4), ("gull", 4.6, 0.5), ("gull", 5.4, 0.5), ("gull", 6.5, 0.7), ("horn", 8.5, 2.5)]
EVENING = [("horn", 0.8, 2.0), ("gull", 4.0, 0.6), ("bell", 6.0, 1.4), ("bell", 7.5, 1.4), ("bell", 9.0, 1.4), ("horn", 11.0, 2.0)]
CROSSING = [("bell", 0.8, 1.4), ("gull", 2.6, 0.5), ("gull", 3.4, 0.5), ("bell", 4.4, 1.4)]
RETURN = [("horn", 0.4, 1.8), ("gull", 3.2, 0.6)]


def _voice(name: str, seconds: float) -> np.ndarray:
    t = np.arange(int(seconds * RATE)) / RATE
    ends = np.minimum(1.0, np.minimum(t, seconds - t) / 0.02)
    if name == "bell":
        partials = [(620, 1.0, 2.2), (1240, 0.6, 3.5), (1860, 0.45, 5.0), (3350, 0.3, 8.0)]
        return 0.35 * ends * sum(a * np.exp(-d * t) * np.sin(2 * np.pi * f * t) for f, a, d in partials)
    if name == "gull":
        pitch = 2100 + 900 * np.sin(np.pi * t / seconds) + 120 * np.sin(2 * np.pi * 18 * t)
        turn = 2 * np.pi * np.cumsum(pitch) / RATE
        return 0.22 * ends * np.sin(np.pi * t / seconds) * (np.sin(turn) + 0.4 * np.sin(2 * turn))
    return 0.16 * ends * sum(np.sin(2 * np.pi * 140 * n * t) / n for n in range(1, 9))


def _sound(played: list[tuple[str, float, float]], seed: int) -> np.ndarray:
    rng = np.random.default_rng(seed)
    noise = np.convolve(rng.normal(size=SECONDS * RATE), np.ones(24) / 24, mode="same")
    swell = 1 + 0.6 * np.sin(2 * np.pi * np.arange(noise.size) / RATE / 5)
    out = 0.05 * noise * swell
    for name, start, seconds in played:
        voice = _voice(name, seconds)
        at = int(start * RATE)
        out[at : at + voice.size] += voice
    return (np.clip(out, -1, 1) * 32767).astype(np.int16)


def _flac(samples: np.ndarray) -> bytes:
    held = io.BytesIO()
    with av.open(held, "w", format="flac") as container:
        stream = container.add_stream("flac", rate=RATE)
        stream.layout = "mono"
        for at in range(0, samples.size, 4096):
            frame = av.AudioFrame.from_ndarray(samples[None, at : at + 4096], format="s16", layout="mono")
            frame.sample_rate, frame.pts, frame.time_base = RATE, at, Fraction(1, RATE)
            container.mux(stream.encode(frame))
        container.mux(stream.encode(None))
    return held.getvalue()


def _film(played: list[tuple[str, float, float]], seed: int, *, back: bool) -> bytes:
    """Six seconds of a boat crossing the harbour, or on its way `back`, 25 frames a second."""
    held = io.BytesIO()
    width, height, fps = 640, 360, 25
    samples = _sound(played, seed)[: 6 * RATE]
    y, x = np.mgrid[0:height, 0:width]
    with av.open(held, "w", format="webm") as container:
        picture = container.add_stream("libvpx-vp9", rate=fps, options={"crf": "34", "b:v": "0"})
        picture.width, picture.height, picture.pix_fmt = width, height, "yuv420p"
        sound = container.add_stream("libopus", rate=48_000)
        sound.layout = "mono"
        for n in range(6 * fps):
            image = np.empty((height, width, 3), np.uint8)
            image[:200] = (214, 228, 240)
            image[200:] = (58, 104, 140)
            image[(y > 200) & ((y + (4 * np.sin((x + 3 * n) / 24)).astype(int)) % 28 < 2)] = (96, 144, 178)
            left = -90 + n * 5
            image[(y > 178) & (y < 214) & (x > left + (y - 178) // 2) & (x < left + 120 - (y - 178) // 2)] = (176, 48, 52)
            image[(y > 96) & (y <= 178) & (x > left + 56) & (x < left + 56 + (y - 96) * 0.7)] = (246, 244, 236)
            frame = av.VideoFrame.from_ndarray(np.ascontiguousarray(image[:, ::-1]) if back else image, format="rgb24")
            frame.pts, frame.time_base = n, Fraction(1, fps)
            container.mux(picture.encode(frame))
        container.mux(picture.encode(None))
        resampler = av.AudioResampler(format="flt", layout="mono", rate=48_000, frame_size=960)
        heard = av.AudioFrame.from_ndarray(samples[None], format="s16", layout="mono")
        heard.sample_rate, heard.pts, heard.time_base = RATE, 0, Fraction(1, RATE)
        for piece in [*resampler.resample(heard), *resampler.resample(None)]:
            container.mux(sound.encode(piece))
        container.mux(sound.encode(None))
    return held.getvalue()


def _write(name: str, table: pa.Table) -> None:
    with pa.ipc.new_stream(PUBLIC / name, table.schema) as stream:
        stream.write_table(table)


def main() -> None:
    PUBLIC.mkdir(parents=True, exist_ok=True)
    for seed, (name, played) in enumerate({"morning": MORNING, "evening": EVENING}.items()):
        flac = _flac(_sound(played, seed))
        (PUBLIC / f"{name}.flac").write_bytes(flac)
        _write(f"{name}-waveform.arrow", peaks_table(peaks_of(io.BytesIO(flac))))
        kept = kept_coarse(coarse_of(io.BytesIO(flac)))
        plan = plan_table(kept)
        _write(f"{name}-spectrogram.arrow", plan)
        [row] = plan.to_pylist()
        sys.stdout.write(f"{name}: {len(flac)} bytes, {row}\n")
        for level in range(row["coarse_level"], row["levels"]):
            columns = -(-row["columns"] // 2**level)
            for tile in range(-(-columns // TILE_COLUMNS)):
                _write(f"{name}-spectrogram-{level}-{tile}.arrow", coarse_tile(kept, level, tile))
    for name, film in {"crossing": _film(CROSSING, 2, back=False), "return": _film(RETURN, 3, back=True)}.items():
        (PUBLIC / f"{name}.webm").write_bytes(film)
        _write(f"{name}-waveform.arrow", peaks_table(peaks_of(io.BytesIO(film))))


if __name__ == "__main__":
    main()
