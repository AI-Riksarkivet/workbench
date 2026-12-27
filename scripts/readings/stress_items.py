"""Stress items for the performance readout (#51): a project on the LOCAL stack whose items carry many annotations.

    uv run python scripts/readings/stress_items.py [--base http://127.0.0.1:8700] [--sizes 50,500,5000] [--sheet 10000]

What it makes, through the annotator's own doors as any client would (sign-in off, as `make local` runs it), never by
writing to a database and never on a cluster or a lakehouse:

- one project in the local organisation, `perf-stress`, opened for labeling. A later run finds it and adds only what it
  lacks: each item has a task id of its own (`<project>-p<size>`, `<project>-video`, `<project>-sheet`), which a send of
  it again leaves as it is, and an item whose work already holds its annotations is not imported into again. Nothing
  here deletes: the annotator has no door that removes a project, so a stress project is put away by freezing and
  archiving it on its Settings tab, after which the next run makes a new one;
- one picture item per size, pages of the demo corpus (`lake~demo$corpus`), each claimed and given that many annotations
  by the import door (`POST /tasks/{id}/import`, Arrow IPC in the canonical annotations schema): a mix of boxes,
  polygons (one in twenty with hundreds of vertices) and brush masks (run lengths over their box, label format 4);
- one video item, a film of the demo (`lake~demo$films`), with tracks of keyframed boxes over its whole length;
- one large sheet, the demo corpus's 20000 x 14000 chart, with the same mix over all of it (`--sheet`, 0 leaves it out).

Every item stays within the draft's caps (10,000 shapes and 8 MiB, `annotator.state.store`): the script builds the draft
the annotator would store, by the annotator's own import, and refuses a size past them before sending anything. It prints
what it made and the address of each item's labeling canvas with `perf=1`. An item whose work holds a different number of
annotations than asked (another `--seed`, `--sizes` or `--sheet` on an earlier run) is refused by name, never added to.

The picture's and the film's sizes are read from the media itself (a signed link from the viewer), so the shapes fall on
the picture whatever the demo seeds.
"""

from __future__ import annotations

import argparse
import io
import math
import random
import sys
from fractions import Fraction
from typing import NoReturn
from urllib.parse import quote, urlparse

import av
import httpx
import numpy as np
import pyarrow as pa
import pycocotools.mask as coco
from PIL import Image, ImageDraw
from pydantic import BaseModel

from annotator.projects.imports import shapes_from_ipc
from annotator.projects.label_format import LABEL_FORMAT_VERSION
from annotator.projects.models import Draft
from annotator.state.store import MAX_DRAFT_BYTES, MAX_DRAFT_SHAPES
from annotator.text import storable_json
from workbench.media_time import TimeBase


PAGES = "lake~demo$corpus"
FILMS = "lake~demo$films"
#: The demo corpus's large sheet, a document of one page (`scripts/seed_demo_corpus.py`'s `LARGE_SHEET`).
SHEET = "c5d17e0a3f9b2864"
ORG = "local"

#: The import's columns, declared: `pa.Table.from_pylist` would infer them from the first row and drop the rest.
SCHEMA = pa.schema(
    [
        ("shape_type", pa.string()),
        ("label", pa.string()),
        ("x", pa.float32()),
        ("y", pa.float32()),
        ("width", pa.float32()),
        ("height", pa.float32()),
        ("polygon", pa.list_(pa.float32())),
        ("mask", pa.string()),
        ("mask_height", pa.int32()),
        ("mask_width", pa.int32()),
        ("group", pa.string()),
        ("time_start", pa.int64()),
        ("time_end", pa.int64()),
        ("time_base_num", pa.int32()),
        ("time_base_den", pa.int32()),
    ]
)

LABELS = ("text", "figure", "stamp", "signature", "margin note")


#: The one stress project's slug: a run finds the project by it.
SLUG = "perf-stress"

# A picture is opened for its size alone, never decoded here, and the large sheet's is past Pillow's bound on one it would.
Image.MAX_IMAGE_PIXELS = None


class StressItem(BaseModel):
    """One item to make: its name in its task's id, the dataset row it is, how it is sent, the rows imported into its
    draft, and what it holds."""

    name: str
    key: str
    dataset: str
    kind: str
    width: int
    height: int
    rows: list[dict]
    what: str


