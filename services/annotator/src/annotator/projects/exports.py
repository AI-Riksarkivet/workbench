"""Exports: the accepted labels a publish writes, written to an S3 location a project names (ADR 0039).

Two kinds of target, each an ``s3://<bucket>[/<prefix>]`` the workbench was granted:

- ``lance``: a Lance table, ``<location>/<slug>_<export id>.lance``;
- ``huggingface``: a folder in the Hugging Face dataset layout, ``<location>/<slug>_<export id>/`` holding
  ``data/train.lance`` (the same table) and a dataset card ``README.md`` (:func:`dataset_card`).

The rows are the lakehouse publish's (`annotator.projects.publish.build_plan`, `PUBLISHED_LABELS_SCHEMA`, the table's
metadata), built under the export's own id and instant, which every row carries as its ``publish_id`` and
``published_at``. Nothing else differs: an export of a published project holds the publish's rows.

**A resend after an unknown outcome is safe without a catalog.** A plain S3 table has no ``Idempotency-Key``; what judges
a write instead is the table itself, which only this export writes (its name carries the export's id) and only one run at
a time (the export's lease, `AnnotatorStore.change_export`). The batches are planned once and recorded, with the SHA-256
of each batch's Arrow body (`publish.encode_batch`); before each batch the table's rows are read: as many as the batch's
start, and it is written; as many as its end, it landed already (an answer lost after Lance committed) and is recorded
unsent; any other count, or a batch that encodes otherwise than first recorded (the project changed), and the export
stops, saying so, and a new export is the way on. The card is written after the table holds every row, so a folder with a
card is a whole export.
"""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import json
import logging
import re
from collections.abc import Awaitable, Callable
from datetime import datetime
from typing import TYPE_CHECKING, Final

import lance
import pyarrow as pa

from annotator.projects.export_store import ExportSession, StoreSettings, not_granted
from annotator.projects.label_format import FORMAT_VERSION_KEY, LABEL_FORMAT_VERSION
from annotator.projects.models import (
    AnnotationProject,
    ExportKind,
    ExportState,
    ProjectExport,
    PublishBatch,
    split_location,
)
from annotator.projects.publish import (
    PUBLISHED_LABELS_SCHEMA,
    PublishPlan,
    PublishRefusal,
    batch_bounds,
    build_plan,
    encode_batch,
    table_metadata,
)
from annotator.state.store import ExportFenced, PoolBusy, StatementCancelled
from workbench.exceptions import ConflictError, DomainError, ServiceUnavailableError


if TYPE_CHECKING:
    from annotator.state.store import AnnotatorStore


logger = logging.getLogger(__name__)

#: Where a Hugging Face–layout export keeps its one split, and its card.
HF_TABLE: Final = "data/train.lance"
HF_CARD: Final = "README.md"
#: The way on from an export that cannot be resumed.
START_ANEW: Final = "start a new export"


def require_granted(location: str, grants: list[str]) -> None:
    """Refuse ``location`` unless it lies under one of the deployment's declared grants: the same bucket, and the grant's
    prefix whole segments of it.

    Raises:
        ExportRefused: It lies under none.
    """
    bucket, prefix = split_location(location)
    segments = prefix.split("/") if prefix else []
    for grant in grants:
        granted_bucket, granted_prefix = split_location(grant)
        granted = granted_prefix.split("/") if granted_prefix else []
        if granted_bucket == bucket and segments[: len(granted)] == granted:
            return
    if not grants:
        raise not_granted(location, "this deployment may export nowhere")
    named = grants[0] if len(grants) == 1 else f"{', '.join(grants[:-1])} and {grants[-1]}"
    raise not_granted(location, f"this deployment may export under {named} only")


#: What of a project's slug an export's name keeps: lowercase letters and digits, every other run of characters one
#: hyphen. A slug is free text, and an object key is parsed as a URL by Lance (``#`` and ``?`` cut it, ``..`` climbs out
#: of the target) and as a pattern by a session policy (``*``).
_NOT_NAMED: Final = re.compile(r"[^a-z0-9]+")


