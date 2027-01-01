"""Exports: the accepted labels a publish writes, written to an S3 location a project names (ADR 0039).

Two kinds of target, each an ``s3://<bucket>[/<prefix>]`` the workbench was granted:

- ``lance``: a Lance table, ``<location>/<slug>_<export id>.lance``;
- ``huggingface``: a folder in the Hugging Face dataset layout, ``<location>/<slug>_<export id>/`` holding
  ``data/train.lance`` (the same table) and a dataset card ``README.md`` (:func:`dataset_card`).

The rows are the lakehouse publish's (`annotator.projects.publish.item_rows`, `PUBLISHED_LABELS_SCHEMA`, the table's
metadata), built under the export's own id and instant, which every row carries as its ``publish_id`` and
``published_at``. Nothing else differs: an export of a published project holds the publish's rows.

**A resend after an unknown outcome is safe without a catalog.** A plain S3 table has no ``Idempotency-Key``; what judges
a write instead is the table itself, which only this export writes (its name carries the export's id) and only one run at
a time (the export's lease, `AnnotatorStore.change_export`). The batches are planned once and recorded, with what the table says and the SHA-256
of each batch's Arrow body (`publish.encode_batch`), and a later run goes by them, reading only the items of the batches
that are left (`annotator.projects.parts`). Each batch is one commit, which names it, so a table with nothing lost and
nothing written twice is at version n + 1 once batch n (counted from 0) is in it, by that batch's own commit. Before each
batch the table is asked: made by the batch before, and it is written; made by this one, it landed already (an answer lost
after Lance committed) and is recorded unsent; anything else, or a batch that encodes otherwise than first recorded (the
project changed), and the export stops, saying so, and a new export is the way on. A count of rows would not do: a batch
that landed twice holds as many as that batch and a next one of its size. An item reopened while an export is being written, or after it failed,
ends it for good in the transaction that reopens the item (`annotator.state.store`). The card is written after the table holds every row, so a folder with a
card is a whole export.
"""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import json
import logging
import re
from collections.abc import Callable
from datetime import datetime
from functools import partial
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
from annotator.projects.parts import PART_BYTES, batch_table, let_go, plan_items
from annotator.projects.publish import SKIPPED_COUNT_KEY, PublishRefusal, encode_batch, table_metadata
from annotator.projects.saga import UNEXPECTED
from annotator.projects.store_writes import written
from annotator.state.store import ExportFenced, PoolBusy, StatementCancelled
from workbench.exceptions import ConflictError, DomainError
from workbench.published_labels import ACCEPTED_COUNT_KEY


if TYPE_CHECKING:
    from annotator.state.store import AnnotatorStore


logger = logging.getLogger(__name__)

#: Where a Hugging Face–layout export keeps its one split, and its card.
HF_TABLE: Final = "data/train.lance"
HF_CARD: Final = "README.md"
#: The refusal every export gives where the deployment names no store: a person's words; the setting is the
#: operator's, named in the log line beside it.
NO_STORE: Final = "This deployment has no object store to export to. Whoever runs the workbench can give it one."
#: The way on from an export that failed, which ends every reason a person reads: the same one again, or a new one.
RESUME: Final = "Resume goes on from where it stopped."
START_ANEW: Final = "Export again to start a new one."
#: The reasons an export gives for what it finds changed. The counts and where are in the log line beside each.
ITEMS_CHANGED: Final = "The project's items are not as they were when this export read them."
TABLE_CHANGED: Final = "What this export wrote was changed by something else."


class CannotGoOn(ConflictError):
    """An export whose table or items are not as it left them, so no later run goes on with it."""


def _changed(reason: str, export: ProjectExport, found: str) -> CannotGoOn:
    """``reason`` for the person, what was ``found`` for the log."""
    logger.warning("export %s cannot go on: %s", export.export_id, found)
    return CannotGoOn(reason)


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
        raise not_granted(location, "Whoever runs the workbench can grant it a place to export to.")
    named = grants[0] if len(grants) == 1 else f"{', '.join(grants[:-1])} or {grants[-1]}"
    raise not_granted(location, f"Choose a place under {named}.")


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


