"""A project that holds every kind of item a publish writes rows of, made the same every time: its rows, their order and
their bytes can be compared with what was recorded of it (`fixtures/published_before_parts.json`)."""

from __future__ import annotations

import hashlib
import itertools
import json
import random
from datetime import UTC, datetime, timedelta
from typing import Any, Final

import pyarrow as pa
from psycopg.types.json import Jsonb

from annotator.projects.label_format import LABEL_FORMAT_VERSION
from annotator.projects.masks import encode_counts
from annotator.projects.models import Adjudication, AnnotationProject, Draft, ItemSource, Link, MediaRef, ProjectState, Shape, Task, TaskState, Transition
from annotator.projects.ontology import LabelClass, LabelOntology
from annotator.projects.saga import PublishRun, VersionProvenance
from annotator.state.store import AnnotatorStore
from tests.postgres import StateDatabase
from workbench.media_time import TimeBase


PROJECT: Final = "parity"
PUBLISH: Final = "5e" * 16
AT: Final = datetime(2026, 12, 30, 9, 15, 27, 123456, tzinfo=UTC)
#: How many boxes the one large item holds: more bytes of document than a run reads at once, and more rows than a batch.
LARGE: Final = 9_500
#: The budget that cuts the large item into several batches, and small items several to a batch.
SMALL_BATCH: Final = 1_500_000

CLASSES: Final = [LabelClass(name="Letter", colour="#aa0000"), LabelClass(name="Seal", parent="Letter"), LabelClass(name="ship"), LabelClass(name="ågren")]
#: What a label of each kind says beside its class: a mask's run lengths, a point, a line; a segment says its times alone,
#: which every label of a film does.
DRAWN: Final[dict[str, dict[str, Any]]] = {
    "mask": {"mask": encode_counts([3, 40, 57]), "mask_height": 10, "mask_width": 10, "x": 5.0, "y": 6.0, "width": 50.0, "height": 50.0},
    "keypoint": {"x": 12.5, "y": 99.0},
    "polyline": {"polygon": [1.0, 2.0, 30.5, 40.25, 7.0, 8.0]},
    "segment": {},
}
FILM: Final = TimeBase(num=1, den=25)


