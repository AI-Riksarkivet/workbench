#!/usr/bin/env python
"""Seed REAL, SEARCHABLE dev datasets, so every media surface has something to show.

The media plane reads its datasets from the sources a deployment declares (`workbench.sources`). The local stack
declares three (`scripts/local-sources.json`), one of each kind, and this writes all three under one root:

- ``<root>/lakehouse``: a directory catalog laid out as a lakehouse's (``<warehouse>$<namespace>``), standing in for one,
  holding the two stamped datasets below, each one's descriptor on its row table's schema metadata, where the registry
  reads it;
- ``<root>/archive``: a lance-namespace directory catalog holding one UNSTAMPED table two namespaces deep
  (``field$survey`` → ``observations``: text with a full-text index, numbers, a timestamp, a list, a vector with a vector
  index, a site and a kind to colour by, the ports a cargo went from and to, the observation each follows, and the place
  as a path), which the workbench shows from its schema alone and a person can set an atlas, a graph and a tree up on;
- ``<root>/loose/scans.lance``: a bare Lance table read by path (text, numbers, a timestamp, a vector, an image blob, the
  collection each scan is filed under as a path and the scan it cites), no index and no descriptor.

The three stamped datasets, in one warehouse:

- ``<warehouse>$corpus``: page images. Three volumes of a few pages each, every page a drawn PNG with distinct prose and
  an FTS index, a thumbnail per volume, an atlas projection, a two-layer topic tree over the pages, a knowledge graph
  (in its definition the ten people, places and works the pages name; in this seed's copy a synthetic graph of 3,000
  entities around them, :func:`synthetic_graph`), and what sampling reads: a score column by the stand-in
  endpoint's scorer (every fourth page of a volume unscored) and an embedding per page. It also holds one large page
  that the lakehouse's copy of the corpus does not: a 20000 x 14000 chart, wider than a GPU draws in one texture
  (:data:`LARGE_SHEET`). A step of this seeder's own adds it (:func:`add_large_sheet`), because the lakehouse loader
  never adds a row to a table it wrote, so a page added to its definition could never reach a lakehouse already loaded.
  Beside each page's picture, the sheet's included, is a thumbnail for the tiles it is shown in, added by a step of its
  own too (:func:`add_page_thumbnails`).
- ``<warehouse>$recordings``: audio. Three short recordings of two people taking turns, said in Swedish by a synthetic
  voice (`scripts/demo_recordings`, whose README says how they were made), each turn a timed segment, with an FTS index,
  the moment each word is said (the transcript window) and speaker turns (the speakers timeline).

- ``<warehouse>$films``: video. Two short films synthesized here, each a few seconds of a shape moving across a plain
  ground (an object to follow through keyframes) with a tone that swells and fades as its sound, encoded as WebM (VP8 and
  Opus, which every browser's ``<video>`` plays) by PyAV, cut into timed shots with an FTS index.

**Why a corpus and not one row.** A dataset that declared no `search` answered every query with zero hits and looked
broken while being "correct". So: several documents, several rows each, distinct prose per row, and an FTS index, so a
query for a common word returns MANY hits across MANY documents.

This is a DEV FIXTURE, not production data. Every image and film is made here rather than shipped as a binary, so the
fixture stays reviewable in a diff. Speech is not made in a few lines, so the recordings' sound is kept beside this file,
with a list of its words that a diff can show.

    uv run python scripts/seed_demo_corpus.py [--once] <root>

Then run the media services with the declaration copied into ``<root>`` (`scripts/local-stack.sh` does both). The media
image carries this file (`.docker/media.dockerfile`), and the chart's demo Job runs it there with ``--once`` into the
volume its demo source reads (`chart/templates/demo.yaml`).

Each stamped dataset's tables are defined once (:data:`DATASETS`, each a :class:`DemoDataset`), and two writers write
them: this seed, into its directory catalog with the descriptor stamped, and the lakehouse loader
(`scripts/load_demo_lakehouse.py`), through a catalog's doors with none. This seed then adds what only its own copy
holds, each by a step with a marker of its own: the page corpus's query vectors, its large sheet, its pages' thumbnails
and its synthetic graph.
"""

from __future__ import annotations

import contextlib
import fcntl
import hashlib
import io
import itertools
import json
import math
import os
import random
import re
import sys
from collections.abc import Callable, Generator, Mapping, Sequence
from fractions import Fraction
from functools import cache, partial
from pathlib import Path
from typing import Any

import av
import lance
import lance_namespace
import numpy as np
import pyarrow as pa
from lance_namespace import (
    CreateNamespaceRequest,
    DropTableRequest,
    LanceNamespace,
    LanceNamespaceError,
    ListTablesRequest,
    NamespaceAlreadyExistsError,
    TableNotFoundError,
)
from PIL import Image, ImageDraw, ImageFont
from pydantic import BaseModel, ConfigDict, Field

from workbench.lancekit.descriptor import DESCRIPTOR_METADATA_KEY, Declared, TimeBaseColumns
from workbench.lancekit.predicate import eq
from workbench.naming import CATALOG_DELIMITER
from workbench.stand_in_vectors import DIM as QUERY_VECTOR_DIM
from workbench.stand_in_vectors import MODEL as QUERY_VECTOR_MODEL
from workbench.stand_in_vectors import hash_vector


class DemoDataset(BaseModel):
    """One demo dataset as both its writers write it: its tables (in the order they are written), the table whose
    ``text`` column carries the full-text index, and the descriptor the local seed stamps on that table (the lakehouse
    loader stamps none: a person describes the dataset there).

    ``version`` goes up when the rows of a definition change that a writer has written somewhere: each writer then brings
    the tables it wrote to it, their rows told apart by ``keys``, each table's own columns (:func:`renew_table`)."""

    model_config = ConfigDict(frozen=True, arbitrary_types_allowed=True)

    tables: dict[str, pa.Table]
    text_table: str
    declared: Declared
    version: int = 1
    keys: dict[str, list[str]] = Field(default_factory=dict)


#: The warehouse the fixture is written in when the command line names none.
DEFAULT_WAREHOUSE = "demo"
#: The datasets' namespaces inside the warehouse.
PAGES = "corpus"
RECORDINGS = "recordings"
FILMS = "films"
LETTERS = "letters"

#: The text fixture: letters with no picture and no sound, a row per paragraph, each paragraph naming people and places,
#: so a token-classification task has entities to mark.
LETTERS_FIXTURE: list[dict] = [
    {
        "doc_id": "a7e3c19d04b25f86",
        "title": "Brev från landshövdingen 1701",
        "paragraphs": [
            "Landshövdingen Erik Sparre skriver från Visby att skeppet Kronan lagt till i hamnen den tredje maj.",
            "Han ber att tullen i Kalmar skall räkna lasten av salt innan den förs vidare till Stockholm.",
        ],
    },
    {
        "doc_id": "5d0b8f2e6c1a9437",
        "title": "Brev från bruket 1702",
        "paragraphs": [
            "Brukspatron Anna Lind meddelar att järnet från Bergslagen nått Uppsala utan skada.",
        ],
    },
]

#: The page fixture: three volumes, each a handful of pages. The prose is deliberately OVERLAPPING (every page mentions
#: the archive and most a protokoll) so a one-word query returns hits across several documents, and DIFFERENT enough
#: that a narrower query (e.g. "sjöfart") narrows the result set.
DOCUMENTS: list[dict] = [
    {
        "doc_id": "fe00cd746463ad2c",
        "title": "Landskapshandlingar 1663",
        "pages": [
            "Protokoll hållet vid Arkivet den tredje maj, rörande jordeböcker och skatt.",
            "Vidare antecknades att kronans uppbörd av spannmål blivit fördröjd detta år.",
            "Domboken upptager tvist om ägogränser mellan två hemman i socknen.",
            "Avskrift av brev från landshövdingen angående vägarnas underhåll.",
        ],
        "topics": [("Förvaltning", "Skatt"), ("Förvaltning", "Skatt"), ("Rättskipning", "Ägotvister"), ("Förvaltning", "Vägar")],
    },
    {
        "doc_id": "a7419c0b2d5e8f31",
        "title": "Sjöfartshandlingar 1701",
        "pages": [
            "Protokoll rörande sjöfart och tullens uppbörd i hamnen under sommaren.",
            "Skeppslistan upptager fjorton fartyg, därav tre från främmande land.",
            "Anteckning om last av salt och järn, samt om besättningens rullor.",
        ],
        "topics": [("Sjöfart", "Tull"), ("Sjöfart", "Fartyg"), ("Sjöfart", "Last")],
    },
    {
        "doc_id": "b2c8e5417d90a6f4",
        "title": "Domboksregister 1688",
        "pages": [
            "Domboken för häradet upptager mål om arv, skuld och olovligt skogshygge.",
            "Protokoll från tinget: nämnden avkunnade dom i tvist om fiskevatten.",
            "Register över parter och vittnen, med hänvisning till Arkivet.",
        ],
        "topics": [("Rättskipning", "Arv och skuld"), ("Rättskipning", "Fiske"), ("Rättskipning", "Register")],
    },
]

#: Each page's topic, broadest layer first (``topic_l0``, ``topic_l1``: the layer columns the search's topic filter and the
#: viewer's topic tree read). Every name is unique across the layers, since a topic
#: filters the rows whose ANY layer names it.
TOPIC_ROOT = "Ämnen"

#: The page corpus's knowledge graph: each entity's name, type and the pages that mention it (by ``(document index, page)``),
#: every name a word of those pages' prose, so a search for the name finds them; and the relationships between them. An
#: entity's id is ``sha1(name)[:16]``, the id the viewer's graph doors take.
ENTITIES: list[tuple[str, str, list[tuple[int, int]]]] = [
    ("Arkivet", "ORG", [(0, 0), (2, 2)]),
    ("Landshövdingen", "PERSON", [(0, 3)]),
    ("Domboken", "WORK", [(0, 2), (2, 0)]),
    ("Socknen", "GEO", [(0, 2)]),
    ("Protokoll", "CONCEPT", [(0, 0), (1, 0), (2, 1)]),
    ("Hamnen", "GEO", [(1, 0)]),
    ("Sjöfart", "CONCEPT", [(1, 0)]),
    ("Skeppslistan", "WORK", [(1, 1)]),
    ("Tinget", "EVENT", [(2, 1)]),
    ("Nämnden", "ORG", [(2, 1)]),
]
#: Each relationship: its source, its target, its type (the synthetic graph's `relationship_type`, which the definition's
#: table does not carry) and its description.
RELATIONSHIPS: list[tuple[str, str, str, str]] = [
    ("Arkivet", "Domboken", "KEEPS", "keeps"),
    ("Arkivet", "Protokoll", "KEEPS", "keeps"),
    ("Landshövdingen", "Arkivet", "WRITES_TO", "writes to"),
    ("Domboken", "Socknen", "RECORDS_A_DISPUTE_IN", "records a dispute in"),
    ("Domboken", "Tinget", "RECORDS", "records"),
    ("Nämnden", "Tinget", "SITS_AT", "sits at"),
    ("Protokoll", "Sjöfart", "RECORDS", "records"),
    ("Skeppslistan", "Hamnen", "LISTS_THE_SHIPS_IN", "lists the ships in"),
    ("Sjöfart", "Hamnen", "PASSES_THROUGH", "passes through"),
]

#: How many samples a second the recordings hold.
SAMPLE_RATE = 16_000


class SpokenTurn(BaseModel):
    """One turn of a recording: who speaks, the samples it lies between, and each word with the samples it is said
    between."""

    speaker: str
    start: int
    end: int
    words: list[tuple[str, int, int]]

    @property
    def text(self) -> str:
        return " ".join(word for word, _, _ in self.words)


class Recording(BaseModel):
    """A recording as its tables are made of it: its sound with its type, how many samples it holds
    (:data:`SAMPLE_RATE` a second), and who says what when. Each turn is a segment, so the transcript window and the
    speakers timeline agree on who spoke when."""

    doc_id: str
    title: str
    sound: bytes
    mime: str
    samples: int
    turns: list[SpokenTurn]


#: The demo's recordings: each one's sound, and who says each word when (`recordings.json`).
SPOKEN = Path(__file__).with_name("demo_recordings")
#: The version of the recordings' definition (:class:`DemoDataset`). The first held a steady tone in place of each voice.
RECORDINGS_VERSION = 2


def spoken_recordings() -> list[Recording]:
    """The demo's three recordings of speech, as :data:`SPOKEN` holds them."""
    listed = json.loads((SPOKEN / "recordings.json").read_text(encoding="utf-8"))
    return [Recording.model_validate(one | {"sound": (SPOKEN / one["sound"]).read_bytes(), "mime": "audio/flac"}) for one in listed]


