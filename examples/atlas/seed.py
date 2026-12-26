"""Write a table of a million points to try the example with, and a picture for each of its documents.

    uv run python -m examples.atlas.seed /tmp/atlas

`recordings.lance` holds a row a part of a recording: its place on the map, the topic it lies in, its language, its year and
how long it lasts. `pictures.lance` holds a small PNG a recording. Every value comes from one seed, so the tables are the
same wherever they are written.
"""

from __future__ import annotations

import argparse
import io
from pathlib import Path
from typing import Final

import lance
import numpy as np
import pyarrow as pa
from PIL import Image


ROWS: Final = 1_000_000
#: The parts of one recording.
PARTS: Final = 200
TOPICS: Final = (
    "Boat building", "Bird song", "Court hearings", "Dance music", "Farm work", "Fishing", "Folk tales", "Forestry",
    "Harbour life", "Hymns", "Interviews", "Lectures", "Market days", "Mining", "Parliament", "Poetry",
    "Radio news", "Railways", "School life", "Shipping forecast", "Sport", "Street sounds", "Theatre", "Weddings",
)  # fmt: skip
LANGUAGES: Final = ("Danish", "English", "Finnish", "German", "Norwegian", "Swedish")


def recordings(rows: int) -> pa.Table:
    rng = np.random.default_rng(20261226)
    documents = -(-rows // PARTS)
    # A recording is of one topic and one language, and its parts lie about that topic's place.
    topic_of = rng.choice(len(TOPICS), documents, p=(weights := rng.dirichlet(np.full(len(TOPICS), 4.0))) / weights.sum())
    language_of = np.where(rng.random(documents) < 0.6, topic_of % len(LANGUAGES), rng.integers(0, len(LANGUAGES), documents))
    year_of = np.clip(rng.normal(1935 + 2.5 * topic_of, 9, documents), 1900, 2020).astype(np.int32)
    recording = np.repeat(np.arange(documents), PARTS)[:rows]
    topic = topic_of[recording]
    angle = topic * 2.399
    reach = 2.2 * np.sqrt(topic + 0.5)
    spread = 0.45 + 0.35 * rng.random(len(TOPICS))
    return pa.table(
        {
            "recording": pa.array([f"Recording {n:04d}" for n in range(documents)]).take(pa.array(recording)),
            "part": pa.array(np.arange(rows, dtype=np.int32) % PARTS + 1),
            "x": pa.array((np.cos(angle) * reach + rng.normal(0, 1, rows) * spread[topic]).astype(np.float32)),
            "y": pa.array((np.sin(angle) * reach + rng.normal(0, 1, rows) * spread[topic]).astype(np.float32)),
            "cluster": pa.array(topic.astype(np.int32)),
            "topic": pa.array(TOPICS).take(pa.array(topic)),
            "language": pa.array(LANGUAGES).take(pa.array(language_of[recording])),
            "year": pa.array(year_of[recording]),
            "seconds": pa.array(np.clip(rng.lognormal(3 + topic / 24, 0.5, rows), 1, 400).astype(np.float32)),
        }
    )


def pictures(documents: int) -> pa.Table:
    """A picture a recording: the shape of a sound in one colour, no two alike."""
    rng = np.random.default_rng(7)

    def one(n: int) -> bytes:
        level = np.abs(np.convolve(rng.normal(0, 1, 110), np.ones(15) / 5, mode="valid"))[:96]
        rows = np.abs(np.arange(64) - 32)[:, None]
        paper, ink = (np.array([40, 44, 58]), np.array([120 + n * 37 % 120, 130 + n * 53 % 110, 150 + n * 71 % 100]))
        drawn = np.where((rows <= 2 + level * 14)[..., None], ink, paper).astype(np.uint8)
        with io.BytesIO() as out:
            Image.fromarray(drawn).save(out, "PNG")
            return out.getvalue()

    return pa.table({"document": [f"Recording {n:04d}" for n in range(documents)], "picture": [one(n) for n in range(documents)]})


def write(folder: Path, rows: int = ROWS) -> None:
    folder.mkdir(parents=True, exist_ok=True)
    lance.write_dataset(recordings(rows), folder / "recordings.lance", mode="overwrite", enable_stable_row_ids=True)
    lance.write_dataset(pictures(-(-rows // PARTS)), folder / "pictures.lance", mode="overwrite")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Write a million points to try the atlas example with.")
    parser.add_argument("folder", type=Path)
    write(parser.parse_args().folder)