def dataset_card(project: AnnotationProject, export: ProjectExport) -> str:
    """The dataset card of a Hugging Face–layout export: its one split, the label format its rows are, what its columns
    say, and how to load it.

    The ``configs`` path ends ``/**``: `datasets` 5.2.0 matches no file for a bare Lance directory (measured 2026-12-03).
    The usage is the call measured against RustFS 1.0.3 the same day: from S3, `datasets` 5.2.0 loads a Lance table only
    streaming, with the store's credentials in the environment (it fetches each file of the table on its own otherwise,
    and reads none as a table); a copy of the folder on disk loads by its path."""
    title = project.title or project.slug
    table = f"{export.uri}/{HF_TABLE}"
    said = dict(export.metadata)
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
at {export.exported_at.isoformat()} by `{export.started_by}`: {export.rows} rows. {said[ACCEPTED_COUNT_KEY]} accepted items
contribute their labels, {said[SKIPPED_COUNT_KEY]} skipped items one row each (`shape_type` `none`, `task_outcome` `skipped`).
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


#: A step the annotator's database did not take: it was not done, and what the run wrote before it stands.
_UNTAKEN: Final = "The workbench's own database was too busy for a step of this export."


async def run_export(
    *,
    store: AnnotatorStore,
    project: AnnotationProject,
    export: ProjectExport,
    session: ExportSession,
    owner: str,
    batch_bytes: int,
    part_bytes: int = PART_BYTES,
) -> ProjectExport:
    """Write one export held by ``owner`` to its end, and record how it ended: written, or failed with the reason, which
    is raised too.

    Raises:
        ExportFenced: ``owner`` holds the export no more, or an item of its project was reopened; nothing is recorded.
        PublishRefusal: The project's items cannot be exported as they are.
        CannotGoOn: The export's table or its items are not as it left them.
        annotator.projects.export_store.ExportRefused: The store refused the export's writes.
        ServiceUnavailableError: The store did not answer.
    """
    try:
        return await _write_export(store, project, export, session, owner, batch_bytes, part_bytes)
    except ExportFenced:
        raise
    except Exception as exc:
        # Its class beside what it says, scrubbed: the error itself may hold what `scrub` took out.
        logger.warning(
            "export %s of project %s failed: %s", export.export_id, project.project_id, session.scrub(str(exc)), extra={"error_class": type(exc).__name__}
        )
        if isinstance(exc, PoolBusy | StatementCancelled):
            reason = _UNTAKEN
        else:
            reason = exc.detail if isinstance(exc, DomainError) else str(exc) if isinstance(exc, PublishRefusal) else UNEXPECTED
        with contextlib.suppress(Exception):
            # Items that cannot be exported are put right by changing them, which starts an export anew in any case.
            await fail_export(store, export, owner, reason, goes_on=not isinstance(exc, CannotGoOn | PublishRefusal))
        raise


async def fail_export(store: AnnotatorStore, export: ProjectExport, owner: str, reason: str, *, goes_on: bool = True) -> None:
    """Record that the export failed, saying why and what to do next: whether a person may have it go on where it stopped.

    Raises:
        ExportFenced: ``owner`` holds the export no more.
    """

    def failed(e: ProjectExport, now: datetime) -> None:
        e.state, e.finished_at, e.resumable = ExportState.FAILED, now, goes_on
        e.error = f"{reason} {RESUME if goes_on else START_ANEW}"

    await store.change_export(export.export_id, owner, failed)


