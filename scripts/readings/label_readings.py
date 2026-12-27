#!/usr/bin/env python
"""What the labels published from a dataset cost to show on its items (`make label-readings`, `docs/PERFORMANCE.md`
§ An item's published labels, #163).

A publish of 1,000,000 labels, ten on each of 100,000 items, in the table the annotator's publish writes
(`annotator.projects.publish`: its schema, its metadata, its write size), read through the viewer's own doors:

- **item**: the labels of one item, the first asked of a viewer that has never opened the table (``cold``), then of
  twenty other items (``warm``), which is what opening an item costs more with labels on, then of the last again
  (``again``), which going back to one costs;
- **document**: the labels of a whole document, ten items' of one that was not opened, as a recording or a film asks;
- **gone**: the count of the labels whose item the dataset no longer has, over the whole publish, which a person asks for.

Each on two copies of the table, as a publish leaves it and with a ``LABEL_LIST`` index on ``item_keys``, on the local disk
and in the pinned RustFS (`scripts/readings/scale_store.py`) behind the proxies of `frontend/app/perf/lakehouse.ts`, which wait
before each request to the store (each of ``--store-ms``) and each call of the catalog (``--catalog-ms``) and count both.

The tables are written once, under ``--catalog``, and kept. A case is one JSON under ``--out`` (by default
``perf-readings/<commit>[-dirty]/labels/``), and a line for each is printed. A recording on this machine, never a gate.

    uv run python -m scripts.readings.label_readings --catalog <root> [--stores disk,s3] [--store-ms 0,20] [--catalog-ms 60] [--out <dir>]
"""

from __future__ import annotations

import argparse
import contextlib
import json
import logging
import os
import statistics
import time
from collections.abc import Generator, Iterator
from datetime import UTC, datetime
from importlib.metadata import version
from pathlib import Path
from typing import Any, Final

import httpx
import lance
import lance_namespace
import pyarrow as pa
from fastapi.testclient import TestClient
from lance.namespace import RestAdapter
from lance_namespace import CreateNamespaceRequest, DropTableRequest, LanceNamespace, NamespaceAlreadyExistsError, TableNotFoundError

from annotator.projects.models import Shape
from annotator.projects.publish import build_plan, encode_batch, table_metadata
from scripts.readings import scale_store
from scripts.readings.people_readings import ADMIN_PORT, CATALOG_PORT, STORE_PORT, _process, _until, _url
from scripts.readings.scale_readings import _commit, _load, _wait_for_quiet
from scripts.readings.scale_stack import ROOT, RUSTFS_PORT
from tests.media_catalog import lake, lakehouse_rest
from tests.published import labelled, project
from workbench.lancekit.keys import unit_key
from workbench.published_labels import ROW_COUNT_KEY


ITEMS: Final = 100_000
LABELS_EACH: Final = 10
LABELS: Final = ITEMS * LABELS_EACH
#: What one write of a publish holds: 16 MiB of Arrow (`ANNOTATOR_PUBLISH_BATCH_BYTES`).
WRITE_BYTES: Final = 16 * 1024 * 1024
DATASET: Final = ("readings", "corpus")
#: The two copies of the publish: as it is written, and with an index on the items' keys.
TABLES: Final = {"as written": ("annotations", "acme", "as_written"), "with an index": ("annotations", "acme", "with_an_index")}
_STAMP: Final = {"identity": {"doc_key": "doc_id", "key_fields": ["doc_id", "chunk_id"]}, "search": {"row_table": "chunks"}}
PUBLISH: Final = "00000000000070008000000000000001"
#: How many items past the first are opened.
OTHERS: Final = 20


def _key(item: int) -> tuple[str, str]:
    return f"document-{item // 10:06d}", str(item % 10)


