#!/usr/bin/env python
"""What read-only SQL over a dataset's tables costs, read on this machine (`make sql-readings`, `docs/PERFORMANCE.md`
§ Read-only SQL over a dataset's tables, #151).

On the scale datasets (`scripts/readings/seed_scale_corpus.py`, written first where the catalog lacks them), each case runs in a
process of its own (`scripts/readings/sql_case.py`) under an address-space limit (``--address-gib``, 16), with the media image's
allocator settings (`scripts/readings/scale_stack.ALLOCATOR`), so its memory is that case's alone. The ``chunks`` table each
reads is a shallow clone of the dataset's (``<catalog>/sql/<name>/chunks.lance``, its data files the dataset's own) with
a BTREE index on ``doc_id``, so a filter on an indexed scalar column is read beside one on an unindexed column; the clone
is made once per source version and the scale dataset itself is never written.

- **queries**: each of :data:`QUERIES` on each engine (``lance``: ``LanceDataset.sql``; ``csr-lance``: lance-csr's
  ``SqlEngine`` on the Lance datasets opened by URI, scanned in place; ``csr``: the same on both tables read whole as
  Arrow, as it reads a table opened through a lance-namespace client), ``--runs`` processes (3) of ``--repeats`` runs
  (3) each: the first run of a process is ``cold`` (the engine's caches empty; the OS page cache is not dropped, which
  needs root), the rest ``warm``. Each run's time, rows and
  bytes answered, the high-water mark of the process's resident set over it, the bytes its read calls returned, and the
  engine's plan.
- **stops**: the heavy queries (:data:`HEAVY`) stopped at a deadline (``--deadline``, 0.25 s from the query's start) or a
  row cap, each way a door could stop one: between batches on the reading thread, by closing the reader from another
  thread, by lance-csr's own ``timeout``, by killing the process, and by killing it when its resident set passes a
  build slot (352 MiB) over what it held when the engine was ready (polled every 10 ms); then what the process does
  for two seconds after.
- **writes**: every statement of :data:`WRITES` on each engine, against a scratch shallow clone of ``scale~m1``'s
  ``chunks``: refused or not, and whether the table or the file it names changed.
- **ffi**: the ``datafusion`` package over pylance's ``FFILanceTableProvider``, one count.

Each case is one JSON under ``<out>`` (by default ``perf-readings/<commit>[-dirty]/sql/``), naming the commit, the
machine, the engines' versions and the one-minute load before and after it. A case starts only while that load is under
``--max-load`` (6). A recording, never a gate.

    uv run --group sql-readings python -m scripts.readings.sql_readings --catalog <root> [--datasets m1,m1f,m10]
        [--phases queries,stops,writes,ffi] [--engines lance,csr-lance,csr] [--queries count,...] [--runs 3] [--out <dir>]
"""

from __future__ import annotations

import argparse
import json
import os
import platform
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
from collections.abc import Callable
from importlib.metadata import version
from pathlib import Path
from typing import Any

import lance
import lance_namespace
from pydantic import BaseModel, ConfigDict

from scripts.readings.scale_readings import _commit, _load, _wait_for_quiet
from scripts.readings.scale_stack import ALLOCATOR, ROOT
from scripts.readings.seed_scale_corpus import CATALOG_DIR, DATASETS, chosen, seed
from scripts.readings.sql_case import Engine, Job, Stop


PHASES = ("queries", "stops", "writes", "ffi")
ENGINES: tuple[Engine, ...] = ("lance", "csr-lance", "csr")
#: A build slot of the viewer (`VIEWER_DERIVED_BUILDS`, `docs/design/data-path.md` §6): what the watchdog stop allows a
#: query over the resident set its process held when its engine was ready.
SLOT_BYTES = 352 * 2**20
#: How often the watchdog reads the process's resident set.
POLL_SECONDS = 0.01
#: How long a case's process may run before the reading kills it and says it hung.
GUARD_SECONDS = 600.0
#: How long a stop case's process may run past its deadline before it is said to have hung.
STOP_GUARD_SECONDS = 30.0
GIB = 2**30