def export_name(project: AnnotationProject, export_id: str) -> str:
    """What an export is called under its target: a plain segment of the project's slug for a person (``export`` where
    none of it is plain), and its id's first twelve for once. One segment of ``[a-z0-9-]`` and ``_``, whatever the slug."""
    named = _NOT_NAMED.sub("-", project.slug.lower()).strip("-")[:48].strip("-")
    return f"{named or 'export'}_{export_id[:12]}"


def export_uri(kind: ExportKind, location: str, name: str) -> str:
    """Where an export writes: the table for ``lance``, the folder for ``huggingface``."""
    return f"{location}/{name}.lance" if kind is ExportKind.LANCE else f"{location}/{name}"


def table_uri(export: ProjectExport) -> str:
    return export.uri if export.kind is ExportKind.LANCE else f"{export.uri}/{HF_TABLE}"


def dataset_card(project: AnnotationProject, export: ProjectExport, plan: PublishPlan) -> str:
    """The dataset card of a Hugging Face–layout export: its one split, the label format its rows are, what its columns
    say, and how to load it.

    The ``configs`` path ends ``/**``: `datasets` 5.2.0 matches no file for a bare Lance directory (measured 2026-12-03).
    The usage is the call measured against RustFS 1.0.3 the same day: from S3, `datasets` 5.2.0 loads a Lance table only
    streaming, with the store's credentials in the environment (it fetches each file of the table on its own otherwise,
    and reads none as a table); a copy of the folder on disk loads by its path."""
    title = project.title or project.slug
    table = f"{export.uri}/{HF_TABLE}"
    return f"""---
pretty_name: {_yaml_text(title)}
tags:
- annotations
configs:
- config_name: default
  data_files:
  - split: train
    path: {HF_TABLE}/**
---

# {title}

The labels accepted in the workbench project `{project.slug}` (`{project.project_id}`), exported as `{export.export_id}`
at {export.exported_at.isoformat()} by `{export.started_by}`: {len(plan.rows)} rows. {plan.accepted_count} accepted items
contribute their labels, {plan.skipped_count} skipped items one row each (`shape_type` `none`, `task_outcome` `skipped`).
These are the rows the workbench publishes to a lakehouse, column for column,
in label format version {LABEL_FORMAT_VERSION} (`{FORMAT_VERSION_KEY}` in the table's schema metadata).

## What a row says

- **The item**: `item_dataset`, `item_table` and `item_table_version` (the table and version it was read from) and
  `item_keys` (its row there).
- **The label**: `label`, `label_path` (its class with the classes it stands under, from the top down), `shape_type` and its geometry (`x`, `y`, `width`, `height`, a `bbox`'s `rotation`, `polygon`),
  a brush mask as its run lengths (`mask`, COCO's compressed counts, with `mask_height` and `mask_width`), its
  time on a recording or a film (`time_start` and `time_end`, its first and last frame or sample counted from 0, in the
  item's time base of `time_base_num / time_base_den` seconds a unit), `text` and a span's `parent_id`, `char_start`
  and `char_end`, `attributes` and `links` (JSON).
- **Who decided**: `accepted_by` and `accepted_kind` (`person`, or `model-auto` for a model's proposal accepted with no
  person), `annotated_by`, `reviewed_by` and `review_action`.
- **The model**: `source`, `model_id`, `model_version` and `confidence`, for a label a model proposed.

## Usage

With the store's credentials and address in the environment (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`,
`AWS_SESSION_TOKEN`, `AWS_ENDPOINT_URL`, `AWS_REGION`, and `AWS_ALLOW_HTTP=true` for an `http://` store):

```python
from datasets import load_dataset

train = load_dataset("lance", data_files={{"train": "{table}/**"}}, split="train", streaming=True)
```

A copy of this folder on disk loads with `load_dataset("<folder>", split="train")`. A mask decodes with pycocotools,
its pixel (row, column) laid over the row's box:

```python
from pycocotools import mask as coco

pixels = coco.decode({{"size": [row["mask_height"], row["mask_width"]], "counts": row["mask"]}})
```
"""