def _tables() -> Iterator[pa.Table]:
    """The publish's rows in the writes a publish makes: one write of the annotator's own, its rows' items and ids changed."""
    of = project("readings")

    def box(at: int) -> Shape:
        return Shape(shape_type="bbox", x=at * 10.0, y=20, width=40, height=30, label=("ship", "person")[at % 2], reviewer="dex~gina")

    items = [
        labelled(
            of,
            lake("$".join(DATASET)),
            unit_key(_key(item)),
            [box(n) for n in range(LABELS_EACH)],
            table=lake("$".join((*DATASET, "chunks"))),
            dataset_version=1,
        )
        for item in range(1000)
    ]
    plan = build_plan(of, items, publish_id=PUBLISH, published_at=datetime(2026, 12, 1, tzinfo=UTC))
    sample = pa.ipc.open_stream(encode_batch(plan.rows, {**table_metadata(of, plan, batches=1), ROW_COUNT_KEY: str(LABELS)})).read_all()
    rows = int(WRITE_BYTES / (sample.nbytes / sample.num_rows)) // LABELS_EACH * LABELS_EACH
    many = pa.concat_tables([sample] * (rows // sample.num_rows + 1)).combine_chunks()
    for start in range(0, LABELS, rows):
        write = many.slice(0, min(rows, LABELS - start))
        keys = [[unit_key(_key((start + row) // LABELS_EACH))] for row in range(write.num_rows)]
        ids = [f"{start + row:032x}" for row in range(write.num_rows)]
        for name, values in (("item_keys", keys), ("annotation_id", ids)):
            at = write.schema.get_field_index(name)
            write = write.set_column(at, write.schema.field(name), pa.array(values, write.schema.field(name).type))
        yield write


def _written(properties: dict[str, str], marker: Path) -> None:
    """Write the dataset and both copies of the publish where ``marker`` does not say they are there."""
    if marker.exists():
        return
    print("writing the tables", flush=True)
    client: LanceNamespace = lance_namespace.connect("dir", properties)
    storage = {key.removeprefix("storage."): value for key, value in properties.items() if key.startswith("storage.")} or None
    for table in ((*DATASET, "chunks"), *TABLES.values()):
        for depth in range(1, len(table)):
            with contextlib.suppress(NamespaceAlreadyExistsError):
                client.create_namespace(CreateNamespaceRequest(id=list(table[:depth])))
        # What a writing that was cut short left.
        with contextlib.suppress(TableNotFoundError):
            client.drop_table(DropTableRequest(id=list(table)))
    keys = [_key(item) for item in range(ITEMS)]
    corpus = pa.table({"doc_id": [doc for doc, _ in keys], "chunk_id": [chunk for _, chunk in keys]})
    corpus = corpus.replace_schema_metadata({"lance_media.descriptor": json.dumps(_STAMP)})
    lance.write_dataset(corpus, namespace_client=client, table_id=[*DATASET, "chunks"], storage_options=storage, mode="create", data_storage_version="2.2")
    for n, write in enumerate(_tables()):
        for table in TABLES.values():
            lance.write_dataset(write, namespace_client=client, table_id=list(table), storage_options=storage, mode="append" if n else "create")
    indexed = lance.dataset(namespace_client=client, table_id=list(TABLES["with an index"]), storage_options=storage)
    indexed.create_scalar_index("item_keys", "LABEL_LIST")
    marker.write_text("written\n", encoding="utf-8")


@contextlib.contextmanager
def _lakehouse(store: str, catalog: Path, *, store_ms: int, catalog_ms: int) -> Generator[tuple[str, str | None]]:
    """The catalog's address and, where the reading counts what was asked, its counts'."""
    if store == "disk":
        root = catalog / "disk"
        root.mkdir(parents=True, exist_ok=True)
        properties = {"root": str(root)}
        _written(properties, catalog / "disk.written")
        with RestAdapter("dir", properties, port=0) as adapter:
            yield _url(adapter.port), None
        return
    with scale_store.running(catalog) as rustfs:
        properties = {**rustfs.writer_properties(), "root": f"s3://{scale_store.BUCKET}/labels"}
        _written(properties, catalog / "s3.written")
        with RestAdapter("dir", properties, port=0) as adapter:
            environment = {
                "PATH": os.environ["PATH"],
                "RUSTFS_URL": _url(RUSTFS_PORT),
                "CATALOG_URL": _url(adapter.port),
                "STORE_PORT": str(STORE_PORT),
                "CATALOG_PORT": str(CATALOG_PORT),
                "ADMIN_PORT": str(ADMIN_PORT),
                "STORE_DELAY_MS": str(store_ms),
                "CATALOG_DELAY_MS": str(catalog_ms),
                "CATALOG_OPEN": "1",
            }
            with _process(["bun", str(ROOT / "frontend/app/perf/lakehouse.ts")], env=environment, cwd=ROOT, log=catalog / "lakehouse.log"):
                _until(lambda: httpx.get(_url(ADMIN_PORT), timeout=2).status_code == 200, "the lakehouse", 15)
                yield _url(CATALOG_PORT), _url(ADMIN_PORT)


def _asked(viewer: TestClient, admin: str | None, path: str, params: list[tuple[str, str]]) -> dict[str, Any]:
    if admin is not None:
        httpx.post(admin)
    began = time.perf_counter()
    answer = viewer.get(path, params=params)
    took = round((time.perf_counter() - began) * 1000, 1)
    answer.raise_for_status()
    summary = json.loads(answer.headers.get("x-read-summary", "{}"))
    counted = httpx.get(admin).json() if admin is not None else {}
    asked = {name: {"requests": counted[name]["requests"], "bytes": counted[name]["bytes"]} for name in ("store", "catalog") if name in counted}
    return {"ms": took, "read": summary, **asked, "body": answer.json() if path.endswith("/gone") else None}


def _taken(url: str, admin: str | None, table: tuple[str, ...]) -> dict[str, Any]:
    """What the doors take on ``table``."""
    # Read when the viewer is imported and builds its own app; the reading's sources are named to the apps it makes.
    os.environ.setdefault("WORKBENCH_SOURCES", '[{"kind": "tables", "name": "boot", "uri": "/nonexistent.lance"}]')
    os.environ.setdefault("WORKBENCH_OIDC_ENABLED", "false")
    os.environ.setdefault("WORKBENCH_INSECURE_ALLOW_UNAUTHENTICATED", "true")
    from viewer.core.config import ViewerSettings
    from viewer.main import create_viewer_app

    dataset = lake("$".join(DATASET))
    door = f"/api/datasets/{dataset}"
    named = lake("$".join(table))

    @contextlib.contextmanager
    def viewer() -> Generator[TestClient]:
        """A viewer of its own, which has opened the dataset as its page does and never the labels table."""
        made = create_viewer_app(ViewerSettings.model_validate(lakehouse_rest(url)))
        with TestClient(made) as client:
            client.get(door).raise_for_status()
            yield client

    with viewer() as client:
        listed = _asked(client, admin, f"{door}/labels", [("table", named)])
        at = client.get(f"{door}/labels", params={"table": named}).json()["publishes"][0]["at"]
    of = [("table", named), ("version", at)]
    with viewer() as client:

        def opened(item: int) -> dict[str, Any]:
            return _asked(client, admin, f"{door}/labels/item", [*(("key", part) for part in _key(item)), *of])

        cold = opened(50_005)
        warm = [opened(1 + n * (ITEMS // OTHERS)) for n in range(OTHERS)]
        again = opened(1 + (OTHERS - 1) * (ITEMS // OTHERS))
        documents = [
            _asked(client, admin, f"{door}/labels/item", [*(("key", part) for part in _key(item)), *of, ("document", "true")])
            for item in (30_005, 70_005, 90_005)
        ]
        gone = _asked(client, admin, f"{door}/labels/gone", of)
    return {"list": listed, "cold": cold, "warm": warm, "again": again, "documents": documents, "gone": gone}


def _line(case: dict[str, Any]) -> str:
    reading = case["reading"]
    warm = [one["ms"] for one in reading["warm"]]

    def cost(one: dict[str, Any]) -> str:
        store = one.get("store")
        return f"{one['ms']:7.1f} ms" + (f" ({store['requests']} requests, {store['bytes'] / 2**20:.1f} MiB)" if store else "")

    return (
        f"{case['case']:32s} first item {cost(reading['cold'])}  others half {statistics.median(warm):6.1f} most {max(warm):6.1f} ms, the first of them "
        f"{cost(reading['warm'][0])}  again {cost(reading['again'])}  "
        f"a document's {cost(reading['documents'][-1])}  list {cost(reading['list'])}  missing items counted {cost(reading['gone'])}"
    )


def main() -> None:
    parser = argparse.ArgumentParser(description=(__doc__ or "").splitlines()[0])
    parser.add_argument("--catalog", type=Path, required=True)
    parser.add_argument("--stores", default="disk,s3")
    parser.add_argument("--store-ms", default="0,20")
    parser.add_argument("--catalog-ms", type=int, default=60)
    parser.add_argument("--max-load", type=float, default=6.0)
    parser.add_argument("--out", type=Path, default=None)
    args = parser.parse_args()
    out: Path = args.out or ROOT / "perf-readings" / _commit() / "labels"
    out.mkdir(parents=True, exist_ok=True)
    args.catalog.mkdir(parents=True, exist_ok=True)
    lines = []
    # The viewers run in this process: what they would log of the stand-in's missing doors is no part of the reading.
    logging.disable(logging.CRITICAL)
    waits = [int(ms) for ms in args.store_ms.split(",")]
    for store, wait in [(name, ms) for name in args.stores.split(",") for ms in (waits if name == "s3" else [0])]:
        with _lakehouse(store, args.catalog, store_ms=wait, catalog_ms=args.catalog_ms) as (url, admin):
            for name, table in TABLES.items():
                _wait_for_quiet(args.max_load)
                before = _load()
                case = {
                    "case": f"{store}{f' {wait} ms' if store == 's3' else ''}, {name}",
                    "labels": LABELS,
                    "commit": _commit(),
                    "taken": datetime.now(UTC).isoformat(timespec="seconds"),
                    "pylance": version("pylance"),
                    "store_ms": wait if store == "s3" else None,
                    "catalog_ms": args.catalog_ms if store == "s3" else None,
                    "reading": _taken(url, admin, table),
                    "load_before": before,
                    "load_after": _load(),
                }
                (out / f"{case['case'].replace(', ', '-').replace(' ', '_')}.json").write_text(json.dumps(case, indent="\t") + "\n", encoding="utf-8")
                lines.append(_line(case))
                print(lines[-1], flush=True)


if __name__ == "__main__":
    main()