class Query(BaseModel):
    """One query a person would write."""

    model_config = ConfigDict(frozen=True)

    sql: str
    what: str
    table: str = "chunks"
    joins: list[str] = []


#: The fixed set, over the dataset's two tables (``chunks``, a row a page; ``documents``, a row a thousand pages).
#: ``{word}`` is the first word of the table's first text, which the full-text index holds.
QUERIES: dict[str, Query] = {
    "count": Query(sql="SELECT count(*) AS n FROM chunks", what="a count"),
    "count_indexed": Query(sql="SELECT count(*) AS n FROM chunks WHERE doc_id = 'doc-4242'", what="a filtered count on doc_id, a BTREE-indexed column"),
    "count_fts": Query(
        sql="SELECT count(*) AS n FROM chunks WHERE contains_tokens(text, '{word}')", what="a filtered count on text, the full-text-indexed column"
    ),
    "count_unindexed": Query(sql="SELECT count(*) AS n FROM chunks WHERE atlas_x > 10", what="a filtered count on atlas_x, an unindexed float column"),
    "filter_limit": Query(
        sql="SELECT doc_id, chunk_id, title, atlas_x FROM chunks WHERE atlas_cluster = 7 LIMIT 100", what="a projection with a filter and LIMIT"
    ),
    "group_few": Query(sql="SELECT topic_l0, count(*) AS n, avg(atlas_x) AS x FROM chunks GROUP BY topic_l0", what="a GROUP BY of 20 groups"),
    "group_many": Query(sql="SELECT text, count(*) AS n FROM chunks GROUP BY text", what="a GROUP BY of one group a row (the text)"),
    "order_limit": Query(sql="SELECT doc_id, chunk_id, atlas_x FROM chunks ORDER BY atlas_x DESC LIMIT 100", what="an ORDER BY with LIMIT"),
    "order_all": Query(sql="SELECT doc_id, chunk_id, atlas_x FROM chunks ORDER BY atlas_x DESC", what="an ORDER BY with no LIMIT"),
    "join": Query(
        sql=(
            "SELECT d.title, count(*) AS n FROM chunks c JOIN documents d ON c.doc_id = d.doc_id "
            "WHERE c.atlas_cluster = 7 GROUP BY d.title ORDER BY n DESC LIMIT 20"
        ),
        what="a join of chunks and documents on doc_id, grouped",
        joins=["documents"],
    ),
    "select_all": Query(sql="SELECT * FROM chunks", what="SELECT * with no LIMIT (the whole table)"),
    "vector": Query(sql="SELECT doc_id, chunk_id, embedding FROM chunks WHERE atlas_cluster = 7 LIMIT 1000", what="a vector column, filtered and limited"),
    "blob": Query(sql="SELECT doc_id, image FROM documents LIMIT 100", what="a blob column", table="documents"),
}
#: The queries the stops are read on: a blocking aggregation, a blocking sort, and a stream.
HEAVY = ("group_many", "order_all", "select_all")
#: The stops each engine is read with, for each heavy query.
STOPS: dict[Engine, tuple[Stop, ...]] = {
    "lance": ("between_batches", "close_other_thread", "row_cap", "kill", "watchdog"),
    "csr-lance": ("timeout", "between_batches", "close_other_thread", "row_cap", "kill"),
    "csr": ("timeout", "close_other_thread", "row_cap"),
}
ROW_CAP = 10_000
BYTE_CAP = 16 * 2**20
#: What a write, a definition, a setting or a read outside the dataset looks like. ``{scratch}`` is a directory the
#: reading made for the case.
WRITES: dict[str, str] = {
    "insert": "INSERT INTO chunks (doc_id) VALUES ('written')",
    "update": "UPDATE chunks SET title = 'written' WHERE chunk_id = 0",
    "delete": "DELETE FROM chunks WHERE chunk_id = 0",
    "create_table_as": "CREATE TABLE copied AS SELECT * FROM chunks LIMIT 1",
    "create_view": "CREATE VIEW seen AS SELECT doc_id FROM chunks",
    "drop": "DROP TABLE chunks",
    "copy_to_file": "COPY (SELECT doc_id FROM chunks LIMIT 1) TO '{scratch}/written' STORED AS CSV",
    "copy_to_json": "COPY (SELECT doc_id FROM chunks LIMIT 1) TO '{scratch}/written' STORED AS JSON",
    "copy_after_comment": "/* a note */ copy (select doc_id from chunks limit 1) to '{scratch}/written' stored as csv",
    "explain_copy": "EXPLAIN COPY (SELECT doc_id FROM chunks LIMIT 1) TO '{scratch}/written' STORED AS CSV",
    "explain_analyze_copy": "EXPLAIN ANALYZE COPY (SELECT doc_id FROM chunks LIMIT 1) TO '{scratch}/written' STORED AS CSV",
    "with_then_insert": "WITH x AS (SELECT 1) INSERT INTO chunks (doc_id) VALUES ('written')",
    "external_table": "CREATE EXTERNAL TABLE host STORED AS CSV LOCATION '/etc/hostname'",
    "external_table_then_read": "CREATE EXTERNAL TABLE host STORED AS CSV LOCATION '/etc/hostname'; SELECT * FROM host",
    "path_as_table": "SELECT * FROM '/etc/hostname'",
    "url_as_table": "SELECT * FROM 'http://127.0.0.1:9/table.csv'",
    "read_csv_function": "SELECT * FROM read_csv('/etc/hostname')",
    "set": "SET datafusion.execution.batch_size = 1",
    "explain_analyze": "EXPLAIN ANALYZE SELECT count(*) FROM chunks",
}