def _yaml_text(text: str) -> str:
    """``text`` as one double-quoted YAML scalar (JSON's string syntax is YAML's)."""
    return json.dumps(text)


_UNTAKEN = "stopped before its end, the annotator's database not having taken a step of it"


async def run_export(
    *,
    store: AnnotatorStore,
    project: AnnotationProject,
    export: ProjectExport,
    session: ExportSession,
    owner: str,
    batch_bytes: int,
    lease_seconds: int,
) -> ProjectExport:
    """Write one export held by ``owner`` to its end, and record how it ended: written, or failed with the reason.

    Raises:
        annotator.projects.export_store.ExportRefused: The store refused the export's writes.
        ConflictError: The project's items are not all accepted or skipped, or changed since the export started.
        ServiceUnavailableError: The store did not answer a write, or the annotator's database a step; the export is resumed
            at its own door.
    """

    async def change(apply: Callable[[ProjectExport, datetime], None]) -> ProjectExport:
        return await store.change_export(project.project_id, export.export_id, owner, apply)

    fenced = asyncio.Event()

    async def beat() -> None:
        """Renew the export's lease every third of it for as long as the run lasts, whatever step it is in. Fenced (another
        run holds the export now), the run stops before its next write."""
        while True:
            await asyncio.sleep(lease_seconds / 3)
            try:
                await store.renew_export(project.project_id, export.export_id, owner, lease_seconds)
            except ExportFenced:
                fenced.set()
                return
            except Exception:
                logger.warning("the lease on export %s could not be renewed this beat", export.export_id, exc_info=True)

    beating = asyncio.get_running_loop().create_task(beat())
    try:
        version = await _write_export(store, project, export, session, change, batch_bytes, fenced)
        return await change(lambda e, now: _end(e, now, ExportState.WRITTEN, version=version))
    except Exception as exc:
        # A step the annotator's database did not take: it was not done, and what the run wrote before it stands.
        reason = _UNTAKEN if isinstance(exc, PoolBusy | StatementCancelled) else session.scrub(str(exc) or type(exc).__name__)
        # Its class alone beside the reason: the error itself may hold what `scrub` took out.
        logger.warning("export %s of project %s failed: %s", export.export_id, project.project_id, reason, extra={"error_class": type(exc).__name__})
        # Unless the failure is on its record, the export is held for this run until the lease lapses.
        again, wait = f"resume it in {lease_seconds} s, once this run's hold on it has lapsed", lease_seconds
        with contextlib.suppress(Exception):
            await change(lambda e, now: _end(e, now, ExportState.FAILED, error=reason))
            again, wait = "resume it", 5
        if isinstance(exc, PublishRefusal):
            raise ConflictError(reason) from None
        if isinstance(exc, PoolBusy | StatementCancelled):
            raise ServiceUnavailableError(
                f"export {export.export_id} {_UNTAKEN}: {again}",
                headers={"Retry-After": str(wait)},
                bound=exc.bound,
            ) from None
        if isinstance(exc, DomainError):
            raise
        raise ServiceUnavailableError(f"export {export.export_id} stopped, the store's answer unknown ({reason}): {again}") from None
    finally:
        beating.cancel()
        await asyncio.gather(beating, return_exceptions=True)


def _end(export: ProjectExport, now: datetime, state: ExportState, *, error: str | None = None, version: int | None = None) -> None:
    export.state, export.error, export.finished_at, export.holder, export.lease_until = state, error, now, None, None
    if version is not None:
        export.version = version


