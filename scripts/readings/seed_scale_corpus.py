#!/usr/bin/env python
"""Write the synthetic datasets the data path's scale reading is taken on (`make scale-readings`, `docs/PERFORMANCE.md`).

Each is shaped like the demo's page corpus (`scripts/seed_demo_corpus.py`) and stamped the same way, with no page
pictures: ``chunks``, a row per page (twelve words of text with a full-text index, a title, an atlas projection in
sixty clusters, a topic and a 32-dimension embedding), and ``documents``, a row per thousand pages, whose media and
thumbnail are one single-colour PNG of 8 by 8 pixels, since the descriptor's document binding names a blob column. The descriptor
declares the identity, the display, the full-text search and ONE atlas over ``chunks``, as the demo's does.

=========  ============  ===================================================
dataset    rows          fragments of ``chunks``
=========  ============  ===================================================
``m1``     1,000,000     1 (one write)
``m1f``    1,000,000     500 (a write, then 499 appends of 2,000 rows)
``m10``    10,000,000    10 (a write, then 9 appends of 1,000,000 rows)
=========  ============  ===================================================

They are written with pylance through a lance-namespace directory catalog at ``<root>/scale``, which the reading's
declaration (`scripts/readings/scale-sources.json`) names as the source ``scale``, so ``scale~m10`` is the ten-million-row
dataset. Every value comes from one seeded generator drawn in a fixed order, so a dataset is the same bytes of data on
every machine and every run. Each dataset's marker under ``<root>/.seeded.d`` names the generator's version
(:func:`version`, a digest of what it writes): a dataset whose marker names this version is left as it is; every other is
written from nothing (each table dropped and created, `seed_demo_corpus.fresh_table`), its older markers removed first,
and marked once its descriptor is stamped, so a run cut short is finished by the next and a changed generator rewrites
what it changed.

    uv run python -m scripts.readings.seed_scale_corpus <root> [m1,m1f,m10]
"""

from __future__ import annotations

import hashlib
import io
import json
import os
import sys
import time
from collections.abc import Mapping, Sequence
from pathlib import Path

import lance
import lance_namespace
import numpy as np
import pyarrow as pa
import pyarrow.compute as pc
from lance_namespace import LanceNamespace
from PIL import Image
from pydantic import BaseModel, ConfigDict, Field

from scripts.seed_demo_corpus import SEEDED_MARKERS, ensure_namespace, fresh_table, index_and_stamp, is_seeded, mark_seeded, seeding
from workbench.lancekit.descriptor import Declared


class ScaleDataset(BaseModel):
    """One synthetic dataset: how many rows its ``chunks`` table holds, and how many each write adds (the first creates
    the table, each other appends). Each write of these sizes is one fragment (counted on the written tables,
    2026-12-07: 1, 500 and 10)."""

    model_config = ConfigDict(frozen=True)

    rows: int = Field(gt=0)
    write_rows: int = Field(gt=0)


#: The datasets of the reading, by their namespace in the catalog.
DATASETS: dict[str, ScaleDataset] = {
    "m1": ScaleDataset(rows=1_000_000, write_rows=1_000_000),
    "m1f": ScaleDataset(rows=1_000_000, write_rows=2_000),
    "m10": ScaleDataset(rows=10_000_000, write_rows=1_000_000),
}
#: The source's directory under the root, as `scripts/readings/scale-sources.json` declares it.
CATALOG_DIR = "scale"
SEED = 7
ROWS_PER_DOCUMENT = 1000
DIMENSIONS = 32
CLUSTERS = 60
TOPICS = 20
VOCABULARY = 5000
WORDS_PER_ROW = 12

DESCRIPTOR = Declared.model_validate(
    {
        "identity": {"key_fields": ["doc_id", "speech_id", "chunk_id"], "doc_key": "doc_id"},
        "document": {"table": "documents", "media_blob": "image", "kind": "image", "mime": "mime", "thumbnail": "thumb", "thumbnail_mime": "thumb_mime"},
        "display": {
            "title": ["title"],
            "body": "text",
            "caption": "caption",
            "metadata": [{"field": "title", "label": "Title"}, {"field": "n_chunks", "label": "Pages"}],
        },
        "search": {"row_table": "chunks", "fts": {"table": "chunks", "column": "text"}, "filterable": ["doc_id"]},
        "atlas": [
            {
                "name": "text",
                "table": "chunks",
                "x": "atlas_x",
                "y": "atlas_y",
                "cluster": "atlas_cluster",
                "channels": [{"name": "volume", "column": "title"}, {"name": "topic", "column": "topic_l0"}],
                "topics": ["topic"],
            }
        ],
    }
)