def page_image(title: str, page_no: int, width: int = 900, height: int = 1200) -> bytes:
    """Render a page-like image: ruled lines and blocks a bbox can plausibly enclose.

    The title and page number are stamped on so a screenshot of the canvas is self-identifying: otherwise every page
    looks identical and a drive cannot show it opened the page it meant to.
    """
    img = Image.new("RGB", (width, height), (250, 248, 242))
    draw = ImageDraw.Draw(img)
    draw.rectangle([40, 40, width - 40, height - 40], outline=(200, 195, 185), width=2)
    draw.text((70, 70), f"{title} — page {page_no} (synthetic fixture)", fill=(60, 55, 50))
    y = 130
    for row in range(24):
        run = 760 if row % 4 != 3 else 420
        draw.rectangle([70, y, 70 + run, y + 18], fill=(70, 66, 62))
        y += 42
    return _png(img)


def thumbnail(title: str, page_no: int = 0, within: tuple[int, int] = (180, 240)) -> bytes:
    """A volume's page drawn small, its first one unless said: small enough for a gallery tile unless said."""
    img = Image.open(io.BytesIO(page_image(title, page_no)))
    img.thumbnail(within)
    return _png(img)


def sheet_image(title: str, width: int, height: int) -> bytes:
    """A chart-like sheet as a PNG (:func:`_sheet`)."""
    return _png(_sheet(title, (width, height), (width, height)))