def fail(message: str) -> NoReturn:
    print(f"stress_items: {message}", file=sys.stderr)
    sys.exit(1)


def check(response: httpx.Response, what: str) -> dict:
    if response.status_code >= 400:
        fail(f"{what} was refused: {response.status_code} {response.text[:400]}")
    return response.json()


def rows_of(response: httpx.Response, what: str) -> list[dict]:
    """A data door's rows: the viewer answers them as an Arrow IPC stream (`docs/design/data-path.md` §5)."""
    if response.status_code >= 400:
        fail(f"{what} was refused: {response.status_code} {response.text[:400]}")
    return pa.ipc.open_stream(response.content).read_all().to_pylist()


def media_bytes(viewer: httpx.Client, dataset: str, item: dict) -> bytes:
    """A medium's bytes, read through a signed link as the app reads them."""
    signed = check(viewer.post("/api/signed-media", json={"dataset": dataset, "items": [item]}), "signing a media link")
    url = signed["urls"][0]["url"]
    if not url:
        fail(f"the viewer signed no link for {item}: {signed['urls'][0]['detail']}")
    # The link is a path under the viewer's own public base, which this client is already at.
    body = viewer.get(url.removeprefix("/api/viewer"))
    if body.status_code >= 400:
        fail(f"reading {item} failed: {body.status_code}")
    return body.content


def picture_size(viewer: httpx.Client, doc_id: str, keys: list[int]) -> tuple[int, int]:
    data = media_bytes(viewer, PAGES, {"role": "frame", "doc_id": doc_id, "keys": [str(key) for key in keys]})
    with Image.open(io.BytesIO(data)) as image:
        return image.size


def mask_counts(rng: random.Random, width: int, height: int) -> str:
    """A brushed blob, a few overlapping discs over a `width` x `height` picture, as its run lengths: COCO's compressed
    counts, as pycocotools writes them (`docs/PUBLISHED-LABELS.md` § Masks)."""
    image = Image.new("L", (width, height), 0)
    draw = ImageDraw.Draw(image)
    size = min(width, height)
    for _ in range(rng.randint(3, 7)):
        r = rng.uniform(size * 0.12, size * 0.3)
        cx, cy = rng.uniform(r, width - r), rng.uniform(r, height - r)
        draw.ellipse([cx - r, cy - r, cx + r, cy + r], fill=255)
    covered = np.asfortranarray((np.asarray(image) > 0).astype(np.uint8))
    return coco.encode(covered)["counts"].decode()


def polygon(rng: random.Random, cx: float, cy: float, radius: float, vertices: int) -> list[float]:
    """A star-ish closed outline of `vertices` points around (cx, cy)."""
    points: list[float] = []
    for i in range(vertices):
        a = 2 * math.pi * i / vertices
        r = radius * rng.uniform(0.55, 1.0)
        points += [cx + r * math.cos(a), cy + r * math.sin(a)]
    return points


def picture_rows(rng: random.Random, n: int, width: int, height: int, *, whole: bool = False) -> tuple[list[dict], dict[str, int]]:
    """`n` annotations over a `width` x `height` picture: 55 % boxes, 30 % polygons, 15 % masks of 48 x 48. `whole` puts
    every coordinate on a whole pixel and gives a mask its box's own pixels, as the brush draws one. The large sheet's are
    whole: with fractions, stored to seventeen digits each, 10,000 labels weigh 1.8 KB past the draft's 8 MiB."""
    rows: list[dict] = []
    made = {"boxes": 0, "polygons": 0, "polygon vertices": 0, "masks": 0}
    side = max(8.0, min(width, height) / max(4.0, math.sqrt(n)) * 1.6)
    for i in range(n):
        w = rng.uniform(side * 0.4, side)
        h = rng.uniform(side * 0.3, side)
        x = rng.uniform(0, max(1.0, width - w))
        y = rng.uniform(0, max(1.0, height - h))
        if whole:
            x, y, w, h = (float(round(v)) for v in (x, y, w, h))
        row = {"label": LABELS[i % len(LABELS)], "x": x, "y": y, "width": w, "height": h}
        kind = rng.random()
        if kind < 0.55:
            row["shape_type"] = "bbox"
            made["boxes"] += 1
        elif kind < 0.85:
            vertices = rng.randint(150, 400) if rng.random() < 0.05 else rng.randint(5, 16)
            row["shape_type"] = "polygon"
            points = polygon(rng, x + w / 2, y + h / 2, min(w, h) / 2, vertices)
            row["polygon"] = [float(round(v)) for v in points] if whole else points
            made["polygons"] += 1
            made["polygon vertices"] += vertices
        else:
            row["shape_type"] = "mask"
            across, down = (int(w), int(h)) if whole else (48, 48)
            row["mask"], row["mask_height"], row["mask_width"] = mask_counts(rng, across, down), down, across
            made["masks"] += 1
        rows.append(row)
    return rows, made


