"""One case of the read-only SQL reading (`scripts/readings/sql_readings.py`), run in a process of its own so its resident memory
is that case's alone.

The job is a :class:`Job` as JSON on stdin; the process caps its own address space (``RLIMIT_AS``) first, opens the
dataset's two tables, prints ``{"event": "started"}`` once the engine is ready (the reading's deadline and kill are timed
from it), runs the job and prints its outcome as one JSON line. Every number is the process's own: its high-water mark
(``VmHWM``, reset before each run by writing ``5`` to ``/proc/self/clear_refs``), its resident set (``VmRSS``), its CPU
time (``/proc/self/stat``) and the bytes its read calls returned (``rchar``, ``/proc/self/io``; the page cache's answers
included, so it is what was read from the store's files, not what the disk did).

The engines:

- ``lance``: pylance's ``LanceDataset.sql`` (DataFusion planning over Lance's own scan, `lance/_dataset/sql.py`), on the
  table the query reads; a second table a query joins is registered as an Arrow relation (``register_arrow``), which
  pylance materialises at the call (its docstring), so the join's other side is read whole, without its blob columns.
- ``csr``: lance-csr's ``SqlEngine`` given both tables whole, as Arrow (``to_table``), read when it is built. A Lance
  dataset opened through a lance-namespace client, as every workbench source is, is read the same way: measured on
  0.20.0, ``SqlEngine`` read 189 MB of ``scale~m1``'s ``chunks`` at its build and planned a memory scan
  (``DataSourceExec: partitions=20, partition_sizes=[...]``), where the same table opened by its URI was read nothing
  at the build and planned a ``LanceRead`` with the projection and filter pushed down.
- ``csr-lance``: lance-csr's ``SqlEngine`` given both tables as Lance datasets opened by their URIs, scanned in place.
- ``datafusion``: the ``datafusion`` package over pylance's ``FFILanceTableProvider`` (`lance_docs`
  `lance/integrations/datafusion.md` § Python).

    uv run python -m scripts.readings.sql_case < job.json
"""

from __future__ import annotations

import importlib
import json
import os
import resource
import sys
import threading
import time
from pathlib import Path
from typing import Any, Literal

import lance
import lance_namespace
import pyarrow as pa
from pydantic import BaseModel, ConfigDict


Engine = Literal["lance", "csr", "csr-lance", "datafusion"]
#: How a query is stopped: ``none`` runs it to its end; ``between_batches`` stops reading at the deadline, checked as each
#: batch arrives, and closes the reader on the reading thread; ``close_other_thread`` closes the reader from another thread
#: at the deadline while a read is in flight; ``timeout`` gives lance-csr the deadline as its own ``timeout``;
#: ``row_cap`` stops reading once :attr:`Job.row_cap` rows or :attr:`Job.byte_cap` bytes have arrived; ``kill`` and
#: ``watchdog`` are the reading's (it kills this process), so here they run the query to its end.
Stop = Literal["none", "between_batches", "close_other_thread", "timeout", "row_cap", "kill", "watchdog"]
#: The tables a job reads by the names its SQL uses, and the columns the ``lance`` engine registers of a joined one.
JOINED_COLUMNS = {"documents": ["doc_id", "title", "n_chunks"]}


class Job(BaseModel):
    """What one process does."""

    model_config = ConfigDict(frozen=True)

    mode: Literal["query", "write"]
    engine: Engine
    #: The directory catalog's root and the dataset's namespace in it (``documents`` is read from there).
    catalog: str
    namespace: str
    #: The ``chunks`` table's URI: the reading's indexed shallow clone, or a scratch clone for a write.
    chunks: str
    sql: str
    #: The table the ``lance`` engine runs the query on; the others it joins are registered as Arrow.
    table: str = "chunks"
    joins: list[str] = []
    repeats: int = 3
    stop: Stop = "none"
    deadline_seconds: float = 0.0
    row_cap: int = 0
    byte_cap: int = 0
    address_bytes: int
    #: For a write: a file the statement might create, said to exist or not afterwards.
    watch_path: str = ""


def _status() -> dict[str, int]:
    """The process's memory fields from ``/proc/self/status``, in bytes."""
    fields = {}
    for line in Path("/proc/self/status").read_text(encoding="utf-8").splitlines():
        name, _, value = line.partition(":")
        if name in ("VmRSS", "VmHWM", "VmPeak", "VmSize", "Threads"):
            number = int(value.split()[0])
            fields[name] = number if name == "Threads" else number * 1024
    return fields