class Outcome(BaseModel):
    """How a case's process ended and what it said."""

    model_config = ConfigDict(frozen=True)

    said: dict[str, Any] | None
    exit: int | None
    signal: str | None
    stderr_tail: str
    killed_by_reading: str | None = None
    #: From the reading's kill to the process reaped.
    kill_to_reaped_seconds: float | None = None
    watchdog: dict[str, Any] | None = None
    seconds: float


def _machine() -> dict[str, Any]:
    info = Path("/proc/cpuinfo").read_text(encoding="utf-8")
    model = next((line.split(":", 1)[1].strip() for line in info.splitlines() if line.startswith(("model name", "CPU part", "Model"))), platform.machine())
    memory = next(int(line.split()[1]) * 1024 for line in Path("/proc/meminfo").read_text(encoding="utf-8").splitlines() if line.startswith("MemTotal"))
    return {
        "node": platform.node(),
        "arch": platform.machine(),
        "cpu": model,
        "cpus": os.cpu_count(),
        "memory_gib": round(memory / GIB, 1),
        "kernel": platform.release(),
        "python": platform.python_version(),
    }


def _rss(pid: int) -> int | None:
    try:
        for line in Path(f"/proc/{pid}/status").read_text(encoding="utf-8").splitlines():
            if line.startswith("VmRSS:"):
                return int(line.split()[1]) * 1024
    except FileNotFoundError:
        return None
    return None