class _Rows:
    """The rows of one dataset, drawn in order from one generator seeded with :data:`SEED`: the vocabulary, the cluster
    centres and spreads, then each batch's positions, words and embeddings. Batches must be asked for in order."""

    def __init__(self) -> None:
        self._rng = np.random.default_rng(SEED)
        letters = list("abcdefghijklmnoprstuvy")
        # The length is drawn before the letters, as the argument is evaluated first.
        self._vocabulary = pa.array(["".join(self._rng.choice(letters, size=self._rng.integers(3, 10))) for _ in range(VOCABULARY)])
        self._topics = pa.array([f"topic-{i:02d}" for i in range(TOPICS)])
        self._centres = self._rng.uniform(-40, 40, size=(CLUSTERS, 2)).astype(np.float32)
        self._spread = self._rng.uniform(0.5, 4.0, size=CLUSTERS).astype(np.float32)

    def batch(self, start: int, count: int) -> pa.Table:
        index = np.arange(start, start + count, dtype=np.int64)
        document = index // ROWS_PER_DOCUMENT
        cluster = (document * 7919 % CLUSTERS).astype(np.int32)
        xy = self._centres[cluster] + self._rng.standard_normal((count, 2)).astype(np.float32) * self._spread[cluster, None]
        words = [pc.take(self._vocabulary, pa.array(self._rng.integers(0, VOCABULARY, size=count))) for _ in range(WORDS_PER_ROW)]
        noise = self._rng.standard_normal((count, DIMENSIONS)).astype(np.float32) * 0.2
        embedding = (self._centres[cluster].repeat(DIMENSIONS // 2, axis=1) / 40 + noise).astype(np.float32)
        numbered = pc.cast(pa.array(document), pa.utf8())
        title = pc.call_function("binary_join_element_wise", [pa.array(["Volume"] * count), numbered, " "])
        return pa.table(
            {
                "doc_id": pc.call_function("binary_join_element_wise", [pa.array(["doc"] * count), numbered, "-"]),
                "speech_id": pa.array(index % ROWS_PER_DOCUMENT),
                "chunk_id": pa.array(index % ROWS_PER_DOCUMENT),
                "text": pc.call_function("binary_join_element_wise", [*words, " "]),
                "title": title,
                "caption": title,
                "atlas_x": pa.array(xy[:, 0]),
                "atlas_y": pa.array(xy[:, 1]),
                "atlas_cluster": pa.array(cluster),
                "topic_l0": pc.take(self._topics, pa.array(cluster % TOPICS)),
                "embedding": pa.FixedSizeListArray.from_arrays(pa.array(embedding.reshape(-1)), DIMENSIONS),
            }
        )


def _placeholder() -> bytes:
    out = io.BytesIO()
    Image.new("RGB", (8, 8), (90, 120, 150)).save(out, "PNG")
    return out.getvalue()


def _documents(count: int) -> pa.Table:
    schema = pa.schema(
        [
            pa.field("doc_id", pa.utf8()),
            pa.field("title", pa.utf8()),
            pa.field("n_chunks", pa.int32()),
            lance.blob_field("image"),
            pa.field("mime", pa.utf8()),
            lance.blob_field("thumb"),
            pa.field("thumb_mime", pa.utf8()),
        ]
    )
    picture = _placeholder()
    return pa.table(
        {
            "doc_id": [f"doc-{i}" for i in range(count)],
            "title": [f"Volume {i}" for i in range(count)],
            "n_chunks": [ROWS_PER_DOCUMENT] * count,
            "image": lance.blob_array([picture] * count),
            "mime": ["image/png"] * count,
            "thumb": lance.blob_array([picture] * count),
            "thumb_mime": ["image/png"] * count,
        },
        schema=schema,
    )


def write_dataset(client: LanceNamespace, namespace: list[str], dataset: ScaleDataset, storage_options: dict[str, str] | None = None) -> None:
    """Write ``dataset`` as new tables in ``namespace``: ``chunks`` in its writes, ``documents``, then the full-text index
    and the descriptor (`seed_demo_corpus.index_and_stamp`), last, so a dataset that carries its stamp is complete."""
    ensure_namespace(client, namespace)
    rows = _Rows()
    table_id = [*namespace, "chunks"]
    fresh_table(client, table_id, rows.batch(0, min(dataset.write_rows, dataset.rows)), storage_options)
    for start in range(dataset.write_rows, dataset.rows, dataset.write_rows):
        batch = rows.batch(start, min(dataset.write_rows, dataset.rows - start))
        lance.write_dataset(batch, namespace_client=client, table_id=table_id, mode="append", storage_options=storage_options)
    fresh_table(client, [*namespace, "documents"], _documents(-(-dataset.rows // ROWS_PER_DOCUMENT)), storage_options)
    index_and_stamp(client, namespace, "chunks", DESCRIPTOR, storage_options)


def version(dataset: ScaleDataset) -> str:
    """What ``dataset`` is written as, in 12 hex digits: the digest of its sizes, the generator's constants, the
    descriptor, and the values of its first rows and first document as the generator draws them, so a change to any of
    them (a constant, the order of the draws, a column) is a new version."""
    sample = {
        "dataset": dataset.model_dump(),
        "constants": [SEED, ROWS_PER_DOCUMENT, DIMENSIONS, CLUSTERS, TOPICS, VOCABULARY, WORDS_PER_ROW],
        "descriptor": DESCRIPTOR.model_dump(mode="json"),
        "rows": _Rows().batch(0, 16).to_pylist(),
        "document": _documents(1).to_pylist(),
    }
    return hashlib.sha256(json.dumps(sample, sort_keys=True, default=repr).encode()).hexdigest()[:12]


def vocabulary() -> list[str]:
    """Every word the rows' texts are drawn from."""
    return _Rows()._vocabulary.to_pylist()


def seed(markers: str, datasets: Mapping[str, ScaleDataset], properties: dict[str, str], within: Sequence[str] = ()) -> list[str]:
    """Write each of ``datasets`` with no marker of its :func:`version` under ``markers`` into the directory catalog
    ``properties`` name (its ``root``, and for an object store its ``storage.*`` options, which each table's write is
    handed too), each a namespace of its name under ``within``, then mark it there; answer the names written."""
    storage_options = {key.removeprefix("storage."): value for key, value in properties.items() if key.startswith("storage.")} or None
    client = lance_namespace.connect("dir", properties)
    written = []
    with seeding(markers):
        for name, dataset in datasets.items():
            marker = f"scale-{name}-{version(dataset)}"
            if is_seeded(markers, marker):
                print(f"scale~{name}: already written ({markers}/{SEEDED_MARKERS}/{marker})")
                continue
            for stale in Path(markers, SEEDED_MARKERS).glob(f"scale-{name}*"):
                if stale.name == f"scale-{name}" or stale.name.startswith(f"scale-{name}-"):
                    stale.unlink()
            started = time.monotonic()
            write_dataset(client, [*within, name], dataset, storage_options)
            mark_seeded(markers, marker)
            written.append(name)
            print(f"scale~{name}: {dataset.rows:,} rows written to {properties['root']} in {time.monotonic() - started:.0f} s")
    return written


def chosen(names: str) -> dict[str, ScaleDataset]:
    """The datasets ``names`` (comma-separated) names, in its order."""
    listed = names.split(",")
    if unknown := sorted(set(listed) - set(DATASETS)):
        raise SystemExit(f"no scale dataset is named {', '.join(unknown)}: the datasets are {', '.join(DATASETS)}")
    return {name: DATASETS[name] for name in listed}


def main() -> None:
    args = sys.argv[1:]
    if len(args) not in (1, 2) or args[0].startswith("-"):
        raise SystemExit("usage: seed_scale_corpus.py <root> [m1,m1f,m10]")
    root = args[0]
    seed(root, chosen(args[1] if len(args) == 2 else ",".join(DATASETS)), {"root": os.path.join(root, CATALOG_DIR)})


if __name__ == "__main__":
    main()
