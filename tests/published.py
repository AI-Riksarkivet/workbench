"""Labels published into a stand-in lakehouse as the annotator publishes them, for what reads them.

The rows, the table's metadata and its inputs are what `annotator.projects.publish` makes of a project's tasks and drafts,
and they are written by the annotator's own publisher through the catalog's doors (`annotator.projects.lakehouse`). What is
left out is the saga around them, whose state is PostgreSQL's (`services/annotator/tests/test_publish_saga.py`).
"""

from __future__ import annotations

import asyncio
import contextlib
from collections.abc import Iterable, Sequence
from datetime import UTC, datetime
from typing import Any

import lance
import pyarrow as pa
from lance_namespace import CreateNamespaceRequest, NamespaceAlreadyExistsError

from annotator.projects.label_format import LABEL_FORMAT_VERSION
from annotator.projects.lakehouse import CatalogPublisher
from annotator.projects.models import AnnotationProject, Draft, Link, Shape, Task, TaskState
from annotator.projects.ontology import LabelClass, LabelOntology
from annotator.projects.publish import PUBLISHED_LABELS_SCHEMA, Planner, PublishPlan, encode_batch, item_rows, publish_inputs, table_metadata
from annotator.projects.saga import PublishRun, run_id_of, table_id_for, write_key
from tests.media_catalog import LAKE
from tests.stand_in_lakehouse import StandInLakehouse
from workbench.lancekit.catalog import connect_catalog
from workbench.media_time import TimeBase


#: The namespace publishes land in: the publish warehouse's, of the organisation.
NAMESPACE = "annotations$acme"
REVIEWED = datetime(2026, 12, 1, 9, 30, tzinfo=UTC)


def project(slug: str = "ports", *, classes: Sequence[str | LabelClass] = ("ship", "person")) -> AnnotationProject:
    return AnnotationProject.model_validate(
        {
            "project_id": f"p-{slug}",
            "tenant": "acme",
            "slug": slug,
            "review_required": True,
            "ontology": LabelOntology(classes=[LabelClass(name=each) if isinstance(each, str) else each for each in classes]),
        }
    )


def labelled(
    of: AnnotationProject,
    dataset: str | None,
    key: str,
    shapes: list[Shape],
    *,
    links: list[Link] | None = None,
    table: str | None = None,
    base: TimeBase | None = None,
    **source: Any,
) -> tuple[Task, Draft]:
    """One item of ``dataset`` with its accepted work: ``key`` as an item is sent by, ``base`` its media's time base, ``table`` (qualified) and
    ``source``'s ``dataset_version`` and ``table_uuid`` what the send captured."""
    task_id = f"{of.slug}-{key}"
    task = Task.model_validate(
        {
            "task_id": task_id,
            "project_id": of.project_id,
            "state": TaskState.ACCEPTED,
            "source": {"kind": "chunks", "keys": [key], "where": dataset, "table": table, **source},
            "media": {"kind": "image", "image_url": "s3://b/x.jpg", "time_base": base},
            "submitted_by": "dex~gina",
            "submitted_at": REVIEWED,
            "reviewed_by": "dex~carol",
            "reviewed_at": REVIEWED,
            "review_action": "accepted",
            "ontology": of.ontology,
        }
    )
    draft = Draft(
        format_version=LABEL_FORMAT_VERSION, task_id=task_id, project_id=of.project_id, author="dex~gina", shapes=shapes, links=links or [], revision=1
    )
    return task, draft


class Whole(PublishPlan):
    """A publish decided and, beside what it comes to, every row of it in order, which a run never holds."""

    rows: list[dict[str, Any]]


def planned(
    of: AnnotationProject, items: Iterable[tuple[Task, Draft | None]], *, publish_id: str, published_at: datetime, batch_bytes: int = 16 * 1024 * 1024
) -> Whole:
    """``items`` as a publish of them plans them."""
    held = list(items)
    planner = Planner(of, publish_id=publish_id, published_at=published_at, batch_bytes=batch_bytes)
    for task, draft in held:
        planner.take(task, draft)
    plan = planner.plan()
    rows = [row for task, draft in held for row in item_rows(of, task, draft, publish_id=publish_id, published_at=published_at)]
    return Whole(**dict(plan), rows=rows)


def body_of(rows: list[dict[str, Any]], metadata: dict[str, str]) -> bytes:
    """``rows`` as one write of a publish carries them."""
    return encode_batch(pa.Table.from_pylist(rows, schema=PUBLISHED_LABELS_SCHEMA.with_metadata(metadata)))


def publish(
    lakehouse: StandInLakehouse,
    of: AnnotationProject,
    items: list[tuple[Task, Draft]],
    *,
    publish_id: str,
    at: datetime = REVIEWED,
    said: dict[str, str] | None = None,
    batches: int = 1,
    written: int | None = None,
) -> str:
    """Publish ``of``'s ``items`` and answer the table's qualified name. ``said`` replaces what the table's metadata says;
    ``written`` of the ``batches`` are written, all of them when it is ``None``: fewer is a publish under way."""
    plan = planned(of, items, publish_id=publish_id, published_at=at)
    metadata = {**table_metadata(of, plan), "annotation.batch_count": str(batches), **(said or {})}
    table = table_id_for(of, publish_id, NAMESPACE)
    run = PublishRun(run_id=run_id_of(publish_id), inputs=publish_inputs(plan, LAKE).tables)
    catalog = connect_catalog(lakehouse.url, token=None)
    for depth in (1, 2):
        with contextlib.suppress(NamespaceAlreadyExistsError):
            catalog.create_namespace(CreateNamespaceRequest(id=NAMESPACE.split("$")[:depth]))
    publisher = CatalogPublisher(lakehouse.url, source=LAKE, session=lance.Session())
    each = -(-len(plan.rows) // batches)
    for batch in range(batches if written is None else written):
        body = body_of(plan.rows[batch * each : (batch + 1) * each], metadata)
        asyncio.run(publisher.write_batch(table, body, create=batch == 0, key=write_key(publish_id, f"batch:{batch}"), run=run))
    return f"{LAKE}~{table}"