def _cpu_seconds() -> float:
    fields = Path("/proc/self/stat").read_text(encoding="utf-8").rsplit(")", 1)[1].split()
    return (int(fields[11]) + int(fields[12])) / os.sysconf("SC_CLK_TCK")


def _rchar() -> int:
    for line in Path("/proc/self/io").read_text(encoding="utf-8").splitlines():
        if line.startswith("rchar:"):
            return int(line.split()[1])
    raise RuntimeError("/proc/self/io names no rchar")


def _reset_peak() -> None:
    Path("/proc/self/clear_refs").write_text("5", encoding="utf-8")


def _mb(value: int) -> float:
    return round(value / 2**20, 1)


def _say(body: dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(body) + "\n")
    sys.stdout.flush()


class Tables:
    """The dataset's tables as one engine reads them."""

    def __init__(self, job: Job) -> None:
        self.job = job
        client = lance_namespace.connect("dir", {"root": job.catalog})
        self.datasets = {
            "chunks": lance.dataset(job.chunks),
            "documents": lance.dataset(namespace_client=client, table_id=[job.namespace, "documents"]),
        }
        self._csr: Any = None
        self._context: Any = None

    def build(self) -> None:
        """Make the engine: lance-csr reads its tables here; the others plan at each query."""
        if self.job.engine == "csr":
            from lance_csr import SqlEngine

            self._csr = SqlEngine({name: dataset.to_table() for name, dataset in self.datasets.items()})
        elif self.job.engine == "csr-lance":
            from lance_csr import SqlEngine

            self._csr = SqlEngine({name: lance.dataset(dataset.uri) for name, dataset in self.datasets.items()})
        elif self.job.engine == "datafusion":
            # Of the group `sql-readings` alone, which no other run of this repository installs.
            session_context = importlib.import_module("datafusion").SessionContext

            self._context = session_context()
            for name, dataset in self.datasets.items():
                self._context.register_table(name, lance.FFILanceTableProvider(dataset, with_row_id=False, with_row_addr=False))

    def reader(self, sql: str, timeout: float | None = None) -> pa.RecordBatchReader:
        job = self.job
        if job.engine in ("csr", "csr-lance"):
            return self._csr.execute_batches(sql, timeout=timeout)
        if job.engine == "datafusion":
            return pa.RecordBatchReader.from_stream(self._context.sql(sql).execute_stream())
        builder = self.datasets[job.table].sql(sql).table_name(job.table)
        for name in job.joins:
            builder = builder.register_arrow(name, self.datasets[name].to_table(columns=JOINED_COLUMNS[name]))
        return builder.build().to_stream_reader()

    def explain(self, sql: str) -> str:
        if self.job.engine in ("csr", "csr-lance"):
            return self._csr.explain(sql)
        if self.job.engine == "datafusion":
            return str(self._context.sql(sql).execution_plan().display_indent())
        batches = self.reader(f"EXPLAIN {sql}").read_all().to_pylist()
        return "\n".join(f"{row['plan_type']}:\n{row['plan']}" for row in batches)


def _after(stopped_at: float, cpu_at_stop: float) -> dict[str, Any]:
    """What the process did in the two seconds after a stop: its CPU time and resident set at each moment."""
    marks = []
    for moment in (0.1, 0.5, 1.0, 2.0):
        time.sleep(max(0.0, stopped_at + moment - time.monotonic()))
        status = _status()
        marks.append({"s": moment, "rss_mb": _mb(status["VmRSS"]), "cpu_s_since_stop": round(_cpu_seconds() - cpu_at_stop, 2), "threads": status["Threads"]})
    return {"after_stop": marks}