def video_rows(rng: random.Random, tracks: int, keyframes: int, width: int, height: int, frames: int, rate: Fraction) -> list[dict]:
    """`tracks` tracks of `keyframes` boxes each, wandering over the picture across the film's `frames` frames, each
    keyframe on a frame by its number at the film's frame `rate` (`docs/PUBLISHED-LABELS.md` § Time)."""
    base = 1 / rate
    rows: list[dict] = []
    for t in range(tracks):
        w, h = rng.uniform(width * 0.06, width * 0.2), rng.uniform(height * 0.06, height * 0.2)
        x, y = rng.uniform(0, width - w), rng.uniform(0, height - h)
        for k in range(keyframes):
            x = min(max(0.0, x + rng.uniform(-8, 8)), width - w)
            y = min(max(0.0, y + rng.uniform(-8, 8)), height - h)
            rows.append(
                {
                    "shape_type": "bbox",
                    "label": LABELS[t % len(LABELS)],
                    "group": f"track-{t + 1}",
                    "time_start": (frames - 1) * k // max(1, keyframes - 1),
                    "time_end": (frames - 1) * k // max(1, keyframes - 1),
                    "time_base_num": base.numerator,
                    "time_base_den": base.denominator,
                    "x": x,
                    "y": y,
                    "width": w,
                    "height": h,
                }
            )
    return rows


def key(row: dict) -> str:
    """A row's key as the app sends it: its key fields' values, each percent-encoded, joined by `/`."""
    return "/".join(quote(str(row[f]), safe="") for f in ("doc_id", "speech_id", "chunk_id"))


def ipc(rows: list[dict]) -> bytes:
    table = pa.Table.from_pylist(rows, schema=SCHEMA)
    sink = pa.BufferOutputStream()
    with pa.ipc.new_stream(sink, SCHEMA) as writer:
        writer.write_table(table)
    return sink.getvalue().to_pybytes()