def _shape(draw: random.Random, n: int, at: datetime) -> Shape:
    """One label, its kind and what it says drawn from ``draw``."""
    made: dict[str, Any] = {"shape_id": f"s{n:05d}", "label": draw.choice(CLASSES).name, "reviewer": "dex~ann", "created_at": at, "updated_at": at}
    kind = n % 6
    if kind == 0:
        made |= {"shape_type": "polygon", "polygon": [round(draw.uniform(0, 900), 3) for _ in range(draw.choice((6, 8, 40)))]}
    elif kind == 1:
        made |= {"shape_type": "text", "text": "Anno 1628 — “Vasa” " * draw.choice((1, 3)), "char_start": 2, "char_end": 9, "parent_id": "s00000"}
    elif kind == 2:
        made |= {"shape_type": "tag", "attributes": {"order": str(n), "hand": "früh", "a": ""}, "status": draw.choice(("accepted", "rejected"))}
    elif kind == 3:
        made |= {"shape_type": "bbox", "source": "model:stand-in", "model_version": "v7", "confidence": 0.91, "label": None}
    elif kind == 4:
        drawn = ("mask", "keypoint", "polyline", "segment")[n // 6 % 4]
        made |= {"shape_type": drawn, **DRAWN[drawn]}
    else:
        made |= {"shape_type": "bbox", "rotation": 12.5, "difficult": True, "group": "g"}
    if made["shape_type"] == "bbox":
        made |= {"x": draw.uniform(0, 900), "y": 20.25, "width": 40, "height": 30}
    return Shape.model_validate(made)


def _item(n: int) -> tuple[Task, Draft | None]:
    draw = random.Random(n)  # noqa: S311 - the same item every time, not secrecy
    at = AT - timedelta(days=3, seconds=n * 7)
    film = n % 11 == 0
    # Ids whose order the database's collation decides, upper case and punctuation among them.
    task_id = f"{draw.choice(('Item', 'item', 'i_tem', 'i-tem', 'zeta', 'Åland'))}-{n:04d}"
    group = f"g{n // 2:04d}" if 300 <= n < 312 else None
    if group:
        task_id = f"{group}-r{n % 2}"
    skipped = n % 9 == 4
    large = n == 77
    trail = [
        Transition(at=at, by="dex~ann", event="claim", from_state=TaskState.UNASSIGNED, to_state=TaskState.CLAIMED),
        Transition(at=at + timedelta(seconds=90 + n), by="dex~ann", event="submit", from_state=TaskState.CLAIMED, to_state=TaskState.IN_REVIEW),
    ]
    table = None if n % 13 == 5 else "archive~field$survey$chunks" if n % 17 == 3 else "lake~acme$media$pages"
    dataset = "lake~acme$letters" if n % 7 == 6 and table == "lake~acme$media$pages" else "lake~acme$media"
    if table is not None and dataset == "lake~acme$letters":
        table = "lake~acme$letters$sheets"
    task = Task(
        task_id=task_id,
        project_id=PROJECT,
        state=TaskState.SKIPPED if skipped else TaskState.ACCEPTED,
        source=ItemSource(
            kind="chunks",
            keys=[f"doc-{n}", str(n), "0"],
            where=dataset,
            table=table,
            dataset_version=None if n % 19 == 2 else 20 + n % 3,
            table_uuid="b" * 32 if n % 2 else None,
        ),
        media=MediaRef(kind="video", time_base=FILM) if film else MediaRef(kind="image"),
        prediction=[Shape(shape_id=f"p{n}", shape_type="bbox", label="ship")] if n % 5 == 0 else [],
        replica_of=group,
        holders=["dex~ann"],
        submitted_by=None if skipped else "dex~ann",
        submitted_at=None if skipped else at + timedelta(seconds=90 + n),
        reviewed_by="dex~carol" if n % 3 else None,
        reviewed_at=at + timedelta(hours=1) if n % 3 else None,
        review_action=("accepted" if n % 2 else "fix_and_accept") if n % 3 else None,
        transitions=trail,
        transitions_dropped=3 if n % 23 == 0 else 0,
    )
    if n % 8 == 6:
        return task, None
    shapes = [_shape(draw, i, at) for i in range(LARGE if large else draw.choice((0, 1, 3, 20)))]
    if film:
        shapes = [s.model_copy(update={"time_start": 10 + i, "time_end": 12 + i, "time_base": FILM}) for i, s in enumerate(shapes)]
    links = [Link(name="says", from_shape=a.shape_id, to_shape=b.shape_id) for a, b in itertools.pairwise(shapes[:6])]
    return task, Draft(task_id=task_id, project_id=PROJECT, author="dex~carol", revision=4, format_version=LABEL_FORMAT_VERSION, shapes=shapes, links=links)


async def closed(store: AnnotatorStore, database: StateDatabase, *, items: int = 420) -> None:
    """The project in the store, every item of it accepted or skipped and its labeling closed."""
    made = [_item(n) for n in range(items)]
    picks = {"g0150": Adjudication(task_id="g0150-r0", by="dex~meg", at=AT)} if items > 300 else {}
    project = AnnotationProject(
        project_id=PROJECT,
        tenant="acme",
        slug="vasa",
        title="Vasa — “letters”",
        state=ProjectState.FROZEN,
        consensus_n=2,
        ontology=LabelOntology(classes=CLASSES),
        adjudications=picks,
    )
    await store.create_project(project)
    with database.connect() as conn, conn.cursor() as cur:
        cur.executemany(
            "INSERT INTO replica_groups (replica_of, project_id) VALUES (%s, %s) ON CONFLICT DO NOTHING",
            [(task.replica_of, PROJECT) for task, _ in made if task.replica_of],
        )
        cur.executemany(
            "INSERT INTO tasks (task_id, project_id, state, replica_of, ontology_version, document) "
            "SELECT %s, project_id, %s, %s, ontology_version, %s FROM projects WHERE project_id = %s",
            [(task.task_id, str(task.state), task.replica_of, Jsonb(task.model_dump(mode="json", exclude={"ontology"})), PROJECT) for task, _ in made],
        )
        cur.executemany(
            "INSERT INTO drafts (task_id, revision, document) VALUES (%s, 4, %s)",
            [(draft.task_id, Jsonb(draft.model_dump(mode="json"))) for _, draft in made if draft is not None],
        )


async def publishing(store: AnnotatorStore, database: StateDatabase, *, items: int = 420) -> None:
    """The project in the store, its publish started under `PUBLISH` at `AT`."""
    await closed(store, database, items=items)
    await store.fire_project(PROJECT, event="publish", actor="henry", target_namespace="annotations$acme")
    with database.connect() as conn:
        pinned = Jsonb({"pending_publish_id": PUBLISH, "pending_publish_at": AT.isoformat()})
        conn.execute("UPDATE projects SET document = document || %s WHERE project_id = %s", (pinned, PROJECT))


class Rows:
    """The rows written so far, as one digest of each in order."""

    def __init__(self) -> None:
        self._digest = hashlib.sha256()
        self.count = 0

    def take(self, table: pa.Table) -> list[dict[str, Any]]:
        rows = table.to_pylist()
        for row in rows:
            self._digest.update(json.dumps(row, default=str, sort_keys=True).encode())
        self.count += len(rows)
        return rows

    def hexdigest(self) -> str:
        return self._digest.hexdigest()


class Kept:
    """A lakehouse that takes every write and keeps what each said."""

    lakehouse = "lake"

    def __init__(self) -> None:
        self.batches: list[dict[str, Any]] = []
        self.rows = Rows()
        self.run: PublishRun | None = None
        self.metadata: dict[str, str] = {}

    async def requires_run(self, namespace: str) -> bool:
        return False

    async def unreadable(self, tables: list[str]) -> list[str]:
        return []

    async def create_namespace(self, namespace: str, **_: object) -> None:
        return None

    async def write_batch(self, table_id: str, body: bytes, *, create: bool, key: str, run: PublishRun, **_: object) -> int:
        table = pa.ipc.open_stream(body).read_all()
        rows = self.rows.take(table)
        ends = [f"{row['task_id']}/{row['annotation_id']}" for row in (rows[0], rows[-1])]
        self.batches.append({"rows": len(rows), "first": ends[0], "last": ends[1], "key": key, "create": create, "sha256": hashlib.sha256(body).hexdigest()})
        self.run, self.metadata = run, {k.decode(): v.decode() for k, v in (table.schema.metadata or {}).items()}
        return len(self.batches)

    async def provenance(self, table_id: str, version: int) -> VersionProvenance | None:
        return None

    async def table_rows(self, table_id: str) -> tuple[int, int] | None:
        return None