def _run(tables: Tables, job: Job) -> dict[str, Any]:
    """One run of the query, read as a stream and dropped batch by batch, stopped as :attr:`Job.stop` says."""
    _reset_peak()
    rss_before = _status()["VmRSS"]
    cpu_before = _cpu_seconds()
    rchar_before = _rchar()
    lance_before = lance.bytes_read_counter()
    started = time.monotonic()
    rows = answered = batches = 0
    first_batch: float | None = None
    stopped_by: str | None = None
    error: str | None = None
    timeout = job.deadline_seconds if job.stop == "timeout" else None
    reader: pa.RecordBatchReader | None = None
    closer: threading.Timer | None = None
    try:
        reader = tables.reader(job.sql, timeout=timeout)
        if job.stop == "close_other_thread":
            closer = threading.Timer(max(0.0, job.deadline_seconds - (time.monotonic() - started)), reader.close)
            closer.start()
        for batch in reader:
            batches += 1
            rows += batch.num_rows
            answered += batch.nbytes
            if first_batch is None:
                first_batch = time.monotonic() - started
            if job.stop == "between_batches" and time.monotonic() - started >= job.deadline_seconds:
                stopped_by = "deadline"
                break
            if job.stop == "row_cap" and (rows >= job.row_cap or answered >= job.byte_cap):
                stopped_by = "row cap" if rows >= job.row_cap else "byte cap"
                break
        if stopped_by is not None:
            reader.close()
    except TimeoutError as exc:
        stopped_by, error = "timeout", repr(exc)[:300]
    except Exception as exc:
        error = repr(exc)[:600]
        if "timeout" in error.lower():
            stopped_by = "timeout"
    finally:
        if closer is not None:
            closer.cancel()
    seconds = time.monotonic() - started
    status = _status()
    reading: dict[str, Any] = {
        "seconds": round(seconds, 4),
        "first_batch_seconds": None if first_batch is None else round(first_batch, 4),
        "rows": rows,
        "answered_mb": _mb(answered),
        "batches": batches,
        "peak_mb": _mb(status["VmHWM"]),
        "rss_before_mb": _mb(rss_before),
        "rss_after_mb": _mb(status["VmRSS"]),
        "peak_over_before_mb": _mb(status["VmHWM"] - rss_before),
        "cpu_s": round(_cpu_seconds() - cpu_before, 2),
        "read_calls_mb": _mb(_rchar() - rchar_before),
        "virtual_peak_mb": _mb(status["VmPeak"]),
        "stopped_by": stopped_by,
        "error": error,
    }
    if job.engine == "lance":
        reading["lance_bytes_read_mb"] = _mb(lance.bytes_read_counter() - lance_before)
    if job.stop != "none":
        reading |= _after(time.monotonic(), _cpu_seconds())
    return reading


def _query(job: Job) -> dict[str, Any]:
    opened = time.monotonic()
    tables = Tables(job)
    tables.build()
    status = _status()
    loaded = {"engine_ready_seconds": round(time.monotonic() - opened, 3), "rss_ready_mb": _mb(status["VmRSS"]), "peak_ready_mb": _mb(status["VmHWM"])}
    _say({"event": "started"})
    runs = [_run(tables, job) for _ in range(job.repeats)]
    outcome: dict[str, Any] = {"ready": loaded, "runs": runs}
    if job.stop == "none":
        try:
            outcome["plan"] = tables.explain(job.sql)
        except Exception as exc:
            outcome["plan"] = f"(no plan: {exc!r})"[:600]
    return outcome


def _write(job: Job) -> dict[str, Any]:
    """Run one statement on the scratch clone and say what it did: its answer or its refusal, the clone's version before
    and after, and whether the file it names exists afterwards."""
    tables = Tables(job)
    chunks = tables.datasets["chunks"]
    before = chunks.version
    tables.build()
    _say({"event": "started"})
    answer: dict[str, Any] = {}
    try:
        answer["answer"] = tables.reader(job.sql).read_all().to_pylist()[:5]
        answer["refused"] = False
    except Exception as exc:
        answer["refused"] = True
        answer["error"] = f"{type(exc).__name__}: {exc}"[:600]
    after = lance.dataset(job.chunks).latest_version
    answer |= {"version_before": before, "latest_version_after": after, "table_changed": after != before}
    if job.watch_path:
        answer["watched_file_exists"] = Path(job.watch_path).exists()
    return answer


def main() -> None:
    job = Job.model_validate_json(sys.stdin.buffer.read())
    resource.setrlimit(resource.RLIMIT_AS, (job.address_bytes, job.address_bytes))
    try:
        outcome = _query(job) if job.mode == "query" else _write(job)
    except MemoryError:
        outcome = {"out_of_memory": True}
    _say({"event": "done", "outcome": outcome})


if __name__ == "__main__":
    main()