def within_caps(rows: list[dict], what: str, time_base: TimeBase | None = None) -> None:
    """Refuse `rows` when the draft the annotator would store of them is past its caps: the document its import builds
    (`shapes_from_ipc`, at the item's `time_base`), weighed as it is written (`annotator.state.store`), about twice what is
    sent. The ids stand in for the item's own, of their length."""
    shapes, links = shapes_from_ipc(ipc(rows), max_bytes=4 * MAX_DRAFT_BYTES, time_base=time_base)
    ids = "0" * 32
    draft = Draft(task_id=ids, project_id=ids, author=ids, shapes=shapes, links=links, revision=1, origin="import", format_version=LABEL_FORMAT_VERSION)
    size = len(storable_json(what, draft.model_dump(mode="json")).encode())
    if len(shapes) > MAX_DRAFT_SHAPES or size > MAX_DRAFT_BYTES:
        fail(f"{what}: {len(shapes):,} shapes in {size:,} bytes is past the draft's caps ({MAX_DRAFT_SHAPES:,} shapes, {MAX_DRAFT_BYTES:,} bytes)")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--base", default="http://127.0.0.1:8700", help="the local stack's edge (default %(default)s)")
    parser.add_argument("--sizes", default="50,500,5000", help="annotations per picture item (default %(default)s)")
    parser.add_argument("--tracks", type=int, default=20, help="tracks on the video item (default %(default)s)")
    parser.add_argument("--keyframes", type=int, default=30, help="keyframes per track (default %(default)s)")
    parser.add_argument("--sheet", type=int, default=MAX_DRAFT_SHAPES, help="annotations on the large sheet, 0 to leave it out (default %(default)s)")
    parser.add_argument("--seed", type=int, default=51)
    args = parser.parse_args()

    # The local stack only: it listens on the loopback with sign-in off, and nothing here may reach anything else.
    host = urlparse(args.base).hostname
    if host not in {"127.0.0.1", "localhost", "::1"}:
        fail(f"{args.base} is not the loopback: this script makes items on the local stack only")
    sizes = [int(s) for s in args.sizes.split(",") if s.strip()]
    # Reproducible geometry, not secrecy: the same seed makes the same items.
    rng = random.Random(args.seed)  # noqa: S311

    edge = httpx.Client(base_url=args.base, timeout=120)
    config = check(edge.get("/config.json"), "reading the app's config")
    if config.get("signIn") is not False:
        fail("the stack at that address signs people in: this script is for the local stack, which does not")
    viewer = httpx.Client(base_url=f"{args.base}/api/viewer", timeout=120)
    annotator = httpx.Client(base_url=f"{args.base}/api/annotator", timeout=300)

    pages = rows_of(viewer.get("/api/rows", params={"page": 1, "per_page": len(sizes), "dataset": PAGES}), "listing the demo pages")
    films = rows_of(viewer.get("/api/rows", params={"page": 1, "per_page": 1, "dataset": FILMS}), "listing the demo films")
    if len(pages) < len(sizes) or not films:
        fail("the demo corpus or films are missing: run the local stack seeded (`make local`)")

    # Everything is measured and checked against the caps before the first write.
    stress: list[StressItem] = []
    for page, n in zip(pages, sizes, strict=False):
        width, height = picture_size(viewer, page["doc_id"], [page["speech_id"], page["chunk_id"]])
        rows, made = picture_rows(rng, n, width, height)
        within_caps(rows, f"the {n}-annotation picture")
        held = ", ".join(f"{v:,} {k}" for k, v in made.items())
        stress.append(
            StressItem(
                name=f"p{n}",
                key=key(page),
                dataset=PAGES,
                kind="image",
                width=width,
                height=height,
                rows=rows,
                what=f"picture, {n:,} annotations: {held} over {width}x{height}",
            )
        )
    film = films[0]
    film_bytes = media_bytes(viewer, FILMS, {"role": "media", "doc_id": film["doc_id"]})
    # PyAV, the demo's own encoder (`scripts/seed_demo_corpus.py`), reads the film's size, frame rate and length.
    with av.open(io.BytesIO(film_bytes), mode="r") as container:
        stream = container.streams.video[0]
        film_size = (stream.codec_context.width, stream.codec_context.height)
        if not (rate := stream.average_rate or stream.guessed_rate):
            fail(f"the film {film['doc_id']} ({film['title']}) states no frame rate: its keyframes cannot name their frames")
        if stream.duration is not None and stream.time_base is not None:
            seconds = float(stream.duration * stream.time_base)
        elif container.duration is not None:
            seconds = container.duration / av.time_base
        else:
            fail(f"the film {film['doc_id']} ({film['title']}) states no duration, in its stream or its container: its tracks cannot be spread over it")
    track_rows = video_rows(
        rng,
        args.tracks,
        args.keyframes,
        *film_size,
        max(1, math.floor(seconds * rate.numerator / rate.denominator)),
        Fraction(rate.numerator, rate.denominator),
    )
    within_caps(track_rows, "the video's tracks", TimeBase(num=rate.denominator, den=rate.numerator))
    tracks = f"{args.tracks} tracks of {args.keyframes} keyframes ({len(track_rows):,} boxes)"
    stress.append(
        StressItem(
            name="video",
            key=key(film),
            dataset=FILMS,
            kind="video",
            width=film_size[0],
            height=film_size[1],
            rows=track_rows,
            what=f"video, {tracks} over {seconds:.1f} s at {film_size[0]}x{film_size[1]}",
        )
    )

    if args.sheet > 0:
        stress.append(sheet_item(viewer, args.seed, args.sheet))

    project, made = stress_project(annotator)
    project_id = project["project_id"]
    task_ids = {item.name: f"{project_id[:12]}-{item.name}" for item in stress}
    items = [
        {
            "task_id": task_ids[item.name],
            "source": {"kind": "chunks", "keys": [item.key], "where": item.dataset},
            "media": {"kind": item.kind, "width": item.width, "height": item.height},
        }
        for item in stress
    ]
    # Idempotent on the task id: an item already in the project is left as it is.
    receipt = check(annotator.post(f"/projects/{project_id}/items", json={"items": items}), "sending the items")

    print(f"project {project['title']} ({project_id}) in organisation {ORG}, {'made now' if made else 'found from an earlier run'}:")
    for item in stress:
        task_id = task_ids[item.name]
        done = fill(annotator, project_id, task_id, item)
        sent = "sent now" if task_id in receipt["task_ids"] else "already in the project"
        print(f"  {item.what}: {sent}, {done}\n    {args.base}/projects/{quote(project_id)}/tasks/{quote(task_id)}?perf=1")