def sheet_thumbnail(title: str, size: tuple[int, int], side: int) -> bytes:
    """The sheet of ``size`` made small, its longer side ``side``: drawn on the layout's own 2000-wide grid, where every
    measure keeps its proportion, and reduced from there, so the large one is never drawn or decoded for it."""
    width, height = size
    img = _sheet(title, (2000, 2000 * height // width), size).convert("RGB")
    img.thumbnail((side, side))
    # An octree keeps the few dark pixels' own colour, which a median cut averages away.
    return _png(img.quantize(16, method=Image.Quantize.FASTOCTREE))


def _sheet(title: str, drawn: tuple[int, int], size: tuple[int, int]) -> Image.Image:
    """Draw a border, a graticule, a sounding in every cell and a legend of ruled lines, every measure scaled to the
    width it is ``drawn`` at (the layout is a 2000-wide grid), so a zoom into the large sheet finds legible detail in
    every cell. Its heading names ``size``, the sheet's own.

    Drawn as a palette image (one byte a pixel, four colours) rather than RGB: at :data:`LARGE_SHEET_SIZE` an RGB canvas
    alone is 840 MB, and drawing and encoding one peaked at 1,120 MB resident, past the demo Job's 1 GiB limit, while the
    palette one peaks at about 300 MB (measured 2026-12-10, Pillow 13.0.0). A browser decodes an indexed PNG as it does
    any other, to RGBA.
    """
    width, height = drawn
    paper, ink, rule, label = 0, 1, 2, 3
    img = Image.new("P", (width, height), paper)
    img.putpalette([250, 248, 242, 70, 66, 62, 200, 195, 185, 60, 55, 50])
    draw = ImageDraw.Draw(img)
    unit = width / 2000
    line = max(1, round(unit))
    margin = round(40 * unit)
    draw.rectangle([margin, margin, width - margin, height - margin], outline=rule, width=3 * line)
    step = 100 * unit
    columns, rows = int((width - 2 * margin) / step), int((height - 2 * margin) / step)
    for i in range(1, columns + 1):
        draw.line([margin + i * step, margin, margin + i * step, height - margin], fill=rule, width=line)
    for j in range(1, rows + 1):
        draw.line([margin, margin + j * step, width - margin, margin + j * step], fill=rule, width=line)
    sounding = ImageFont.load_default(size=max(6, round(14 * unit)))
    for i in range(1, columns):
        for j in range(1, rows):
            depth = hashlib.sha256(f"{i}:{j}".encode()).digest()[0] % 40 + 2
            draw.text((margin + i * step + 4 * unit, margin + j * step + 4 * unit), str(depth), fill=label, font=sounding)
    heading = ImageFont.load_default(size=max(6, round(36 * unit)))
    draw.text((margin + 30 * unit, margin + 20 * unit), f"{title} ({size[0]} x {size[1]}, synthetic fixture)", fill=label, font=heading)
    left, top = margin + 20 * unit, height - margin - 280 * unit
    draw.rectangle([left, top, left + 600 * unit, height - margin - 20 * unit], fill=paper, outline=rule, width=line)
    for row in range(5):
        run = 560 if row % 4 != 3 else 320
        y = top + (20 + row * 50) * unit
        draw.rectangle([left + 20 * unit, y, left + (20 + run) * unit, y + 18 * unit], fill=ink)
    return img


def _png(img: Image.Image) -> bytes:
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def _atlas_xy(doc_index: int, page_no: int) -> tuple[float, float]:
    """A STABLE 2-D position per chunk, one loose cluster per document.

    Not a real projection and not pretending to be: the fixture has no embedding model. What it must be is
    DETERMINISTIC (re-seeding cannot reshuffle the map under a saved lasso) and SEPARATED (pages of one volume land
    together, so a selection is visibly a selection). A document's angle around the unit circle plus a hashed jitter
    gives both, with no numpy dependency in a seeding script.
    """
    theta = 2.0 * math.pi * doc_index / max(len(DOCUMENTS), 1)
    digest = hashlib.sha256(f"{doc_index}:{page_no}".encode()).digest()
    jitter_x = (digest[0] / 255.0 - 0.5) * 0.45
    jitter_y = (digest[1] / 255.0 - 0.5) * 0.45
    return (math.cos(theta) + jitter_x, math.sin(theta) + jitter_y)


def _alignments(turn: SpokenTurn) -> str:
    """One turn's word alignments as the transcript window reads them: each word after the first carries its leading
    space, as a speech recognizer's word tokens do (the window renders them as written)."""
    words = [
        {"text": word if i == 0 else f" {word}", "start": start / SAMPLE_RATE, "end": end / SAMPLE_RATE} for i, (word, start, end) in enumerate(turn.words)
    ]
    return json.dumps([{"start": turn.start / SAMPLE_RATE, "end": turn.end / SAMPLE_RATE, "text": turn.text, "words": words}], ensure_ascii=False)


def fresh_table(client: LanceNamespace, table_id: list[str], data: pa.Table, storage_options: dict[str, str] | None = None) -> lance.LanceDataset:
    """Write ``data`` as a NEW table at ``table_id``, dropping any table already there, on ``storage_options`` where the
    catalog lies on an object store (a directory catalog's DeclareTable answers none of its ``storage.*`` properties,
    measured 2026-12-07 on pylance 15.0.0, so the write is handed them).

    Dropped rather than overwritten: an overwrite rewrites the data but leaves earlier ``_indices/<uuid>`` behind, and a
    re-index can leave the table pointing at an index whose files were collected; the reader then dies with
    ``tokens.lance not found`` and every query 400s. Re-seeding must be idempotent, so the fixture is rebuilt from
    nothing rather than layered onto its own history. Blob v2 needs file format >= 2.2, named here rather than left to
    the default, and stable row ids are what the media routes take blobs by.
    """
    with contextlib.suppress(TableNotFoundError):
        client.drop_table(DropTableRequest(id=table_id))
    return lance.write_dataset(
        data,
        namespace_client=client,
        table_id=table_id,
        mode="create",
        data_storage_version="2.2",
        enable_stable_row_ids=True,
        storage_options=storage_options,
    )


def indexes_cover(table: lance.LanceDataset) -> bool:
    """Whether every index of ``table`` covers every row: a run cut short between a write and
    ``optimize.optimize_indices`` leaves them behind it, and a search then scans what they lack."""
    return not any(table.stats.index_stats(index.name)["num_unindexed_rows"] for index in table.describe_indices())


def renew_table(client: LanceNamespace, table_id: list[str], data: pa.Table, keys: list[str]) -> None:
    """Bring each row of the table at ``table_id`` to ``data``'s row of the same ``keys``, in one commit, and its indexes
    over the rows it wrote: Lance's bulk update (`lance_docs/lance/guide/read_and_write.md` § Bulk Update). A row keeps
    its row id, the table its metadata, and an earlier version reads as it was, its media included (measured 2026-12-22
    on pylance 15.0.0, a blob column among the rows updated)."""
    table = lance.dataset(namespace_client=client, table_id=table_id)
    table.merge_insert(keys).when_matched_update_all().execute(data)
    table.optimize.optimize_indices()


def ensure_namespace(client: LanceNamespace, namespace: list[str]) -> None:
    """Create each level of ``namespace`` the catalog lacks."""
    for depth in range(1, len(namespace) + 1):
        with contextlib.suppress(NamespaceAlreadyExistsError):
            client.create_namespace(CreateNamespaceRequest(id=namespace[:depth]))


def index_and_stamp(
    client: LanceNamespace,
    namespace: list[str],
    row_table: str,
    declared: Declared,
    storage_options: dict[str, str] | None = None,
    *,
    positions: bool = False,
) -> None:
    """Index ``row_table.text`` for FTS and stamp ``declared`` on it (on ``storage_options``, as :func:`fresh_table`).

    ``positions`` keeps the place of each word, which makes the index larger (`lance_docs/lance/guide/full_text_search.md`)
    and which finding a phrase needs: an index that keeps none refuses one.

    Without an index a search finds the same rows by scanning the column at every query (measured 2026-12-22 on Lance 15.0.0).
    The registry reads a dataset's declared
    roles off the `lance_media.descriptor` schema-metadata stamp of its first table (by name) that carries one, so the
    descriptor rides the data rather than a file beside it; it is stamped on the latest version, which the index made.
    """
    ds = lance.dataset(namespace_client=client, table_id=[*namespace, row_table], storage_options=storage_options)
    ds.create_scalar_index("text", "INVERTED", with_position=positions)
    ds.update_schema_metadata({DESCRIPTOR_METADATA_KEY.decode(): declared.model_dump_json()})


#: The page corpus's ``chunks`` columns as a writer gives them, before its score and embedding (`_pages_table`).
#: speech_id/chunk_id are INTEGERS: the viewer builds its frame filter with unquoted numeric literals. The page image is a
#: blob v2 column (`lance.blob_field`, a real Arrow extension type), or the registry refuses the dataset. `image_mime` is
#: the frames' type column: the viewer serves a frame by the first `*_mime` column beside its blob that is not its
#: thumbnail's, else as image/jpeg.
PAGE_COLUMNS = pa.schema(
    [
        pa.field("doc_id", pa.utf8()),
        pa.field("speech_id", pa.int64()),
        pa.field("chunk_id", pa.int64()),
        # The frames capability selects a frame per chunk by `frame_idx` (0 = representative).
        pa.field("frame_idx", pa.int64()),
        lance.blob_field("image"),
        pa.field("image_mime", pa.utf8()),
        pa.field("caption", pa.utf8()),
        pa.field("text", pa.utf8()),
        pa.field("title", pa.utf8()),
        # The atlas projection: `AtlasSpace` binds x/y/cluster to real columns.
        pa.field("atlas_x", pa.float32()),
        pa.field("atlas_y", pa.float32()),
        pa.field("atlas_cluster", pa.int32()),
        # The topic layers, broadest first: the search's `topic=` filter matches any of them.
        pa.field("topic_l0", pa.utf8()),
        pa.field("topic_l1", pa.utf8()),
    ]
)
#: The doc-level table `document.table` points at: ONE row per document, since `/api/documents` pages it row for row.
#: Its cover and thumbnail are page 0. `document.media_blob`, `mime`, `thumbnail` and `thumbnail_mime` each name a column
#: of THIS table.
DOCUMENT_COLUMNS = pa.schema(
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


def _page_row(document: Mapping[str, Any], page_no: int, image: bytes, xy: tuple[float, float], cluster: int) -> dict[str, Any]:
    """One page of ``document`` as a row of :data:`PAGE_COLUMNS`, its picture ``image`` and its atlas point ``xy`` in
    ``cluster``."""
    broad, fine = document["topics"][page_no]
    return {
        "doc_id": document["doc_id"],
        "speech_id": page_no,
        "chunk_id": page_no,
        "frame_idx": 0,
        "image": image,
        "image_mime": "image/png",
        "caption": f"{document['title']} · page {page_no + 1}",
        "text": document["pages"][page_no],
        "title": document["title"],
        "atlas_x": xy[0],
        "atlas_y": xy[1],
        "atlas_cluster": cluster,
        "topic_l0": broad,
        "topic_l1": fine,
    }


def _pages_table(rows: Sequence[Mapping[str, Any]]) -> pa.Table:
    """``rows`` of :data:`PAGE_COLUMNS` as a ``chunks`` table, with each page's score and embedding."""
    columns = {name: [row[name] for row in rows] for name in PAGE_COLUMNS.names}
    columns["image"] = lance.blob_array(columns["image"])
    pages = pa.table(columns, schema=PAGE_COLUMNS)
    sampling = _page_sampling_columns(pages)
    return pages.append_column("model_score", sampling.column("model_score")).append_column("embedding", sampling.column("embedding"))


def _documents_table(documents: Sequence[Mapping[str, Any]], covers: Sequence[bytes], thumbs: Sequence[bytes]) -> pa.Table:
    """``documents`` as a ``documents`` table, each with its cover and thumbnail."""
    columns = {
        "doc_id": [d["doc_id"] for d in documents],
        "title": [d["title"] for d in documents],
        "n_chunks": [len(d["pages"]) for d in documents],
        "image": lance.blob_array(list(covers)),
        "mime": ["image/png"] * len(documents),
        "thumb": lance.blob_array(list(thumbs)),
        "thumb_mime": ["image/png"] * len(documents),
    }
    return pa.table(columns, schema=DOCUMENT_COLUMNS)


def pages_dataset() -> DemoDataset:
    """The page-image dataset: ``chunks`` (one row per page, with its score and embedding), ``documents`` (one row per
    volume), the topic tree, the knowledge graph and the descriptor. The large sheet is not in it: a step of the seeder's
    own adds it (`add_large_sheet`)."""
    pages = _pages_table(
        [
            _page_row(document, page_no, page_image(document["title"], page_no), _atlas_xy(doc_index, page_no), doc_index)
            for doc_index, document in enumerate(DOCUMENTS)
            for page_no in range(len(document["pages"]))
        ]
    )
    documents = _documents_table(DOCUMENTS, [page_image(d["title"], 0) for d in DOCUMENTS], [thumbnail(d["title"]) for d in DOCUMENTS])

    # Built through the model the registry reads it with, so a malformed descriptor fails here, at seed time.
    declared = Declared.model_validate(
        {
            "identity": {"key_fields": ["doc_id", "speech_id", "chunk_id"], "doc_key": "doc_id"},
            "document": {"table": "documents", "media_blob": "image", "kind": "image", "mime": "mime", "thumbnail": "thumb", "thumbnail_mime": "thumb_mime"},
            # `/api/documents` projects exactly `doc_key + metadata`, so a title declared only under `display.title` comes
            # back null in the browse gallery.
            "display": {
                "title": ["title"],
                "body": "text",
                "caption": "caption",
                "metadata": [{"field": "title", "label": "Title"}, {"field": "n_chunks", "label": "Pages"}],
            },
            # `topic` is the one filter that matches the topic layers rather than a column of its name.
            "search": PAGE_TEXT_SEARCH,
            # The channel colours points by volume, which makes a lasso selection legible as a selection.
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
            # Declared, not probed: the frames capability is what gives the annotator and the player each page's image;
            # `topics` names the topic tree's table and column, `graph` the knowledge graph's entities table, beside
            # which its chunks, mentions and relationships tables are found by name: the form a pipeline outside this
            # repository stamps, which `workbench.lancekit.graph_contract` reads.
            "capabilities": {"frames": "chunks.image", "topics": "topics.hierarchy", "graph": "kg_entities"},
            # The column of the graph's chunks a passage is titled by.
            "graph_presets": {"clip_title_column": "title"},
            "sampling": PAGE_SAMPLING,
        }
    )
    return DemoDataset(
        tables={"chunks": pages, "documents": documents, "topics": _topics(DOCUMENTS), **_graph()},
        text_table="chunks",
        declared=declared,
    )


#: The page corpus's column of query vectors: each page's text as the model stand-in embeds a query
#: (`workbench.stand_in_vectors`), so a semantic search whose text repeats a page's finds that page first. Exact text
#: only: a hash has no meaning, and the sampling `embedding` beside it (near its volume's point) is no query's space.
QUERY_VECTOR_COLUMN = "text_embedding"
#: What the page corpus declares for search as it is written: full text over its pages.
PAGE_TEXT_SEARCH = {"row_table": "chunks", "fts": {"table": "chunks", "column": "text"}, "filterable": ["doc_id", "topic"]}
#: What it declares once its query vectors are added (`add_page_query_vectors`, a step of the seeder's own, so the
#: lakehouse loader's definition of the corpus, which carries no descriptor, stays the one it loaded): the semantic mode
#: over them too.
PAGE_SEARCH = PAGE_TEXT_SEARCH | {
    "vectors": {"semantic": {"table": "chunks", "column": QUERY_VECTOR_COLUMN, "dim": QUERY_VECTOR_DIM, "query_encoder": "text", "model": QUERY_VECTOR_MODEL}}
}
#: What the page corpus declares for sampling: the model its score column is by (the stand-in endpoint's scorer, so a
#: project that samples by it reads these and asks the endpoint only about the pages the column leaves out), and what
#: made its embeddings (a hash near its volume's point, a fixture's stand-in for a model's vectors; another space than the
#: query vectors', so another name).
PAGE_SCORER = "stand-in-scorer"
PAGE_EMBEDDER = "demo-clustered-vectors"
PAGE_SAMPLING = {
    "scores": {"table": "chunks", "column": "model_score", "model": PAGE_SCORER},
    "embeddings": {"table": "chunks", "column": "embedding", "model": PAGE_EMBEDDER},
}
#: Every this-many-th page of a volume carries no score: a pipeline that has not reached it.
UNSCORED_EVERY = 4


def _page_confidence(doc_id: str, page_no: int) -> float | None:
    """How sure the page corpus's score column says a model is of a page: fixed by the page, from 0.05 to 0.95, and
    none for the pages a pipeline has not scored."""
    if page_no % UNSCORED_EVERY == UNSCORED_EVERY - 1:
        return None
    return 0.05 + hashlib.sha256(f"{doc_id}/{page_no}".encode()).digest()[0] % 91 / 100


def _page_sampling_columns(batch: pa.RecordBatch | pa.Table) -> pa.RecordBatch:
    """A batch of pages' score and embedding: the embedding near its volume's own point, so pages of one volume are
    alike and volumes are apart."""
    doc_ids, pages = batch.column("doc_id").to_pylist(), batch.column("chunk_id").to_pylist()
    titles, texts = batch.column("title").to_pylist(), batch.column("text").to_pylist()
    return pa.RecordBatch.from_pydict(
        {
            "model_score": pa.array([_page_confidence(doc, page) for doc, page in zip(doc_ids, pages, strict=True)], pa.float32()),
            "embedding": _clustered(titles, texts, 16),
        }
    )


def _page_query_vectors(batch: pa.RecordBatch | pa.Table) -> pa.RecordBatch:
    """A batch of pages' query vectors, from their text."""
    return pa.RecordBatch.from_pydict({QUERY_VECTOR_COLUMN: _vectors(batch.column("text").to_pylist(), QUERY_VECTOR_DIM)})


def add_page_query_vectors(client: LanceNamespace, namespace: list[str]) -> bool:
    """Give the page corpus its query vectors and declare its semantic search over them, unless it holds them: a column
    added to the rows that are there (Lance's `add_columns`), as `add_page_sampling`. Whether it wrote."""
    table_id = [*namespace, "chunks"]
    ds = lance.dataset(namespace_client=client, table_id=table_id)
    if QUERY_VECTOR_COLUMN in ds.schema.names:
        return False
    ds.add_columns(_page_query_vectors, read_columns=["text"])
    stamped = json.loads((ds.schema.metadata or {})[DESCRIPTOR_METADATA_KEY])
    # A stamp carries its searches as `searches`, and `search` as a computed copy of the first, which is dropped here.
    kept = {key: value for key, value in stamped.items() if key != "search"}
    declared = Declared.model_validate(kept | {"searches": [PAGE_SEARCH], "sampling": PAGE_SAMPLING})
    lance.dataset(namespace_client=client, table_id=table_id).update_schema_metadata({DESCRIPTOR_METADATA_KEY.decode(): declared.model_dump_json()})
    return True


def add_page_sampling(client: LanceNamespace, namespace: list[str]) -> bool:
    """Give the page corpus its score column and embeddings and declare them, unless it holds them: columns added to the
    rows that are there (Lance's `add_columns`, which rewrites no data file), so the pages keep their keys and versions
    and the items sent from them stay valid. Whether it wrote."""
    table_id = [*namespace, "chunks"]
    ds = lance.dataset(namespace_client=client, table_id=table_id)
    if {"model_score", "embedding"} <= set(ds.schema.names):
        return False
    ds.add_columns(_page_sampling_columns, read_columns=["doc_id", "chunk_id", "title", "text"])
    stamped = json.loads((ds.schema.metadata or {})[DESCRIPTOR_METADATA_KEY])
    declared = Declared.model_validate(stamped | {"sampling": PAGE_SAMPLING})
    lance.dataset(namespace_client=client, table_id=table_id).update_schema_metadata({DESCRIPTOR_METADATA_KEY.decode(): declared.model_dump_json()})
    return True


def _topics(documents: Sequence[Mapping[str, Any]]) -> pa.Table:
    """The topic tree of a page corpus holding ``documents``: the one row the viewer's topics door reads (`layers`,
    `n_chunks`, and the hierarchy as JSON), each leaf valued by its pages, so the treemap's areas sum to the corpus."""
    counts: dict[str, dict[str, int]] = {}
    for document in documents:
        for broad, fine in document["topics"]:
            counts.setdefault(broad, {}).setdefault(fine, 0)
            counts[broad][fine] += 1
    hierarchy = {
        "name": TOPIC_ROOT,
        "children": [{"name": broad, "children": [{"name": fine, "value": n} for fine, n in fines.items()]} for broad, fines in counts.items()],
    }
    pages = sum(len(document["pages"]) for document in documents)
    schema = pa.schema([pa.field("layers", pa.int32()), pa.field("n_chunks", pa.int64()), pa.field("hierarchy", pa.utf8())])
    row = {"layers": 2, "n_chunks": pages, "hierarchy": json.dumps(hierarchy, ensure_ascii=False)}
    return pa.Table.from_pylist([row], schema=schema)


def _entity_id(name: str) -> str:
    return hashlib.sha1(name.encode(), usedforsecurity=False).hexdigest()[:16]


def chunk_id(doc_index: int, page_no: int) -> str:
    """A page's id in the knowledge graph's chunks: its document and its page."""
    return f"{DOCUMENTS[doc_index]['doc_id']}:{page_no}"


def _kg_chunk(document: Mapping[str, Any], page_no: int) -> dict[str, Any]:
    """A page of ``document`` as a row of the knowledge graph's chunks, a page having no time span."""
    return {
        "chunk_id": f"{document['doc_id']}:{page_no}",
        "doc_id": document["doc_id"],
        "start_s": 0.0,
        "end_s": 0.0,
        "text": document["pages"][page_no],
        "title": document["title"],
    }


def _graph() -> dict[str, pa.Table]:
    """The page corpus's knowledge graph, as the tables a pipeline's stamp names by one prefix
    (:mod:`workbench.lancekit.graph_contract`): ``kg_entities``, ``kg_chunks`` (one per page, a page having no time span),
    ``kg_mentions`` (entity → chunk) and ``kg_relationships`` (entity → entity)."""
    chunks = [_kg_chunk(document, p) for document in DOCUMENTS for p in range(len(document["pages"]))]
    entities = [{"entity_id": _entity_id(name), "name": name, "entity_type": kind, "mention_count": len(pages)} for name, kind, pages in ENTITIES]
    mentions = [{"source_entity_id": _entity_id(name), "target_chunk_id": chunk_id(d, p)} for name, _, pages in ENTITIES for d, p in pages]
    relationships = [
        {"source_entity_id": _entity_id(source), "target_entity_id": _entity_id(target), "description": description}
        for source, target, _kind, description in RELATIONSHIPS
    ]
    tables = {
        "kg_entities": (
            entities,
            pa.schema(
                [
                    pa.field("entity_id", pa.utf8()),
                    pa.field("name", pa.utf8()),
                    pa.field("entity_type", pa.utf8()),
                    pa.field("mention_count", pa.int64()),
                ]
            ),
        ),
        "kg_chunks": (
            chunks,
            pa.schema(
                [
                    pa.field("chunk_id", pa.utf8()),
                    pa.field("doc_id", pa.utf8()),
                    pa.field("start_s", pa.float64()),
                    pa.field("end_s", pa.float64()),
                    pa.field("text", pa.utf8()),
                    pa.field("title", pa.utf8()),
                ]
            ),
        ),
        "kg_mentions": (mentions, pa.schema([pa.field("source_entity_id", pa.utf8()), pa.field("target_chunk_id", pa.utf8())])),
        "kg_relationships": (
            relationships,
            pa.schema([pa.field("source_entity_id", pa.utf8()), pa.field("target_entity_id", pa.utf8()), pa.field("description", pa.utf8())]),
        ),
    }
    return {name: pa.Table.from_pylist(rows, schema=schema) for name, (rows, schema) in tables.items()}


#: The synthetic knowledge graph the local seed gives the page corpus in place of the definition's small one
#: (:func:`add_synthetic_graph`), big enough to judge the Graph panel by: a few thousand entities of seven types, every
#: name made up here from syllables, related in communities around a few hubs, with long chains and isolated entities,
#: and mentioned over the corpus's pages. Drawn from one seed with the standard library's `random`, so every run writes
#: the same rows. The ten entities of :data:`ENTITIES` are kept in it with their pages, and their relationships with the
#: type :data:`RELATIONSHIPS` gives each and its description written out as a sentence ("Arkivet keeps Domboken.").
GRAPH_SEED = 213
#: What the generator writes, as a number: a change to it takes the next one, which names a new marker
#: (:data:`GRAPH_MARKER`), so the demo Job writes the new graph into a volume an earlier one seeded.
GRAPH_VERSION = 1
#: How many entities of each type the generator makes, beside the ten of :data:`ENTITIES`.
GRAPH_TYPES: dict[str, int] = {"PERSON": 1040, "GEO": 460, "ORG": 330, "VESSEL": 290, "WORK": 420, "EVENT": 280, "CONCEPT": 170}
GRAPH_COMMUNITIES = 32
#: The hubs by type, each related to 80 to 200 entities across the communities; the corpus's Arkivet is one more.
GRAPH_HUBS: dict[str, int] = {"GEO": 2, "ORG": 2, "PERSON": 1, "VESSEL": 1}
#: The chains, each a path of entities of one type related only to the next, so a path through one is long.
GRAPH_CHAINS: list[tuple[str, int]] = [("PERSON", 18), ("PERSON", 14), ("GEO", 20), ("GEO", 16)]
GRAPH_ISOLATED = 24
GRAPH_BRIDGES = 260

_ONSETS = ["b", "br", "d", "dr", "f", "fr", "g", "gr", "h", "hj", "j", "k", "kl", "l", "m", "n", "p", "r", "s", "sk", "sl", "st", "sv", "t", "tr", "v"]
_VOWELS = ["a", "e", "i", "o", "u", "y", "å", "ä", "ö"]
_CODAS = ["", "", "l", "n", "r", "s", "lm", "nd", "lv", "ng", "t"]
_FIRST_ENDINGS = ["", "a", "e", "ar", "ulf", "hild", "vald", "mund", "gerd", "bert"]
_SURNAME_ENDINGS = ["ström", "berg", "qvist", "lund", "ander", "felt", "hielm", "stedt", "gren", "ius", "man"]
_PLACE_ENDINGS = ["by", "vik", "holm", "näs", "sund", "torp", "åsen", "hamn", "stad", "bro", "fors", "ö"]
_ORG_KINDS = ["gille", "kompani", "bruk", "rätt", "nämnd", "handelshus", "skrå", "rederi", "kontor"]
_VESSEL_PREFIXES = ["Havs", "Sjö", "Storm", "Silver", "Norr", "Väster", "Ost", "Is", "Gull"]
_WORK_KINDS = ["Tullängd", "Mantalslängd", "Skeppsjournal", "Dombok", "Räkenskap", "Brevkopia", "Inventarium", "Sjökort", "Taxering", "Supplik"]
_EVENT_KINDS = ["Rättegången", "Branden", "Stormen", "Mässan", "Skeppsbrottet", "Uppbördsmötet", "Synen", "Mönstringen"]
_CONCEPT_HEADS = ["Salt", "Järn", "Tjär", "Fisk", "Skogs", "Spannmåls", "Tull", "Lots", "Skatte", "Arvs", "Gräns", "Fyr", "Hamn", "Vägs", "Kyrko"]
_CONCEPT_TAILS = ["handel", "rätt", "plikt", "frihet", "tvist", "avgift", "skifte", "ordning", "privilegium", "räkenskap", "väsende", "längd"]
#: Text no made-up name may hold, in any case: the name of each of :data:`ENTITIES`, so a search for one finds it alone,
#: and words a syllable can spell that no demo should show.
_KEPT_OUT = re.compile(
    "|".join(
        [
            *(re.escape(name.lower()) for name, _, _ in ENTITIES),
            "kuk",
            "hor",
            "kåt",
            "pung",
            "slut",
            "fitt",
            "knull",
            "fan",
            "fis(?!k)",
            "tutt",
            "pul",
            "runk",
            "vulv",
            "pis",
            "fit",
            "tit",
            "röv",
            "bajs",
            "snopp",
            "spy",
        ]
    )
)

#: Each relationship between two types, its type and its description, the first type its source; a pair of entities
#: whose types are listed the other way round is related the other way round.
_RELATIONS: dict[tuple[str, str], list[tuple[str, str]]] = {
    ("PERSON", "PERSON"): [("WROTE_TO", "{a} wrote to {b}."), ("KIN_OF", "{a} is kin of {b}."), ("WITNESSED_FOR", "{a} witnessed for {b}.")],
    ("PERSON", "GEO"): [("LIVED_IN", "{a} lived in {b}."), ("BORN_IN", "{a} was born in {b}.")],
    ("PERSON", "ORG"): [("MEMBER_OF", "{a} was a member of {b}."), ("LED", "{a} led {b}.")],
    ("PERSON", "VESSEL"): [("SAILED_ON", "{a} sailed on {b}."), ("MASTER_OF", "{a} was master of {b}.")],
    ("PERSON", "WORK"): [("WROTE", "{a} wrote {b}."), ("SIGNED", "{a} signed {b}.")],
    ("PERSON", "EVENT"): [("TOOK_PART_IN", "{a} took part in {b}.")],
    ("PERSON", "CONCEPT"): [("PETITIONED_ON", "{a} petitioned on {b}.")],
    ("ORG", "GEO"): [("BASED_IN", "{a} was based in {b}.")],
    ("ORG", "ORG"): [("TRADED_WITH", "{a} traded with {b}.")],
    ("ORG", "VESSEL"): [("OWNED", "{a} owned {b}.")],
    ("ORG", "WORK"): [("KEPT", "{a} kept {b}."), ("ISSUED", "{a} issued {b}.")],
    ("ORG", "EVENT"): [("HELD", "{a} held {b}.")],
    ("ORG", "CONCEPT"): [("GOVERNED", "{a} governed {b}.")],
    ("VESSEL", "GEO"): [("CALLED_AT", "{a} called at {b}."), ("REGISTERED_IN", "{a} was registered in {b}.")],
    ("VESSEL", "EVENT"): [("NAMED_AT", "{a} is named at {b}.")],
    ("VESSEL", "VESSEL"): [("SAILED_WITH", "{a} sailed with {b}.")],
    ("VESSEL", "CONCEPT"): [("SUBJECT_TO", "{a} was subject to {b}.")],
    ("WORK", "VESSEL"): [("LISTS", "{a} lists {b}.")],
    ("WORK", "GEO"): [("DESCRIBES", "{a} describes {b}.")],
    ("WORK", "EVENT"): [("RECORDS", "{a} records {b}.")],
    ("WORK", "WORK"): [("CITES", "{a} cites {b}.")],
    ("WORK", "CONCEPT"): [("CONCERNS", "{a} concerns {b}.")],
    ("EVENT", "GEO"): [("TOOK_PLACE_IN", "{a} took place in {b}.")],
    ("EVENT", "EVENT"): [("FOLLOWED", "{a} followed {b}.")],
    ("EVENT", "CONCEPT"): [("SETTLED", "{a} settled a question of {b}.")],
    ("GEO", "GEO"): [("BORDERS", "{a} borders {b}.")],
    ("CONCEPT", "GEO"): [("APPLIED_IN", "{a} applied in {b}.")],
    ("CONCEPT", "CONCEPT"): [("RELATES_TO", "{a} relates to {b}.")],
}
#: A chain's relationship, by its entities' type.
_CHAIN_RELATIONS: dict[str, tuple[str, str]] = {
    "PERSON": ("PASSED_A_LETTER_TO", "{a} passed the letter on to {b}."),
    "GEO": ("ROUTE_TO", "{a} lies on the route to {b}."),
}

KG_ENTITY_COLUMNS = pa.schema(
    [pa.field("entity_id", pa.utf8()), pa.field("name", pa.utf8()), pa.field("entity_type", pa.utf8()), pa.field("mention_count", pa.int64())]
)
KG_MENTION_COLUMNS = pa.schema([pa.field("source_entity_id", pa.utf8()), pa.field("target_chunk_id", pa.utf8())])
#: The synthetic graph's relationships carry their type beside their description.
KG_RELATIONSHIP_COLUMNS = pa.schema(
    [
        pa.field("source_entity_id", pa.utf8()),
        pa.field("target_entity_id", pa.utf8()),
        pa.field("relationship_type", pa.utf8()),
        pa.field("description", pa.utf8()),
    ]
)


class _Names(BaseModel):
    """Made-up names, each new: every one :meth:`make` returns differs from all it returned before."""

    model_config = ConfigDict(arbitrary_types_allowed=True)

    rng: random.Random
    taken: set[str]

    def root(self, syllables: int) -> str:
        return "".join(self.rng.choice(_ONSETS) + self.rng.choice(_VOWELS) + self.rng.choice(_CODAS) for _ in range(syllables)).capitalize()

    def place(self) -> str:
        return self.root(self.rng.choice((1, 1, 2))) + self.rng.choice(_PLACE_ENDINGS)

    def year(self) -> int:
        return self.rng.randrange(1620, 1721)

    def candidate(self, kind: str) -> str:
        match kind:
            case "PERSON":
                first = self.root(self.rng.choice((1, 1, 2))) + self.rng.choice(_FIRST_ENDINGS)
                return f"{first} {self.root(self.rng.choice((1, 2)))}{self.rng.choice(_SURNAME_ENDINGS)}"
            case "GEO":
                return self.place()
            case "ORG":
                place = self.place()
                return f"{place}{'' if place.endswith('s') else 's'} {self.rng.choice(_ORG_KINDS)}"
            case "VESSEL":
                return f"{self.rng.choice(_VESSEL_PREFIXES)}{self.root(1).lower()}"
            case "WORK":
                return f"{self.rng.choice(_WORK_KINDS)} {self.place()} {self.year()}"
            case "EVENT":
                return f"{self.rng.choice(_EVENT_KINDS)} vid {self.place()} {self.year()}"
            case "CONCEPT":
                return f"{self.rng.choice(_CONCEPT_HEADS)}{self.rng.choice(_CONCEPT_TAILS)}"
            case _:
                raise ValueError(f"no names are made for the type {kind!r}")

    def make(self, kind: str) -> str:
        while True:
            # A letter thrice where two words meet is written twice, as Swedish spells it ("Tull" + "längd": "Tullängd").
            name = re.sub(r"(.)\1\1", r"\1\1", self.candidate(kind))
            if name not in self.taken and _KEPT_OUT.search(name.lower()) is None:
                self.taken.add(name)
                return name


class _Graph(BaseModel):
    """The synthetic graph while it is drawn: each entity's type, the relationships so far, and the pairs they relate
    (two entities are related at most once, either way round)."""

    model_config = ConfigDict(arbitrary_types_allowed=True)

    rng: random.Random
    kinds: dict[str, str]
    relationships: list[dict[str, str]] = Field(default_factory=list)
    pairs: set[frozenset[str]] = Field(default_factory=set)

    def relate(self, a: str, b: str, how: tuple[str, str] | None = None) -> bool:
        """Relate ``a`` to ``b`` by ``how`` (a type and a description of ``{a}`` and ``{b}``), else as :data:`_RELATIONS`
        lists their types, which may turn it round; whether they were not related yet."""
        pair = frozenset((a, b))
        if a == b or pair in self.pairs:
            return False
        self.pairs.add(pair)
        if how is None:
            if (self.kinds[a], self.kinds[b]) not in _RELATIONS:
                a, b = b, a
            how = self.rng.choice(_RELATIONS[(self.kinds[a], self.kinds[b])])
        kind, text = how
        self.relationships.append(
            {"source_entity_id": _entity_id(a), "target_entity_id": _entity_id(b), "relationship_type": kind, "description": text.format(a=a, b=b)}
        )
        return True

    def community(self, members: Sequence[str]) -> None:
        """Relate each of ``members`` to one or two before it, the more related ones the likelier."""
        degree = dict.fromkeys(members, 1)
        for i, name in enumerate(members[1:], start=1):
            earlier = members[:i]
            picks = self.rng.choices(earlier, weights=[degree[e] for e in earlier], k=self.rng.choices((1, 2), weights=(7, 3))[0])
            for target in dict.fromkeys(picks):
                if self.relate(name, target):
                    degree[name] += 1
                    degree[target] += 1


class _Cast(BaseModel):
    """The synthetic graph's entities by the part they play: its hubs, its chains, the isolated ones, and the
    communities everyone else belongs to, the first holding the corpus's own entities."""

    hubs: list[str]
    chains: list[list[str]]
    isolated: list[str]
    communities: list[list[str]]


def _cast(made: Mapping[str, list[str]], rng: random.Random) -> _Cast:
    """Give each of the entities ``made`` (by type) its part."""
    hubs = [made[kind][i] for kind, count in GRAPH_HUBS.items() for i in range(count)]
    taken = set(hubs)
    chains: list[list[str]] = []
    for kind, length in GRAPH_CHAINS:
        chains.append(rng.sample([name for name in made[kind] if name not in taken], length))
        taken.update(chains[-1])
    isolated = rng.sample([name for group in made.values() for name in group if name not in taken], GRAPH_ISOLATED)
    taken.update(isolated)
    members = [name for group in made.values() for name in group if name not in taken]
    rng.shuffle(members)
    communities: list[list[str]] = [[name for name, _, _ in ENTITIES], *([] for _ in range(GRAPH_COMMUNITIES - 1))]
    for i, name in enumerate(members):
        communities[i % GRAPH_COMMUNITIES].append(name)
    return _Cast(hubs=hubs, chains=chains, isolated=isolated, communities=communities)


def _relate_all(graph: _Graph, cast: _Cast) -> None:
    """Every relationship of the synthetic graph beside the corpus's own: within each community, from each hub across
    them all (the corpus's Arkivet keeping works), between communities, and along each chain."""
    for community in cast.communities:
        graph.community(community)
    members = [name for community in cast.communities[1:] for name in community]
    for hub in cast.hubs:
        for other in graph.rng.sample(members, graph.rng.randrange(80, 200)):
            graph.relate(hub, other)
    for work in graph.rng.sample([name for name in members if graph.kinds[name] == "WORK"], 120):
        graph.relate("Arkivet", work, ("KEEPS", "{a} keeps {b}."))
    for _ in range(GRAPH_BRIDGES):
        a, b = graph.rng.sample(range(GRAPH_COMMUNITIES), 2)
        graph.relate(graph.rng.choice(cast.communities[a]), graph.rng.choice(cast.communities[b]))
    # Each chain hangs from a community by its head; every other one is tied to a second community by its tail too.
    for c, chain in enumerate(cast.chains):
        for a, b in itertools.pairwise(chain):
            graph.relate(a, b, _CHAIN_RELATIONS[graph.kinds[a]])
        graph.relate(graph.rng.choice(cast.communities[c + 1]), chain[0])
        if c % 2 == 0:
            graph.relate(chain[-1], graph.rng.choice(cast.communities[GRAPH_COMMUNITIES - 1 - c]))


def _mentions(cast: _Cast, rng: random.Random) -> dict[str, list[tuple[int, int]]]:
    """The pages (by ``(document index, page)``) that mention each entity: the corpus's own where :data:`ENTITIES` says,
    a community's member first on its community's page, a hub on most pages."""
    pages = [(d, p) for d, document in enumerate(DOCUMENTS) for p in range(len(document["pages"]))]
    home = {name: c for c, community in enumerate(cast.communities) for name in community}
    mentioned: dict[str, list[tuple[int, int]]] = {name: list(at) for name, _, at in ENTITIES}
    for name in (*cast.hubs, *(n for community in cast.communities for n in community), *cast.isolated, *(n for chain in cast.chains for n in chain)):
        if name in mentioned:
            continue
        count = rng.randrange(7, len(pages) + 1) if name in cast.hubs else rng.choices((1, 2, 3, 4, 5, 6), weights=(30, 25, 20, 12, 8, 5))[0]
        first = pages[home.get(name, rng.randrange(len(pages))) % len(pages)]
        mentioned[name] = [first, *rng.sample([p for p in pages if p != first], count - 1)]
    return mentioned


@cache
def synthetic_graph() -> dict[str, pa.Table]:
    """The synthetic knowledge graph (:data:`GRAPH_SEED`) as the page corpus's ``kg_entities``, ``kg_relationships`` and
    ``kg_mentions``; its mentions name the corpus's pages as ``kg_chunks`` holds them,
    and each entity's ``mention_count`` is how many it has."""
    rng = random.Random(GRAPH_SEED)  # noqa: S311 - a fixture's shape, not a secret
    names = _Names(rng=rng, taken={name for name, _, _ in ENTITIES})
    made = {kind: [names.make(kind) for _ in range(count)] for kind, count in GRAPH_TYPES.items()}
    kinds = {name: kind for name, kind, _ in ENTITIES} | {name: kind for kind, group in made.items() for name in group}
    cast = _cast(made, rng)
    graph = _Graph(rng=rng, kinds=kinds)
    for source, target, kind, description in RELATIONSHIPS:
        graph.relate(source, target, (kind, f"{{a}} {description} {{b}}."))
    _relate_all(graph, cast)
    mentioned = _mentions(cast, rng)

    order = [name for name, _, _ in ENTITIES] + [name for group in made.values() for name in group]
    entities = [{"entity_id": _entity_id(n), "name": n, "entity_type": kinds[n], "mention_count": len(mentioned[n])} for n in order]
    mentions = [{"source_entity_id": _entity_id(n), "target_chunk_id": chunk_id(d, p)} for n in order for d, p in mentioned[n]]
    return {
        "kg_entities": pa.Table.from_pylist(entities, schema=KG_ENTITY_COLUMNS),
        "kg_relationships": pa.Table.from_pylist(graph.relationships, schema=KG_RELATIONSHIP_COLUMNS),
        "kg_mentions": pa.Table.from_pylist(mentions, schema=KG_MENTION_COLUMNS),
    }


def add_synthetic_graph(client: LanceNamespace, namespace: list[str]) -> bool:
    """Give the page corpus under ``namespace`` the synthetic graph (:func:`synthetic_graph`) where it lacks it: its
    entities, relationships and mentions each written over its table as a new version of it, the corpus's ``kg_chunks``
    and every table an item is sent from left as they are. Whether it wrote them.

    Overwritten in place, never dropped and made again: Lance's Overwrite "creates or completely overwrites the table with
    new data, schema, and configuration" as the next version (`lance_docs/lance/format/table/transaction.md` § Overwrite),
    so a viewer holding the graph open moves to it at its next read (`workbench.lancekit.registry.latest_of`), where a
    dropped table's held open fails every read until it expires. The demo Job runs beside the pods that read it."""
    if _synthetic_graph_present(client, namespace):
        return False
    for name, table in synthetic_graph().items():
        lance.write_dataset(
            table, namespace_client=client, table_id=[*namespace, name], mode="overwrite", data_storage_version="2.2", enable_stable_row_ids=True
        )
    return True


def _synthetic_graph_present(client: LanceNamespace, namespace: list[str]) -> bool:
    """Whether each of the graph's three tables under ``namespace`` holds exactly the rows :func:`synthetic_graph` gives it."""
    try:
        for name, table in synthetic_graph().items():
            ds = lance.dataset(namespace_client=client, table_id=[*namespace, name])
            if ds.schema.names != table.schema.names or ds.to_table().to_pylist() != table.to_pylist():
                return False
    except (LanceNamespaceError, OSError, ValueError):
        return False
    return True


def recordings_dataset(recordings: Sequence[Recording]) -> DemoDataset:
    """The audio dataset of ``recordings``: ``segments`` (one timed row per turn), ``recordings`` (one row per recording,
    its sound), ``turns`` (the speaker turns) and the descriptor."""
    segments: list[dict] = []
    turns: list[dict] = []
    for recording in recordings:
        for index, turn in enumerate(recording.turns):
            start, end = turn.start / SAMPLE_RATE, turn.end / SAMPLE_RATE
            segments.append(
                {
                    "doc_id": recording.doc_id,
                    "speech_id": 0,
                    "chunk_id": index,
                    "start": start,
                    "end": end,
                    "speaker": turn.speaker,
                    "text": turn.text,
                    "title": recording.title,
                    "alignments": _alignments(turn),
                }
            )
            # The turns table's columns are the diarization capability's contract (`viewer.api.v1.endpoints.diarization`).
            turns.append({"doc_id": recording.doc_id, "turn_id": index, "speaker_label": f"Speaker {turn.speaker}", "start": start, "end": end})
    segment_schema = pa.schema(
        [
            pa.field("doc_id", pa.utf8()),
            pa.field("speech_id", pa.int64()),
            pa.field("chunk_id", pa.int64()),
            pa.field("start", pa.float64()),
            pa.field("end", pa.float64()),
            pa.field("speaker", pa.utf8()),
            pa.field("text", pa.utf8()),
            pa.field("title", pa.utf8()),
            pa.field("alignments", pa.utf8()),
        ]
    )
    turn_schema = pa.schema(
        [
            pa.field("doc_id", pa.utf8()),
            pa.field("turn_id", pa.int64()),
            pa.field("speaker_label", pa.utf8()),
            pa.field("start", pa.float64()),
            pa.field("end", pa.float64()),
        ]
    )
    recording_schema = pa.schema(
        [
            pa.field("doc_id", pa.utf8()),
            pa.field("title", pa.utf8()),
            pa.field("duration", pa.float64()),
            lance.blob_field("audio"),
            pa.field("mime", pa.utf8()),
            # What one sample lasts, ``sample_num / sample_den`` seconds: the time base a label's sample numbers count in
            # (`workbench.lancekit.descriptor.TimeBaseColumns`), as the writer that made the sound knows it.
            pa.field(TIME_BASES[RECORDINGS].columns.num, pa.int32()),
            pa.field(TIME_BASES[RECORDINGS].columns.den, pa.int32()),
        ]
    )
    documents = {
        "doc_id": [r.doc_id for r in recordings],
        "title": [r.title for r in recordings],
        "duration": [r.samples / SAMPLE_RATE for r in recordings],
        "audio": lance.blob_array([r.sound for r in recordings]),
        "mime": [r.mime for r in recordings],
        TIME_BASES[RECORDINGS].columns.num: [TIME_BASES[RECORDINGS].num] * len(recordings),
        TIME_BASES[RECORDINGS].columns.den: [TIME_BASES[RECORDINGS].den] * len(recordings),
    }

    declared = Declared.model_validate(
        {
            "identity": {"key_fields": ["doc_id", "speech_id", "chunk_id"], "doc_key": "doc_id"},
            "document": {
                "table": "recordings",
                "media_blob": "audio",
                "kind": "audio",
                "mime": "mime",
                "time_base": TIME_BASES[RECORDINGS].columns.model_dump(),
            },
            # The time axis the player seeks a hit to and the chunk timeline draws.
            "time": {"start": "start", "end": "end"},
            "display": {
                "title": ["title"],
                "body": "text",
                "caption": "speaker",
                "metadata": [{"field": "title", "label": "Title"}, {"field": "duration", "label": "Seconds"}],
            },
            "search": {"row_table": "segments", "fts": {"table": "segments", "column": "text"}, "filterable": ["doc_id", "speaker"]},
            # The transcript window reads `alignments`, the speakers timeline `diarization`.
            "capabilities": {"alignments": "segments.alignments", "diarization": "turns"},
        }
    )
    return DemoDataset(
        tables={
            "segments": pa.Table.from_pylist(segments, schema=segment_schema),
            "turns": pa.Table.from_pylist(turns, schema=turn_schema),
            "recordings": pa.table(documents, schema=recording_schema),
        },
        text_table="segments",
        declared=declared,
        version=RECORDINGS_VERSION,
        keys={"segments": ["doc_id", "speech_id", "chunk_id"], "turns": ["doc_id", "turn_id"], "recordings": ["doc_id"]},
    )


#: The video fixture: two films, each shot by shot, every shot :data:`SHOT_SECONDS` long with a line saying what it shows.
#: The shape each film follows moves on a path of its own, so a track drawn on it has somewhere to go.
FILMS_FIXTURE: list[dict] = [
    {
        "doc_id": "f1a07c3e9d2b4e68",
        "title": "Lastbåten lägger till 1958",
        "colour": (230, 180, 40),
        "ground": (30, 60, 90),
        "shots": ["Lastbåten glider in mot kajen.", "Båten saktar in och lägger till vid hamnen."],
    },
    {
        "doc_id": "a93e5d1f0c7b2846",
        "title": "Vagnen över bron 1964",
        "colour": (200, 70, 60),
        "ground": (70, 90, 50),
        "shots": ["En vagn rullar ut på bron.", "Vagnen når andra sidan och stannar."],
    },
]
SHOT_SECONDS = 3.0
FILM_FPS = 25
FILM_SIZE = (320, 240)
FILM_AUDIO_RATE = 48_000


def film(colour: tuple[int, int, int], ground: tuple[int, int, int], seconds: float, seed: int) -> bytes:
    """A WebM of ``seconds``: a box of ``colour`` crossing a plain ``ground`` on a gentle curve (each film its own), and
    a tone that swells and fades, VP8 and Opus through PyAV, encoded for speed rather than size."""
    width, height = FILM_SIZE
    frames = int(seconds * FILM_FPS)
    out_buffer = io.BytesIO()
    with av.open(out_buffer, mode="w", format="webm") as out:
        video = out.add_stream("libvpx", rate=FILM_FPS)
        video.width, video.height, video.pix_fmt = width, height, "yuv420p"
        video.options = {"deadline": "realtime", "cpu-used": "8", "b": "400k"}
        sound = out.add_stream("libopus", rate=FILM_AUDIO_RATE)
        sound.layout = "mono"
        for i in range(frames):
            t = i / FILM_FPS
            picture = np.empty((height, width, 3), np.uint8)
            picture[:] = ground
            x = int(16 + (width - 96) * t / seconds)
            y = int(height / 2 - 30 + 40 * math.sin(t * (1.5 + seed)))
            picture[y : y + 50, x : x + 64] = colour
            for packet in video.encode(av.VideoFrame.from_ndarray(picture, format="rgb24")):
                out.mux(packet)
        for packet in video.encode(None):
            out.mux(packet)
        count = int(seconds * FILM_AUDIO_RATE)
        tt = np.arange(count) / FILM_AUDIO_RATE
        samples = (0.3 * np.sin(2 * np.pi * (260 + 70 * seed) * tt) * (0.5 + 0.5 * np.sin(2 * np.pi * 0.8 * tt))).astype(np.float32)
        chunk = 960
        for start in range(0, count, chunk):
            frame = av.AudioFrame.from_ndarray(samples[start : start + chunk][None, :], format="flt", layout="mono")
            frame.sample_rate, frame.pts, frame.time_base = FILM_AUDIO_RATE, start, Fraction(1, FILM_AUDIO_RATE)
            for packet in sound.encode(frame):
                out.mux(packet)
        for packet in sound.encode(None):
            out.mux(packet)
    return out_buffer.getvalue()


def films_dataset() -> DemoDataset:
    """The video dataset: ``shots`` (one timed row per shot), ``films`` (one row per film, its WebM) and the
    descriptor."""
    shots = [
        {
            "doc_id": f["doc_id"],
            "speech_id": 0,
            "chunk_id": index,
            "start": index * SHOT_SECONDS,
            "end": (index + 1) * SHOT_SECONDS,
            "text": text,
            "title": f["title"],
        }
        for f in FILMS_FIXTURE
        for index, text in enumerate(f["shots"])
    ]
    shot_schema = pa.schema(
        [
            pa.field("doc_id", pa.utf8()),
            pa.field("speech_id", pa.int64()),
            pa.field("chunk_id", pa.int64()),
            pa.field("start", pa.float64()),
            pa.field("end", pa.float64()),
            pa.field("text", pa.utf8()),
            pa.field("title", pa.utf8()),
        ]
    )
    film_schema = pa.schema(
        [
            pa.field("doc_id", pa.utf8()),
            pa.field("title", pa.utf8()),
            pa.field("duration", pa.float64()),
            lance.blob_field("video"),
            pa.field("mime", pa.utf8()),
            # What one frame lasts, ``frame_num / frame_den`` seconds: the time base a label's frame numbers count in
            # (`workbench.lancekit.descriptor.TimeBaseColumns`), the frame rate the film was encoded at.
            pa.field(TIME_BASES[FILMS].columns.num, pa.int32()),
            pa.field(TIME_BASES[FILMS].columns.den, pa.int32()),
        ]
    )
    films = {
        "doc_id": [f["doc_id"] for f in FILMS_FIXTURE],
        "title": [f["title"] for f in FILMS_FIXTURE],
        "duration": [len(f["shots"]) * SHOT_SECONDS for f in FILMS_FIXTURE],
        "video": lance.blob_array([film(f["colour"], f["ground"], len(f["shots"]) * SHOT_SECONDS, i) for i, f in enumerate(FILMS_FIXTURE)]),
        "mime": ["video/webm"] * len(FILMS_FIXTURE),
        TIME_BASES[FILMS].columns.num: [TIME_BASES[FILMS].num] * len(FILMS_FIXTURE),
        TIME_BASES[FILMS].columns.den: [TIME_BASES[FILMS].den] * len(FILMS_FIXTURE),
    }
    declared = Declared.model_validate(
        {
            "identity": {"key_fields": ["doc_id", "speech_id", "chunk_id"], "doc_key": "doc_id"},
            "document": {
                "table": "films",
                "media_blob": "video",
                "kind": "video",
                "mime": "mime",
                "time_base": TIME_BASES[FILMS].columns.model_dump(),
            },
            "time": {"start": "start", "end": "end"},
            "display": {"title": ["title"], "body": "text", "metadata": [{"field": "duration", "label": "Seconds"}]},
            "search": {"row_table": "shots", "fts": {"table": "shots", "column": "text"}, "filterable": ["doc_id"]},
        }
    )
    return DemoDataset(
        tables={"shots": pa.Table.from_pylist(shots, schema=shot_schema), "films": pa.table(films, schema=film_schema)},
        text_table="shots",
        declared=declared,
    )


def letters_dataset() -> DemoDataset:
    """The text dataset: ``paragraphs`` (one row per paragraph of a letter) and the descriptor, which declares no
    document: an item of it is its text, labelled as text."""
    rows = [
        {"doc_id": letter["doc_id"], "chunk_id": index, "title": letter["title"], "text": text}
        for letter in LETTERS_FIXTURE
        for index, text in enumerate(letter["paragraphs"])
    ]
    schema = pa.schema([pa.field("doc_id", pa.utf8()), pa.field("chunk_id", pa.int64()), pa.field("title", pa.utf8()), pa.field("text", pa.utf8())])
    declared = Declared.model_validate(
        {
            "identity": {"key_fields": ["doc_id", "chunk_id"], "doc_key": "doc_id"},
            "display": {"title": ["title"], "body": "text", "metadata": []},
            "search": {"row_table": "paragraphs", "fts": {"table": "paragraphs", "column": "text"}, "filterable": ["doc_id"]},
        }
    )
    return DemoDataset(tables={"paragraphs": pa.Table.from_pylist(rows, schema=schema)}, text_table="paragraphs", declared=declared)


#: The demo datasets, by their namespace's name, and the definition of each: the one both writers write, the local seed
#: into its directory catalog (stamped, :func:`seed_dataset`) and the lakehouse loader through a catalog's doors
#: (unstamped, `scripts/load_demo_lakehouse.py`).
DATASETS: dict[str, Callable[[], DemoDataset]] = {
    PAGES: pages_dataset,
    RECORDINGS: lambda: recordings_dataset(spoken_recordings()),
    FILMS: films_dataset,
    LETTERS: letters_dataset,
}


def seed_dataset(client: LanceNamespace, namespace: list[str], dataset: DemoDataset) -> None:
    """Write ``dataset`` as a NEW set of tables in ``namespace``, its full-text index and its descriptor stamped last."""
    ensure_namespace(client, namespace)
    for name, table in dataset.tables.items():
        fresh_table(client, [*namespace, name], table)
    index_and_stamp(client, namespace, dataset.text_table, dataset.declared, positions=True)


def finds_phrases(ds: lance.LanceDataset) -> bool:
    """Whether ``ds`` holds a full-text index on ``text`` that keeps the place of each word."""
    return any(index.field_names == ["text"] and index.details.get("with_position") is True for index in ds.describe_indices())


def seed(client: LanceNamespace, warehouse: str) -> list[str]:
    """Write every demo dataset, stamped, into ``warehouse``; their ids in the catalog."""
    for name, build in DATASETS.items():
        seed_dataset(client, [warehouse, name], build())
    add_page_query_vectors(client, [warehouse, PAGES])
    add_large_sheet(client, [warehouse, PAGES])
    add_page_thumbnails(client, [warehouse, PAGES])
    add_synthetic_graph(client, [warehouse, PAGES])
    return [CATALOG_DELIMITER.join([warehouse, name]) for name in DATASETS]


#: The unstamped fixture's namespace in the archive catalog, two levels deep, and its table.
ARCHIVE_NAMESPACE = ["field", "survey"]
OBSERVATIONS = "observations"
#: The bare table's directory name under the loose root, and its table name there.
SCANS = "scans"


def _vectors(texts: Sequence[str], dim: int) -> pa.FixedSizeListArray:
    """A deterministic small embedding per text (`workbench.stand_in_vectors.hash_vector`, which the model stand-in
    answers a query with too), so similar-row queries have something to rank and an exact-text search finds its row; a
    fixture's stand-in for a model's vectors, not one."""
    values = [value for text in texts for value in hash_vector(text, dim)]
    return pa.FixedSizeListArray.from_arrays(pa.array(values, pa.float32()), dim)


#: The archive's sites, each with where it lies as a path and the port its cargo goes to next.
SITES: dict[str, tuple[str, str]] = {
    "Uppsala": ("Sverige/Svealand/Uppland/Uppsala", "Visby"),
    "Visby": ("Sverige/Götaland/Gotland/Visby", "Kalmar"),
    "Kalmar": ("Sverige/Götaland/Småland/Kalmar", "Lübeck"),
    "Luleå": ("Sverige/Norrland/Norrbotten/Luleå", "Uppsala"),
}
KINDS = ("salt i hamnen", "järn till bruket", "tull på spannmål", "fisk från kusten", "brev från landshövdingen")


def _clustered(groups: Sequence[str], texts: Sequence[str], dim: int) -> pa.FixedSizeListArray:
    """A deterministic embedding per row near its group's own point, so a projection of it shows the groups apart; a
    fixture's stand-in for a model's vectors, not one."""
    centre = {group: [(b - 128) / 32 for b in hashlib.sha256(group.encode()).digest()[:dim]] for group in set(groups)}
    values: list[float] = []
    for group, text in zip(groups, texts, strict=True):
        digest = hashlib.sha256(text.encode()).digest()
        values.extend(centre[group][i] + (digest[i] - 128) / 256 for i in range(dim))
    return pa.FixedSizeListArray.from_arrays(pa.array(values, pa.float32()), dim)


def seed_archive(root: str) -> list[str]:
    """An UNSTAMPED table in a lance-namespace directory catalog (`lance_docs/ns_catalog/catalog/dir/index.md` § V2), two
    namespace levels deep: field observations with text (a full-text index), numbers, a timestamp and a vector (a vector
    index), and the columns a person sets an atlas, a graph and a tree up on: a site and a kind (a colour), the ports a
    cargo went from and to (an edge, a sink port no row leaves from and a cargo kept at home), the observation each
    follows at its site (a reference to another row), and the place as a path. No descriptor: the workbench shows it from
    its schema alone."""
    client = lance_namespace.connect("dir", {"root": root})
    ensure_namespace(client, ARCHIVE_NAMESPACE)
    rows = [(year, site, what) for year in (1701, 1702, 1703) for site in SITES for what in KINDS]
    notes = [f"{site} {year}: {what}" for year, site, what in rows]
    count = len(notes)
    last_at: dict[str, int] = {}
    follows: list[int | None] = []
    for i, (_, site, _what) in enumerate(rows):
        follows.append(last_at.get(site))
        last_at[site] = i + 1
    table = pa.table(
        {
            "observation_id": pa.array(range(1, count + 1), pa.int64()),
            "note": pa.array(notes, pa.utf8()),
            "weight_kg": pa.array([round(12.5 + i * 3.25, 2) for i in range(count)], pa.float64()),
            "observed_at": pa.array([1_600_000_000_000_000 + i * 86_400_000_000 for i in range(count)], pa.timestamp("us", tz="UTC")),
            "tags": pa.array([["coast", "trade"] if i % 2 else ["inland"] for i in range(count)], pa.list_(pa.utf8())),
            "embedding": _clustered([site for _, site, _ in rows], notes, 16),
            "site": pa.array([site for _, site, _ in rows], pa.utf8()),
            "kind": pa.array([what.split(" ")[0] for _, _, what in rows], pa.utf8()),
            "shipped_from": pa.array([site for _, site, _ in rows], pa.utf8()),
            "shipped_to": pa.array([site if what.startswith("brev") else SITES[site][1] for _, site, what in rows], pa.utf8()),
            "follows": pa.array(follows, pa.int64()),
            "place": pa.array([SITES[site][0] for _, site, _ in rows], pa.utf8()),
        }
    )
    table_id = [*ARCHIVE_NAMESPACE, OBSERVATIONS]
    ds = fresh_table(client, table_id, table)
    ds.create_scalar_index("note", "INVERTED")
    lance.dataset(namespace_client=client, table_id=table_id).create_index("embedding", "IVF_FLAT", num_partitions=1, metric="cosine")
    return [CATALOG_DELIMITER.join(ARCHIVE_NAMESPACE)]


#: The scan the last scan cites, which the archive does not hold.
LOST_SCAN = "Bouppteckningar 1699"


def seed_loose(root: str) -> str:
    """A bare Lance table at ``<root>/scans.lance``, read by path: text, numbers, a timestamp, a vector, an image in a
    blob column, the collection each scan is filed under as a path and the scan it cites (one of them a scan it does not
    hold), with no index and no descriptor. Its path, the URI a `tables` source names."""
    titles = [document["title"] for document in DOCUMENTS]
    images = [page_image(title, 0) for title in titles]
    schema = pa.schema(
        [
            pa.field("scan", pa.utf8()),
            pa.field("pages", pa.int32()),
            pa.field("scanned_at", pa.timestamp("ms")),
            pa.field("embedding", pa.list_(pa.float32(), 8)),
            lance.blob_field("image"),
            pa.field("collection", pa.utf8()),
            pa.field("cites", pa.utf8()),
        ]
    )
    table = pa.table(
        {
            "scan": titles,
            "pages": [len(document["pages"]) for document in DOCUMENTS],
            "scanned_at": [1_700_000_000_000 + i * 3_600_000 for i in range(len(titles))],
            "embedding": _vectors(titles, 8),
            "image": lance.blob_array(images),
            "collection": [f"Arkivet/Handlingar/{title.split()[-1][:2]}00-talet" for title in titles],
            # Each scan cites the one before it, and the last a scan the archive does not hold: an orphan in a tree of
            # citations, and a reference that matches no row in their graph.
            "cites": [None, *titles[:-2], LOST_SCAN],
        },
        schema=schema,
    )
    path = os.path.join(root, f"{SCANS}.lance")
    os.makedirs(root, exist_ok=True)
    lance.write_dataset(table, path, mode="overwrite", data_storage_version="2.2", enable_stable_row_ids=True)
    return path


#: Where each demo dataset's marker lives under the root: one file per dataset, written once its tables are on the disk.
#: Its presence is what ``--once`` reads, so a dataset this seeder learns later is written into a volume an earlier run
#: filled, and the datasets already there are left as they are.
SEEDED_MARKERS = ".seeded.d"


def mark_seeded(root: str, dataset: str) -> None:
    """Record that ``dataset``'s tables under ``root`` were written, by a rename, so a seed cut short leaves no marker.

    The tree is flushed to the disk before the marker is, and the marker's rename after it: a node that crashes cannot
    leave a marker standing over tables still in its page cache."""
    os.sync()
    markers = os.path.join(root, SEEDED_MARKERS)
    os.makedirs(markers, exist_ok=True)
    pending = os.path.join(markers, f"{dataset}.pending")
    with open(pending, "w", encoding="utf-8") as marker:
        marker.write("seeded by scripts/seed_demo_corpus.py\n")
        marker.flush()
        os.fsync(marker.fileno())
    os.replace(pending, os.path.join(markers, dataset))
    directory = os.open(markers, os.O_RDONLY)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)


def is_seeded(root: str, dataset: str) -> bool:
    return os.path.isfile(os.path.join(root, SEEDED_MARKERS, dataset))


@contextlib.contextmanager
def seeding(root: str) -> Generator[None]:
    """Hold the root's seed lock (an exclusive ``flock`` on ``<root>/.seeding.lock``) for the whole run: a second Job
    started while one runs waits for it, then finds its markers and writes only what is still missing. The markers
    themselves are written by an atomic rename (`mark_seeded`), so a run cut short leaves none half-written."""
    os.makedirs(root, exist_ok=True)
    with open(os.path.join(root, ".seeding.lock"), "a", encoding="utf-8") as lock:
        fcntl.flock(lock.fileno(), fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(lock.fileno(), fcntl.LOCK_UN)


def _print_tables(client: LanceNamespace, dataset: str) -> None:
    namespace = dataset.split(CATALOG_DELIMITER)
    for name in sorted(client.list_tables(ListTablesRequest(id=namespace)).tables or []):
        ds = lance.dataset(namespace_client=client, table_id=[*namespace, name])
        print(f"  {dataset}${name}: {ds.count_rows()} rows, v{ds.version}")


def main() -> None:
    """Seed every demo source under one root: the stamped datasets in ``<root>/lakehouse`` (a directory catalog standing
    in for a lakehouse), an unstamped table in ``<root>/archive`` and a bare table at ``<root>/loose/scans.lance``, the
    three the local stack declares (`scripts/local-sources.json`).

    With ``--once`` (the chart's demo Job, `chart/templates/demo.yaml`), each dataset a completed seed already wrote (its
    marker under ``<root>/.seeded.d``) is left as it is and every other is written, so a release installed or upgraded from
    git converges: it adds a dataset this seeder learned since, and changes one that is there only in place, by a step of
    its own, so every item a person's annotations name is still there. A dataset whose seed was cut short (no marker) is
    written again from nothing, which every table's drop-and-create makes safe. Without ``--once`` every table is
    rewritten, as the local stack wants on each start."""
    args = sys.argv[1:]
    once = args[:1] == ["--once"]
    if once:
        args = args[1:]
    if len(args) != 1:
        raise SystemExit("usage: seed_demo_corpus.py [--once] <root>")
    root = args[0]
    properties = {"root": os.path.join(root, "lakehouse")}
    client = lance_namespace.connect("dir", properties)
    stamped = {name: (build, [DEFAULT_WAREHOUSE, name]) for name, build in DATASETS.items()}
    # Every dataset, by its marker's name, and how to write it.
    writers: dict[str, Callable[[], str]] = {
        **{f"lakehouse-{name}": partial(_seed_stamped, client, build, namespace) for name, (build, namespace) in stamped.items()},
        "archive": lambda: f"archive {', '.join(seed_archive(os.path.join(root, 'archive')))} (no descriptor)",
        "loose": lambda: f"{seed_loose(os.path.join(root, 'loose'))} (a bare table)",
        # After the corpus itself: a volume whose corpus an earlier seeder wrote gains the columns in place.
        PAGE_SAMPLING_MARKER: partial(_seed_page_sampling, client, [DEFAULT_WAREHOUSE, PAGES]),
        PAGE_VECTORS_MARKER: partial(_seed_page_query_vectors, client, [DEFAULT_WAREHOUSE, PAGES]),
        TIME_BASES_MARKER: partial(_seed_time_bases, client, DEFAULT_WAREHOUSE),
        # After the time bases, so the recordings hold every column of their definition.
        SPEECH_MARKER: partial(_seed_speech, client, [DEFAULT_WAREHOUSE, RECORDINGS]),
        # After the corpus's columns, so the sheet's page carries every column the table holds.
        LARGE_SHEET_MARKER: partial(_seed_large_sheet, client, [DEFAULT_WAREHOUSE, PAGES]),
        # After the large sheet, so its page has one too.
        PAGE_THUMBNAILS_MARKER: partial(_seed_page_thumbnails, client, [DEFAULT_WAREHOUSE, PAGES]),
        GRAPH_MARKER: partial(_seed_synthetic_graph, client, [DEFAULT_WAREHOUSE, PAGES]),
        # After the large sheet, so an index built again covers its page.
        PHRASES_MARKER: partial(_seed_phrases, client, DEFAULT_WAREHOUSE),
    }
    if once:
        with seeding(root):
            _write(root, writers, once=True)
    else:
        _write(root, writers, once=False)


#: The marker of the page corpus's sampling columns, a step of its own after the corpus's.
PAGE_SAMPLING_MARKER = f"lakehouse-{PAGES}-sampling"


def _seed_page_sampling(client: LanceNamespace, namespace: list[str]) -> str:
    wrote = add_page_sampling(client, namespace)
    return f"lakehouse {CATALOG_DELIMITER.join(namespace)} sampling columns ({'added to its rows' if wrote else 'already there'})"


#: The marker of the page corpus's query vectors, a step of its own after its sampling columns'.
PAGE_VECTORS_MARKER = f"lakehouse-{PAGES}-vectors"


def _seed_page_query_vectors(client: LanceNamespace, namespace: list[str]) -> str:
    wrote = add_page_query_vectors(client, namespace)
    return f"lakehouse {CATALOG_DELIMITER.join(namespace)} query vectors ({'added to its rows' if wrote else 'already there'})"


#: The page corpus's large picture: a document of one sheet, a chart in the corpus's own shipping topic. 20000 x 14000 is
#: wider than the GB10's `maxTextureDimension2D` (16384), and its texels with their mipmaps (20000 x 14000 x 4 x 4/3,
#: about 1.49 GB) pass the image stage's 1 GiB (`frontend/packages/image/src/stage/picture.ts`, `PICTURE_BYTES`), so the
#: stage must decode it smaller, to 16384 x 11468, and say "Shown at 16384 x 11468 of 20000 x 14000 pixels": both of its
#: checks refuse it at once. It is also the size #65's readings opened (`docs/PERFORMANCE.md`), so the live sheet and
#: those readings are the same case. One sheet is enough: a picture under 16384 a side but past 1 GiB would exercise the
#: byte check alone, which the browser suite already does with the bound lowered.
LARGE_SHEET: dict[str, Any] = {
    "doc_id": "c5d17e0a3f9b2864",
    "title": "Karta af Hamnen och Farleden 1705",
    "pages": ["Karta över hamnen och farleden med djuplodningar, skär och fyrar, ritad i stort format."],
    "topics": [("Sjöfart", "Kartor")],
}
LARGE_SHEET_SIZE = (20_000, 14_000)
#: Its gallery tile's longer side, the same sheet made small (never decoded from the large one).
LARGE_SHEET_THUMB = 240
#: Its point in the atlas, a cluster of its own at the centre, apart from the three volumes on the unit circle.
LARGE_SHEET_XY = (0.0, 0.0)

#: The marker of the page corpus's large sheet, a step of its own after the corpus's columns.
LARGE_SHEET_MARKER = f"lakehouse-{PAGES}-large-sheet"


def _large_sheet_missing(client: LanceNamespace, namespace: list[str]) -> list[str]:
    """The tables of the page corpus under ``namespace`` that do not yet hold the large sheet as `add_large_sheet` writes
    it: its page in ``chunks`` with every index covering it, its document in ``documents``, its page in ``kg_chunks``,
    and its leaf in ``topics``."""
    doc = eq("doc_id", LARGE_SHEET["doc_id"])
    missing: list[str] = []
    chunks = lance.dataset(namespace_client=client, table_id=[*namespace, "chunks"])
    if chunks.count_rows(filter=doc) == 0 or not indexes_cover(chunks):
        missing.append("chunks")
    missing.extend(
        table for table in ("documents", "kg_chunks") if lance.dataset(namespace_client=client, table_id=[*namespace, table]).count_rows(filter=doc) == 0
    )
    if lance.dataset(namespace_client=client, table_id=[*namespace, "topics"]).to_table().to_pylist() != _topics([*DOCUMENTS, LARGE_SHEET]).to_pylist():
        missing.append("topics")
    return missing


def add_large_sheet(client: LanceNamespace, namespace: list[str]) -> list[str]:
    """Give the page corpus under ``namespace`` its large sheet (:data:`LARGE_SHEET`) where a table lacks it: its page
    appended to ``chunks`` (Lance's `insert`, with every column the table holds, its query vector among them) and the
    table's indexes brought over it (`optimize_indices`: `lance_docs` guide/full_text_search.md, "dataset.insert(new_rows)"
    then "dataset.optimize.optimize_indices"), its document and its graph chunk appended, and the topic tree's one row
    replaced by one that counts it (`merge_insert` on ``layers``). The rows already there keep their keys, row ids and
    data files, so the items sent from them stay valid. The tables it wrote to."""
    missing = _large_sheet_missing(client, namespace)
    if not missing:
        return []
    doc = eq("doc_id", LARGE_SHEET["doc_id"])
    # Drawn at most once, and only for a table that lacks the sheet's picture (not for an index left behind).
    picture = cache(partial(sheet_image, LARGE_SHEET["title"], *LARGE_SHEET_SIZE))
    if "chunks" in missing:
        chunks = lance.dataset(namespace_client=client, table_id=[*namespace, "chunks"])
        if chunks.count_rows(filter=doc) == 0:
            page = _pages_table([_page_row(LARGE_SHEET, 0, picture(), LARGE_SHEET_XY, len(DOCUMENTS))])
            if QUERY_VECTOR_COLUMN in chunks.schema.names:
                page = page.append_column(QUERY_VECTOR_COLUMN, _page_query_vectors(page).column(QUERY_VECTOR_COLUMN))
            chunks.insert(page.select(chunks.schema.names))
        lance.dataset(namespace_client=client, table_id=[*namespace, "chunks"]).optimize.optimize_indices()
    if "documents" in missing:
        thumb = sheet_thumbnail(LARGE_SHEET["title"], LARGE_SHEET_SIZE, LARGE_SHEET_THUMB)
        lance.dataset(namespace_client=client, table_id=[*namespace, "documents"]).insert(_documents_table([LARGE_SHEET], [picture()], [thumb]))
    if "kg_chunks" in missing:
        kg_chunks = lance.dataset(namespace_client=client, table_id=[*namespace, "kg_chunks"])
        kg_chunks.insert(pa.Table.from_pylist([_kg_chunk(LARGE_SHEET, 0)], schema=kg_chunks.schema))
    if "topics" in missing:
        topics = lance.dataset(namespace_client=client, table_id=[*namespace, "topics"])
        topics.merge_insert("layers").when_matched_update_all().when_not_matched_insert_all().execute(_topics([*DOCUMENTS, LARGE_SHEET]))
    return missing


def _seed_large_sheet(client: LanceNamespace, namespace: list[str]) -> str:
    wrote = add_large_sheet(client, namespace)
    return f"lakehouse {CATALOG_DELIMITER.join(namespace)} large sheet ({'added to ' + ', '.join(wrote) if wrote else 'already there'})"


#: The page corpus's columns of thumbnails, one of each page beside its picture: plain inline binary, which is what Lance
#: keeps really small blobs in (`lance_docs` guide/blob.md § When to Use a Blob Column vs. Inline Binary).
PAGE_THUMBNAILS = {"thumbnail": "thumb", "thumbnail_mime": "thumb_mime"}
#: A page's thumbnail is at most this many pixels a side: more than the largest place that shows it, a project's quick view
#: (454 css px wide on a page of 1600), and over twice a tile's (246), so a tile is sharp at two device pixels to one.
PAGE_THUMBNAIL_SIDE = 800

#: The marker of the page corpus's thumbnails, a step of its own after its large sheet's.
PAGE_THUMBNAILS_MARKER = f"lakehouse-{PAGES}-thumbnails"


def _page_thumbnail(doc_id: str, page_no: int) -> bytes | None:
    """A page drawn small, or none for a page this seeder did not draw."""
    if doc_id == LARGE_SHEET["doc_id"]:
        return sheet_thumbnail(LARGE_SHEET["title"], LARGE_SHEET_SIZE, PAGE_THUMBNAIL_SIDE)
    title = next((d["title"] for d in DOCUMENTS if d["doc_id"] == doc_id), None)
    return None if title is None else thumbnail(title, page_no, (PAGE_THUMBNAIL_SIDE, PAGE_THUMBNAIL_SIDE))


def _page_thumbnail_columns(batch: pa.RecordBatch | pa.Table) -> pa.RecordBatch:
    """A batch of pages' thumbnails and their media types."""
    pages = zip(batch.column("doc_id").to_pylist(), batch.column("chunk_id").to_pylist(), strict=True)
    thumbs = [_page_thumbnail(doc_id, page_no) for doc_id, page_no in pages]
    return pa.RecordBatch.from_pydict(
        {
            PAGE_THUMBNAILS["thumbnail"]: pa.array(thumbs, pa.binary()),
            PAGE_THUMBNAILS["thumbnail_mime"]: pa.array([None if thumb is None else "image/png" for thumb in thumbs], pa.utf8()),
        }
    )


def add_page_thumbnails(client: LanceNamespace, namespace: list[str]) -> bool:
    """Give the page corpus a thumbnail of each page and declare them, where it lacks either: columns added to the rows that
    are there, as `add_page_sampling`. Whether it wrote."""
    table_id = [*namespace, "chunks"]
    ds = lance.dataset(namespace_client=client, table_id=table_id)
    lacking = not set(PAGE_THUMBNAILS.values()) <= set(ds.schema.names)
    if lacking:
        ds.add_columns(_page_thumbnail_columns, read_columns=["doc_id", "chunk_id"])
    stamped = json.loads((ds.schema.metadata or {})[DESCRIPTOR_METADATA_KEY])
    if stamped.get("frames") == PAGE_THUMBNAILS:
        return lacking
    # A stamp carries its searches as `searches`, and `search` as a computed copy of the first, which is dropped here.
    kept = {key: value for key, value in stamped.items() if key != "search"}
    declared = Declared.model_validate(kept | {"frames": PAGE_THUMBNAILS})
    lance.dataset(namespace_client=client, table_id=table_id).update_schema_metadata({DESCRIPTOR_METADATA_KEY.decode(): declared.model_dump_json()})
    return True


def _seed_page_thumbnails(client: LanceNamespace, namespace: list[str]) -> str:
    wrote = add_page_thumbnails(client, namespace)
    return f"lakehouse {CATALOG_DELIMITER.join(namespace)} page thumbnails ({'added to its rows' if wrote else 'already there'})"


#: The marker of the page corpus's synthetic graph, a step of its own after the corpus's; its version names it, so a new
#: version of the graph is written into a volume holding an earlier one.
GRAPH_MARKER = f"lakehouse-{PAGES}-graph-v{GRAPH_VERSION}"


def _seed_synthetic_graph(client: LanceNamespace, namespace: list[str]) -> str:
    wrote = add_synthetic_graph(client, namespace)
    counts = ", ".join(f"{table.num_rows:,} {name.removeprefix('kg_')}" for name, table in synthetic_graph().items())
    return f"lakehouse {CATALOG_DELIMITER.join(namespace)} synthetic graph v{GRAPH_VERSION}, {counts} ({'written' if wrote else 'already there'})"


class DemoTimeBase(BaseModel):
    """A timed demo dataset's time base: the documents table that holds it, the table its stamp is on, the two int32
    columns, and the value every one of its documents holds, one sample or frame lasting ``num / den`` seconds."""

    table: str
    stamped: str
    columns: TimeBaseColumns
    num: int
    den: int


#: The recordings' and the films' time bases, the one definition their tables, their stamps and the step that adds them
#: to a volume an earlier seeder wrote all read: a sample at the WAVs' rate, a frame at the films' encoded rate.
TIME_BASES: dict[str, DemoTimeBase] = {
    RECORDINGS: DemoTimeBase(table="recordings", stamped="segments", columns=TimeBaseColumns(num="sample_num", den="sample_den"), num=1, den=SAMPLE_RATE),
    FILMS: DemoTimeBase(table="films", stamped="shots", columns=TimeBaseColumns(num="frame_num", den="frame_den"), num=1, den=FILM_FPS),
}

#: The marker of the recordings' and the films' time bases, a step of its own after their datasets'.
TIME_BASES_MARKER = "lakehouse-time-bases"


def add_time_bases(client: LanceNamespace, warehouse: str) -> list[str]:
    """Give each timed dataset under ``warehouse`` its time base and declare it, where it lacks either: two int32 columns
    added to the documents that are there (Lance's `add_columns` with a SQL literal for every row, `lance_docs`
    guide/data_evolution.md "With data backfill"; ``CAST(n AS INT)`` is an int32, measured on pylance 15.0.0), so the
    documents keep their keys and versions and the items sent from them stay valid, and the stamp's document binding
    naming them. The datasets it wrote to."""
    wrote: list[str] = []
    for name, base in TIME_BASES.items():
        namespace = [warehouse, name]
        documents = lance.dataset(namespace_client=client, table_id=[*namespace, base.table])
        changed = False
        if missing := [c for c in (base.columns.num, base.columns.den) if c not in documents.schema.names]:
            values = {base.columns.num: base.num, base.columns.den: base.den}
            documents.add_columns({column: f"CAST({values[column]} AS INT)" for column in missing})
            changed = True
        stamped = lance.dataset(namespace_client=client, table_id=[*namespace, base.stamped])
        stamp = json.loads((stamped.schema.metadata or {})[DESCRIPTOR_METADATA_KEY])
        if isinstance(document := stamp.get("document"), dict) and document.get("time_base") is None:
            # A stamp carries its searches as `searches`, and `search` as a computed copy of the first, which is dropped here.
            kept = {key: value for key, value in stamp.items() if key != "search"}
            declared = Declared.model_validate(kept | {"document": document | {"time_base": base.columns.model_dump()}})
            stamped.update_schema_metadata({DESCRIPTOR_METADATA_KEY.decode(): declared.model_dump_json()})
            changed = True
        if changed:
            wrote.append(CATALOG_DELIMITER.join(namespace))
    return wrote


def _seed_time_bases(client: LanceNamespace, warehouse: str) -> str:
    wrote = add_time_bases(client, warehouse)
    return f"lakehouse time bases ({'added to ' + ', '.join(wrote) if wrote else 'already there'})"


#: The marker of the recordings' speech, a step of its own after their dataset's; the definition's version names it.
SPEECH_MARKER = f"lakehouse-{RECORDINGS}-v{RECORDINGS_VERSION}"


def add_speech(client: LanceNamespace, namespace: list[str]) -> list[str]:
    """Give the recordings under ``namespace`` the voices of their definition, and each segment and turn the moments they
    are said at, where a table does not have them or an index is behind its rows. The tables it wrote to."""
    dataset = DATASETS[RECORDINGS]()
    wrote: list[str] = []
    for name, data in dataset.tables.items():
        told = [field.name for field in data.schema if not isinstance(field.type, pa.BaseExtensionType)]
        order = [(key, "ascending") for key in dataset.keys[name]]
        table = lance.dataset(namespace_client=client, table_id=[*namespace, name])
        held = table.to_table(columns=told).sort_by(order)
        if not (held.equals(data.select(told).sort_by(order)) and indexes_cover(table)):
            renew_table(client, [*namespace, name], data, dataset.keys[name])
            wrote.append(name)
    return wrote


def _seed_speech(client: LanceNamespace, namespace: list[str]) -> str:
    wrote = add_speech(client, namespace)
    return f"lakehouse {CATALOG_DELIMITER.join(namespace)} speech ({'written to ' + ', '.join(wrote) if wrote else 'already there'})"


#: The marker of the text indexes that find phrases, a step of its own after their datasets'.
PHRASES_MARKER = "lakehouse-phrases"


def _seed_phrases(client: LanceNamespace, warehouse: str) -> str:
    """Build each demo text index under ``warehouse`` again where it cannot find a phrase."""
    wrote: list[str] = []
    for name in DATASETS:
        namespace = [warehouse, name]
        for table in sorted(client.list_tables(ListTablesRequest(id=namespace)).tables or []):
            ds = lance.dataset(namespace_client=client, table_id=[*namespace, table])
            if any(index.field_names == ["text"] for index in ds.describe_indices()) and not finds_phrases(ds):
                ds.create_scalar_index("text", "INVERTED", with_position=True)
                wrote.append(CATALOG_DELIMITER.join([*namespace, table]))
    return f"lakehouse text indexes that find phrases ({'built again on ' + ', '.join(wrote) if wrote else 'already there'})"


def _write(root: str, writers: Mapping[str, Callable[[], str]], *, once: bool) -> None:
    """Write each dataset (with ``once``, each one with no marker) and mark it written."""
    written = 0
    for name, write in writers.items():
        if once and is_seeded(root, name):
            continue
        print(f"seeded {write()}")
        mark_seeded(root, name)
        written += 1
    if once and written == 0:
        print(f"{root} holds every demo dataset ({SEEDED_MARKERS}): nothing written")


def _seed_stamped(client: LanceNamespace, build: Callable[[], DemoDataset], namespace: list[str]) -> str:
    seed_dataset(client, namespace, build())
    dataset = CATALOG_DELIMITER.join(namespace)
    _print_tables(client, dataset)
    return f"lakehouse {dataset}"


if __name__ == "__main__":
    main()