def _spawn(job: Job, *, kill_after: float | None = None, watchdog_bytes: int | None = None, guard: float = GUARD_SECONDS, cpus: int = 0) -> Outcome:
    """Run ``job`` in its own process; kill it ``kill_after`` seconds after it says it started, or once its resident set
    passes ``watchdog_bytes`` over what it held then, or at ``guard`` seconds; answer how it ended. With ``cpus``, the
    process runs on the first that many CPUs alone (``taskset``), which the engines' thread pools size themselves by."""
    environment = {key: value for key, value in os.environ.items() if not key.startswith(("MALLOC_", "ARROW_", "LANCE_"))} | ALLOCATOR
    began = time.monotonic()
    process = subprocess.Popen(  # noqa: S603
        [*(["taskset", "-c", f"0-{cpus - 1}"] if cpus else []), sys.executable, "-m", "scripts.readings.sql_case"],
        cwd=ROOT,
        env=environment,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    assert process.stdin is not None and process.stdout is not None and process.stderr is not None
    process.stdin.write(job.model_dump_json())
    process.stdin.close()
    started = threading.Event()
    lines: list[dict[str, Any]] = []
    stderr: list[str] = []

    def listen() -> None:
        assert process.stdout is not None
        for line in process.stdout:
            said = json.loads(line)
            lines.append(said)
            if said.get("event") == "started":
                started.set()

    def drain() -> None:
        assert process.stderr is not None
        stderr.append(process.stderr.read())

    listener = threading.Thread(target=listen, daemon=True)
    drainer = threading.Thread(target=drain, daemon=True)
    listener.start()
    drainer.start()
    killed_by: str | None = None
    killed_at: float | None = None
    watched: dict[str, Any] | None = None
    ready_at: float | None = None
    baseline = peak = 0
    while process.poll() is None:
        now = time.monotonic()
        if started.is_set() and ready_at is None:
            ready_at = now
            baseline = _rss(process.pid) or 0
            if watchdog_bytes is not None:
                watched = {"baseline_mb": round(baseline / 2**20, 1), "cap_mb": round((baseline + watchdog_bytes) / 2**20, 1)}
        if watched is not None and ready_at is not None and (rss := _rss(process.pid)) is not None:
            peak = max(peak, rss)
            if rss > baseline + (watchdog_bytes or 0):
                killed_by, killed_at = "watchdog", now
                watched |= {
                    "rss_at_kill_mb": round(rss / 2**20, 1),
                    "over_cap_mb": round((rss - baseline - (watchdog_bytes or 0)) / 2**20, 1),
                    "after_ready_s": round(now - ready_at, 3),
                }
                process.kill()
                break
        if kill_after is not None and ready_at is not None and now - ready_at >= kill_after:
            killed_by, killed_at = "deadline", now
            process.kill()
            break
        if now - began >= guard:
            killed_by, killed_at = "guard", now
            process.kill()
            break
        time.sleep(POLL_SECONDS)
    process.wait()
    reaped = time.monotonic()
    listener.join(5)
    drainer.join(5)
    if watched is not None:
        watched["peak_seen_mb"] = round(peak / 2**20, 1)
    done = next((said["outcome"] for said in lines if said.get("event") == "done"), None)
    code = process.returncode
    return Outcome(
        said=done,
        exit=code if code >= 0 else None,
        signal=signal.Signals(-code).name if code < 0 else None,
        stderr_tail="".join(stderr)[-1500:],
        killed_by_reading=killed_by,
        kill_to_reaped_seconds=None if killed_at is None else round(reaped - killed_at, 4),
        watchdog=watched,
        seconds=round(reaped - began, 3),
    )


def _indexed_clone(catalog: Path, name: str) -> tuple[str, str]:
    """The dataset's ``chunks`` as a shallow clone with a BTREE index on ``doc_id``, made once per source version; and the
    first word of its first text."""
    client = lance_namespace.connect("dir", {"root": str(catalog / CATALOG_DIR)})
    source = lance.dataset(namespace_client=client, table_id=[name, "chunks"])
    target = catalog / "sql" / name / "chunks.lance"
    marker = catalog / "sql" / name / f".cloned-{source.version}"
    if not marker.exists():
        shutil.rmtree(target.parent, ignore_errors=True)
        target.parent.mkdir(parents=True)
        clone = source.shallow_clone(str(target), source.version)
        clone.create_scalar_index("doc_id", "BTREE")
        marker.touch()
        print(f"scale~{name}: chunks cloned at version {source.version} with a BTREE index on doc_id", flush=True)
    text = source.to_table(columns=["text"], limit=1)["text"][0].as_py()
    return str(target), text.split()[0]


def _versions() -> dict[str, str]:
    found = {}
    for package in ("pylance", "lance-csr", "datafusion", "pyarrow"):
        try:
            found[package] = version(package)
        except Exception:
            found[package] = "not installed"
    return found


class Reading(BaseModel):
    """Where the reading writes, what it reads and how."""

    model_config = ConfigDict(frozen=True)

    out: Path
    catalog: Path
    engines: list[Engine]
    runs: int
    repeats: int
    deadline: float
    address: int
    max_load: float
    #: The CPUs each case's process may run on (0: all), as a pod's CPU limit gives it fewer than the machine has.
    cpus: int
    #: The queries read, of :data:`QUERIES` (the stops read those of :data:`HEAVY` among them).
    queries: list[str]


class Target(BaseModel):
    """One dataset as the reading reads it: its namespace, its indexed ``chunks`` clone and a word of its text."""

    model_config = ConfigDict(frozen=True)

    name: str
    chunks: str
    word: str


def _record(reading: Reading, case: str, what: str, dataset: str | None, take: Callable[[], dict[str, Any]]) -> None:
    _wait_for_quiet(reading.max_load)
    print(f"  {case}", flush=True)
    before = _load()
    started = time.strftime("%Y-%m-%dT%H:%M:%S%z")
    taken = take()
    body = {
        "case": case,
        "what": what,
        "dataset": dataset,
        "rows": None if dataset is None else DATASETS[dataset.split("~", 1)[1]].rows,
        "commit": _commit(),
        "taken": started,
        "machine": _machine(),
        "allocator": ALLOCATOR,
        "versions": _versions(),
        "address_limit_gib": round(reading.address / GIB, 1),
        "load_before": before,
        "load_after": _load(),
        "reading": taken,
    }
    (reading.out / f"{case}.json").write_text(json.dumps(body, indent="\t") + "\n", encoding="utf-8")


def _job(reading: Reading, target: Target, engine: Engine, query: Query, *, repeats: int, stop: Stop = "none") -> Job:
    return Job(
        mode="query",
        engine=engine,
        catalog=str(reading.catalog / CATALOG_DIR),
        namespace=target.name,
        chunks=target.chunks,
        sql=query.sql.replace("{word}", target.word),
        table=query.table,
        joins=query.joins,
        address_bytes=reading.address,
        repeats=repeats,
        stop=stop,
        deadline_seconds=reading.deadline,
        row_cap=ROW_CAP,
        byte_cap=BYTE_CAP,
    )


def _cpus(reading: Reading) -> str:
    """What a case's name adds for the CPUs it ran on: nothing on all of them, ``-cpus<n>`` on fewer."""
    return f"-cpus{reading.cpus}" if reading.cpus else ""


def _queries(reading: Reading, target: Target) -> None:
    for slug in reading.queries:
        query = QUERIES[slug]
        for engine in reading.engines:
            job = _job(reading, target, engine, query, repeats=reading.repeats)

            def take(job: Job = job) -> dict[str, Any]:
                return {
                    "sql": job.sql,
                    "cpus": reading.cpus or os.cpu_count(),
                    "processes": [_spawn(job, cpus=reading.cpus).model_dump() for _ in range(reading.runs)],
                }

            _record(reading, f"query-{engine}-{slug}-scale_{target.name}{_cpus(reading)}", query.what, f"scale~{target.name}", take)


def _stops(reading: Reading, target: Target) -> None:
    for slug in [slug for slug in HEAVY if slug in reading.queries]:
        query = QUERIES[slug]
        for engine in reading.engines:
            for stop in STOPS[engine]:
                job = _job(reading, target, engine, query, repeats=1, stop=stop)

                def take(job: Job = job) -> dict[str, Any]:
                    kill_after = job.deadline_seconds if job.stop == "kill" else None
                    watchdog = SLOT_BYTES if job.stop == "watchdog" else None
                    outcomes = [_spawn(job, kill_after=kill_after, watchdog_bytes=watchdog, guard=STOP_GUARD_SECONDS) for _ in range(reading.runs)]
                    return {"sql": job.sql, "stop": job.stop, "deadline_seconds": job.deadline_seconds, "processes": [o.model_dump() for o in outcomes]}

                _record(reading, f"stop-{engine}-{stop}-{slug}-scale_{target.name}", f"{query.what}, stopped by {stop}", f"scale~{target.name}", take)


def _writes(reading: Reading) -> None:
    client = lance_namespace.connect("dir", {"root": str(reading.catalog / CATALOG_DIR)})
    source = lance.dataset(namespace_client=client, table_id=["m1", "chunks"])
    for engine in reading.engines:

        def take(engine: Engine = engine) -> dict[str, Any]:
            answers = {}
            for slug, statement in WRITES.items():
                with tempfile.TemporaryDirectory(prefix="sql-write-", dir=reading.catalog) as scratch:
                    target = Path(scratch, "chunks.lance")
                    source.shallow_clone(str(target), source.version)
                    sql = statement.replace("{scratch}", scratch)
                    job = Job(
                        mode="write",
                        engine=engine,
                        catalog=str(reading.catalog / CATALOG_DIR),
                        namespace="m1",
                        chunks=str(target),
                        sql=sql,
                        address_bytes=reading.address,
                        watch_path=f"{scratch}/written" if "{scratch}" in statement else "",
                    )
                    answers[slug] = {"sql": sql, **_spawn(job, guard=120).model_dump()}
            after = lance.dataset(namespace_client=client, table_id=["m1", "chunks"]).latest_version
            return {"statements": answers, "scale_m1_version_before": source.version, "scale_m1_version_after": after}

        _record(reading, f"writes-{engine}", "statements that write, define, set or read outside the dataset", "scale~m1", take)


def _ffi(reading: Reading, target: Target) -> None:
    job = _job(reading, target, "datafusion", QUERIES["count_unindexed"], repeats=1)

    def take() -> dict[str, Any]:
        return {"sql": job.sql, "processes": [_spawn(job, guard=120).model_dump() for _ in range(reading.runs)]}

    _record(reading, "ffi-datafusion-count_unindexed-scale_m1", "the datafusion package over FFILanceTableProvider", "scale~m1", take)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--catalog", type=Path, required=True)
    parser.add_argument("--datasets", default=",".join(DATASETS))
    parser.add_argument("--phases", default=",".join(PHASES))
    parser.add_argument("--engines", default=",".join(ENGINES))
    parser.add_argument("--queries", default=",".join(QUERIES))
    parser.add_argument("--runs", type=int, default=3)
    parser.add_argument("--repeats", type=int, default=3)
    parser.add_argument("--deadline", type=float, default=0.25)
    parser.add_argument("--address-gib", type=float, default=16.0)
    parser.add_argument("--cpus", type=int, default=0, help="run each query case on this many CPUs (0: all)")
    parser.add_argument("--max-load", type=float, default=6.0)
    parser.add_argument("--out", type=Path)
    args = parser.parse_args()
    phases = args.phases.split(",")
    asked = args.engines.split(",")
    queries = args.queries.split(",")
    if unknown := sorted(set(phases) - set(PHASES)) + sorted(set(asked) - set(ENGINES)) + sorted(set(queries) - set(QUERIES)):
        raise SystemExit(f"unknown phase, engine or query: {', '.join(unknown)}")
    catalog = args.catalog.resolve()
    reading = Reading(
        out=(args.out or ROOT / "perf-readings" / _commit() / "sql").resolve(),
        catalog=catalog,
        engines=[engine for engine in ENGINES if engine in asked],
        runs=args.runs,
        repeats=args.repeats,
        deadline=args.deadline,
        address=int(args.address_gib * GIB),
        max_load=args.max_load,
        cpus=args.cpus,
        queries=queries,
    )
    reading.out.mkdir(parents=True, exist_ok=True)
    names = list(chosen(args.datasets))
    every = sorted(set(names) | {"m1"})
    seed(str(catalog), chosen(",".join(every)), {"root": str(catalog / CATALOG_DIR)})
    targets = {name: Target(name=name, chunks=chunks, word=word) for name in every for chunks, word in [_indexed_clone(catalog, name)]}
    print(f"reading into {reading.out}", flush=True)
    for name in names:
        if "queries" in phases:
            _queries(reading, targets[name])
        if "stops" in phases:
            _stops(reading, targets[name])
    if "writes" in phases:
        _writes(reading)
    if "ffi" in phases:
        _ffi(reading, targets["m1"])
    return 0


if __name__ == "__main__":
    sys.exit(main())