def sheet_item(viewer: httpx.Client, seed: int, n: int) -> StressItem:
    """The large sheet with `n` annotations over all of it, made from the seed on its own, so the other items are the same
    whether it is made or not."""
    width, height = picture_size(viewer, SHEET, [0, 0])
    rows, made = picture_rows(random.Random(seed), n, width, height, whole=True)  # noqa: S311
    within_caps(rows, f"the large sheet with {n:,} annotations")
    held = ", ".join(f"{v:,} {k}" for k, v in made.items())
    return StressItem(
        name="sheet",
        key=key({"doc_id": SHEET, "speech_id": 0, "chunk_id": 0}),
        dataset=PAGES,
        kind="image",
        width=width,
        height=height,
        rows=rows,
        what=f"the large sheet, {n:,} annotations: {held} over {width}x{height}",
    )


def stress_project(annotator: httpx.Client) -> tuple[dict, bool]:
    """The stress project still taking items, opened for labeling, and whether this run made it."""
    listing = check(annotator.get("/projects", params={"tenant": ORG}), "listing the local projects")
    for project in listing["projects"]:
        if project["slug"] == SLUG and project["state"] in {"draft", "labeling"}:
            if project["state"] == "draft":
                check(annotator.post(f"/projects/{project['project_id']}/events", json={"event": "open"}), "opening the project")
            return project, False
    project = check(
        annotator.post(
            "/projects",
            json={
                "tenant": ORG,
                "slug": SLUG,
                "title": "Performance stress",
                "description": "Items carrying many annotations, for the canvases' performance readout (perf=1). Made by scripts/readings/stress_items.py.",
                "review_required": False,
            },
        ),
        "creating the project",
    )
    check(annotator.post(f"/projects/{project['project_id']}/events", json={"event": "open"}), "opening the project")
    return project, True


def fill(annotator: httpx.Client, project_id: str, task_id: str, item: StressItem) -> str:
    """Give the item its annotations unless its work holds them already; what was done, in words. The work is read as
    the canvas reads it, the item's rows at the annotations door."""
    held = len(
        rows_of(
            annotator.get(f"/api/annotations/{item.key}", params={"project": project_id, "task": task_id, "dataset": item.dataset}),
            f"reading {task_id}'s work",
        )
    )
    if held == len(item.rows):
        return f"its {held:,} annotations already there"
    if held != 0:
        fail(f"{task_id} holds {held:,} annotations, not the {len(item.rows):,} asked: archive the project to start afresh")
    task = check(annotator.get(f"/tasks/{task_id}"), f"reading {task_id}")
    if task["state"] == "unassigned":
        check(annotator.post(f"/tasks/{task_id}/events", json={"event": "claim"}), f"claiming {task_id}")
    elif task["state"] != "claimed":
        fail(f"{task_id} is {task['state']}: only a claimed item takes an import")
    imported = check(
        annotator.post(f"/tasks/{task_id}/import", content=ipc(item.rows), headers={"content-type": "application/vnd.apache.arrow.stream"}),
        f"importing into {task_id}",
    )
    return f"{imported['imported']:,} annotations imported"


if __name__ == "__main__":
    main()