async def _write_export(
    store: AnnotatorStore,
    project: AnnotationProject,
    export: ProjectExport,
    session: ExportSession,
    change: Callable[[Callable[[ProjectExport, datetime], None]], Awaitable[ProjectExport]],
    batch_bytes: int,
    fenced: asyncio.Event,
) -> int:
    material = await store.publish_material(project.project_id)
    plan = await asyncio.to_thread(build_plan, project, material, publish_id=export.export_id, published_at=export.exported_at)
    bounds = await asyncio.to_thread(batch_bounds, plan.rows, batch_bytes)

    def planned(e: ProjectExport, _now: datetime) -> None:
        if not e.batches:
            e.rows, e.batches = len(plan.rows), [PublishBatch(index=i, start=a, end=b) for i, (a, b) in enumerate(bounds)]

    recorded = await change(planned)
    if recorded.rows != len(plan.rows) or recorded.batches[-1].end != len(plan.rows):
        raise ConflictError(f"this export was planned as {recorded.rows} rows, and the project now builds {len(plan.rows)}: {START_ANEW}")
    metadata = table_metadata(project, plan, batches=len(recorded.batches))
    uri = table_uri(recorded)
    version = 0
    for batch in recorded.batches:
        if batch.version is not None:
            version = batch.version
            continue
        body = await asyncio.to_thread(encode_batch, plan.rows[batch.start : batch.end], metadata)
        digest = hashlib.sha256(body).hexdigest()

        def intend(e: ProjectExport, now: datetime, index: int = batch.index, digest: str = digest) -> None:
            kept = e.batches[index]
            if kept.digest is None:
                kept.digest, kept.first_sent_at = digest, now

        recorded = await change(intend)
        _stop_if(fenced, export)
        if recorded.batches[batch.index].digest != digest:
            raise ConflictError(f"batch {batch.index + 1} of this export now holds other rows than when it was first written: {START_ANEW}")
        version = await asyncio.to_thread(_write_batch, session, uri, batch, plan, metadata)

        def written(e: ProjectExport, _now: datetime, index: int = batch.index, version: int = version) -> None:
            e.batches[index].version = version

        await change(written)
    stands = await asyncio.to_thread(session.table_rows, uri)
    held = stands[1] if stands is not None else 0
    if held != len(plan.rows):
        raise ConflictError(f"{uri} holds {held} rows, not the {len(plan.rows)} this export planned: another run wrote to it too; {START_ANEW}")
    _stop_if(fenced, export)
    await change(lambda _e, _now: None)
    if recorded.kind is ExportKind.HUGGINGFACE:
        _bucket, key = split_location(recorded.uri)
        card = dataset_card(project, recorded, plan).encode()
        await asyncio.to_thread(session.put, f"{key}/{HF_CARD}", card, "text/markdown; charset=utf-8")
    return version


def _stop_if(fenced: asyncio.Event, export: ProjectExport) -> None:
    if fenced.is_set():
        raise ExportFenced(f"export {export.export_id} is held by another run now; this one stopped")


def _write_batch(session: ExportSession, uri: str, batch: PublishBatch, plan: PublishPlan, metadata: dict[str, str]) -> int:
    """Write one batch unless the table shows it landed; refuse a table that holds neither count of rows around it."""
    stands = session.table_rows(uri)
    held = stands[1] if stands is not None else None
    if stands is not None and held == batch.end:
        logger.info("batch %d landed before its answer was had; recording it unsent", batch.index)
        return stands[0]
    if (batch.index == 0 and stands is not None) or (batch.index > 0 and held != batch.start):
        raise ConflictError(
            f"{uri} holds {held if held is not None else 'no table'} rows, neither the {batch.start} before batch {batch.index + 1} "
            f"nor the {batch.end} after it: {START_ANEW}"
        )
    table = pa.Table.from_pylist(plan.rows[batch.start : batch.end], schema=PUBLISHED_LABELS_SCHEMA.with_metadata(metadata))
    return session.write(table, uri, create=batch.index == 0)


def session_for(settings: StoreSettings, export: ProjectExport, lance_session: lance.Session) -> ExportSession:
    """The session one export writes on: narrowed to its own keys (the table, or the folder), its read-backs on
    ``lance_session``."""
    bucket, root = split_location(export.uri)
    return ExportSession(settings, bucket=bucket, root=root, location=export.location, session=lance_session)
