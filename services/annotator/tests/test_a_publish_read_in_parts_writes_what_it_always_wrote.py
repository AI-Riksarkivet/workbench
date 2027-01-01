"""A publish and an export read their project in parts, and write what one that held the whole project wrote: the same rows
in the same order, a publish's cut into the same batches, each the same bytes.

`fixtures/published_before_parts.json` is what the planner that read a project whole wrote of `publish_corpus`, recorded at
main's `854b3633` before it was replaced: for two byte budgets, each batch's first and last row, its key and the SHA-256 of
its body, and the SHA-256 of all its rows as JSON. That planner made an export's rows too, from its id and its time.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import cast

import pyarrow as pa
import pytest
from psycopg.types.json import Jsonb

from annotator.core.config import AnnotatorSettings
from annotator.projects.export_store import ExportSession
from annotator.projects.exports import run_export
from annotator.projects.models import ExportKind, ExportState, ExportTarget
from annotator.projects.parts import PART_BYTES
from annotator.projects.saga import run_publish
from annotator.state.store import AnnotatorStore
from services.annotator.tests.publish_corpus import AT, PROJECT, PUBLISH, SMALL_BATCH, Kept, Rows, closed, publishing
from tests.postgres import StateDatabase


RECORDED = json.loads((Path(__file__).parent / "fixtures" / "published_before_parts.json").read_text())


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("budget", "part"),
    [
        pytest.param(SMALL_BATCH, 256 * 1024, id="an-item-over-several-parts-and-batches"),
        pytest.param(16 * 1024 * 1024, PART_BYTES, id="one-batch"),
    ],
)
async def test_a_publish_writes_the_rows_the_order_the_batches_and_the_bytes_recorded_of_the_same_project(
    budget: int, part: int, state_settings: AnnotatorSettings, state_database: StateDatabase
) -> None:
    store = await AnnotatorStore.open(state_settings)
    kept = Kept()
    try:
        await publishing(store, state_database)
        await run_publish(
            store=store,
            project_id=PROJECT,
            publisher=kept,
            namespace="annotations$acme",
            subject="henry",
            batch_bytes=budget,
            key_trusted_seconds=3600,
            part_bytes=part,
        )
    finally:
        await store.close()

    assert kept.run is not None
    wrote = {"batches": kept.batches, "rows_sha256": kept.rows.hexdigest(), "inputs": [list(pair) for pair in kept.run.inputs], "metadata": kept.metadata}
    assert wrote == RECORDED[str(budget)]


class _KeptTable:
    """The store an export writes its one table to, as far as its run asks it."""

    def __init__(self) -> None:
        self.rows, self.writes = Rows(), 0

    def stands(self, uri: str) -> tuple[int, int | None] | None:
        return (self.writes, self.writes - 1) if self.writes else None

    def write(self, table: pa.Table, uri: str, *, batch: int) -> int:
        self.rows.take(table)
        self.writes += 1
        return self.writes

    def scrub(self, text: str) -> str:
        return text


@pytest.mark.asyncio
async def test_an_export_writes_the_rows_and_the_order_recorded_of_the_same_project(state_settings: AnnotatorSettings, state_database: StateDatabase) -> None:
    """The export has the recorded publish's id and time, which are all a row says of the one it was written by."""
    store = await AnnotatorStore.open(state_settings)
    kept = _KeptTable()
    try:
        await closed(store, state_database)
        await store.add_export_target(PROJECT, ExportTarget(target_id="t", kind=ExportKind.LANCE, location="s3://exports"))
        await store.begin_export(PROJECT, target_id="t", export_id=PUBLISH, uri="s3://exports/vasa.lance", started_by="henry")
        with state_database.connect() as conn:
            conn.execute("UPDATE exports SET document = document || %s", (Jsonb({"exported_at": AT.isoformat()}),))
        assert list(await store.claim_exports("run", 300)) == [PUBLISH]
        project, export = await store.get_project(PROJECT), await store.get_export(PUBLISH)
        assert project is not None and export is not None
        session = cast("ExportSession", kept)
        ended = await run_export(store=store, project=project, export=export, session=session, owner="run", batch_bytes=SMALL_BATCH, part_bytes=256 * 1024)
    finally:
        await store.close()

    assert (ended.state, len(ended.batches)) == (ExportState.WRITTEN, len(RECORDED[str(SMALL_BATCH)]["batches"]))
    assert kept.rows.hexdigest() == RECORDED[str(SMALL_BATCH)]["rows_sha256"]