async def _write_export(
    store: AnnotatorStore, project: AnnotationProject, export: ProjectExport, session: ExportSession, owner: str, batch_bytes: int, part_bytes: int
) -> ProjectExport:
    async def change(apply: Callable[[ProjectExport, datetime], None], *, wrote: bool = False) -> ProjectExport:
        return await store.change_export(export.export_id, owner, apply, wrote=wrote)

    if not export.batches:

        async def took(items: int) -> None:
            def read(e: ProjectExport, _now: datetime) -> None:
                e.items_read = items

            await change(read)

        plan = await plan_items(
            store, project, publish_id=export.export_id, published_at=export.exported_at, batch_bytes=batch_bytes, part_bytes=part_bytes, took=took
        )

        def planned(e: ProjectExport, _now: datetime) -> None:
            e.rows, e.batches, e.metadata = plan.row_count, plan.batches, tuple(table_metadata(project, plan).items())

        export = await change(planned)
    uri = table_uri(export)
    version = 0
    for batch in export.batches:
        if batch.version is not None:
            version = batch.version
            continue
        table = await batch_table(
            store, project, batch, publish_id=export.export_id, published_at=export.exported_at, metadata=dict(export.metadata), part_bytes=part_bytes
        )
        if table is None:
            raise _changed(ITEMS_CHANGED, export, f"the project no longer holds the {batch.rows} rows batch {batch.index + 1} was planned of")
        digest = await asyncio.to_thread(_digest, table)

        def intend(e: ProjectExport, now: datetime, index: int = batch.index, digest: str = digest) -> None:
            kept = e.batches[index]
            if kept.digest is None:
                kept.digest, kept.first_sent_at = digest, now

        # After the batch was read and before it is written: a reopened item ends the export in the transaction that
        # reopens it, so what was read is the project as it stood wherever this is let through.
        recorded = await change(intend)
        if recorded.batches[batch.index].digest != digest:
            raise _changed(ITEMS_CHANGED, export, f"batch {batch.index + 1} holds other rows than when it was first written")
        version = await written(partial(_write_batch, session, export, batch, table))
        del table

        def landed(e: ProjectExport, _now: datetime, index: int = batch.index, version: int = version) -> None:
            e.batches[index].version = version

        await change(landed, wrote=True)
        await asyncio.to_thread(let_go)
    stands = await asyncio.to_thread(session.stands, uri)
    if stands != _after(len(export.batches) - 1):
        raise _changed(TABLE_CHANGED, export, f"{uri} {_said(stands)}, not {_said(_after(len(export.batches) - 1))}")
    if export.kind is ExportKind.HUGGINGFACE:
        # Held still, or the folder would be called whole by a run that was told to stop.
        await change(lambda _e, _now: None)
        _bucket, key = split_location(export.uri)
        card = dataset_card(project, export).encode()
        await written(partial(session.put, f"{key}/{HF_CARD}", card, "text/markdown; charset=utf-8"))

    def whole(e: ProjectExport, now: datetime) -> None:
        e.state, e.error, e.finished_at, e.version, e.metadata = ExportState.WRITTEN, None, now, version, ()

    return await change(whole)


def _digest(table: pa.Table) -> str:
    return hashlib.sha256(encode_batch(table)).hexdigest()


def _after(batch: int) -> tuple[int, int | None] | None:
    """How a whole table stands once ``batch`` is in it, as `ExportSession.stands` says it: no table before the first."""
    return None if batch < 0 else (batch + 1, batch)


def _said(stands: tuple[int, int | None] | None) -> str:
    return "is not there" if stands is None else f"at version {stands[0]}, by batch {stands[1]}"


def _write_batch(session: ExportSession, export: ProjectExport, batch: PublishBatch, table: pa.Table) -> int:
    """Write one batch unless the table shows it landed; refuse a table the batch before did not leave, before the write
    and after it."""
    uri = table_uri(export)
    stands, before, after = session.stands(uri), _after(batch.index - 1), _after(batch.index)
    if stands is not None and stands == after:
        logger.info("batch %d landed before its answer was had; recording it unsent", batch.index)
        return stands[0]
    if stands != before:
        raise _changed(TABLE_CHANGED, export, f"{uri} {_said(stands)}, neither {_said(before)} nor {_said(after)}")
    version = session.write(table, uri, batch=batch.index)
    if (version, batch.index) != after:
        raise _changed(TABLE_CHANGED, export, f"batch {batch.index} landed at version {version} of {uri}: something was written beside it")
    return version


def session_for(settings: StoreSettings, export: ProjectExport, lance_session: lance.Session) -> ExportSession:
    """The session one export writes on: narrowed to its own keys (the table, or the folder), its read-backs on
    ``lance_session``."""
    bucket, root = split_location(export.uri)
    return ExportSession(settings, bucket=bucket, root=root, location=export.location, session=lance_session)
