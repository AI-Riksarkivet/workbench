#!/usr/bin/env python
"""The data path at scale, read on this machine (`make scale-readings`, `docs/PERFORMANCE.md` § The data path at scale).

For each store (``--store``: the local disk under the catalog, the pinned RustFS behind a delay, `scripts/readings/scale_store.py`,
read once for each ``--latency-ms``, or both in turn) it writes the datasets the store lacks
(`scripts/readings/seed_scale_corpus.seed`), then for each dataset starts the local stack (`scripts/local-stack.sh`, sign-in off,
on the loopback, on ports of its own so a `make local` beside it is untouched, `scripts/readings/scale_stack.py`) reading only
those datasets, takes a reading, and stops the stack, three times:

- **server**: on a stack that has answered nothing (``-cold``), the atlas's chunk list, its sample where the space is past
  what a page reads whole, and every chunk; then table pages,
  sorted pages and full-text pages, first and repeated, and the search service's full-text search; the same again on that
  stack (``-warm``); then 1, 8, 32 and 64 readers at once of pages, full-text pages and sorted pages. The viewer's memory (its resident set and its peak, from
  ``/proc``) after each.
- **memory** (a new stack): 100 pages sorted by a number, 75 sorted by the text column, then 300 sorted by a number with
  4 readers at once, the viewer's memory after every 25 (one reader) or 100 (four).
- **browser** (a new stack): the atlas in Chromium on the machine's GPU (`frontend/app/perf/scale.ts`), first against the
  stack that has answered nothing, then against it again, each its own run; a run that fails is named at the end and the
  reading exits 1.

Each case is one JSON under ``<out>`` (by default ``perf-readings/<commit>[-dirty]/scale/``; with ``--runs 2``,
``<out>/run-1`` and ``<out>/run-2``), naming the commit, the
machine, pylance, the one-minute load average before and after it, and the store it read (on the object store, the
delay and what the store answered). A case starts only while that load is under
``--max-load`` (6), as another project has priority on the reference machine. The numbers depend on the hardware: they
are recorded and compared by a person, and no gate reads them.

    uv run python -m scripts.readings.scale_readings --catalog <root> [--datasets m1,m1f,m10] [--phases server,memory,browser]
        [--store disk|s3|disk,s3] [--latency-ms 0,20] [--out <dir>] [--runs 2]

SIGTERM and SIGHUP stop it as Ctrl-C does, the stack and RustFS with it.
"""

from __future__ import annotations

import argparse
import concurrent.futures
import contextlib
import io
import json
import os
import platform
import random
import re
import signal
import subprocess
import sys
import threading
import time
import urllib.parse
from collections.abc import Callable, Generator, Mapping
from importlib.metadata import version
from pathlib import Path
from types import FrameType
from typing import Any

import httpx
import pyarrow as pa
from pydantic import BaseModel, ConfigDict

from scripts.readings import scale_stack, scale_store
from scripts.readings.scale_stack import ALLOCATOR, LOOPBACK, PORTS, ROOT
from scripts.readings.scale_store import ObjectStore
from scripts.readings.seed_scale_corpus import CATALOG_DIR, DATASETS, chosen, seed


READERS = (1, 8, 32, 64)
PHASES = ("server", "memory", "browser")
STORES = ("disk", "s3")
#: The browser cases, each its own run of `frontend/app/perf/scale.ts` on one stack.
BROWSER_CASES = ("cold", "warm")


class Stack(BaseModel):
    """Where the reading's stack listens and keeps its files."""

    model_config = ConfigDict(frozen=True, arbitrary_types_allowed=True)

    catalog: Path
    out: Path
    #: The declaration the stack reads: the disk's (`scripts/readings/scale-sources.json`) or the object store's, written for it.
    sources: Path
    #: The object store the datasets are read from, or none for the local disk.
    store: ObjectStore | None = None

    @property
    def suffix(self) -> str:
        """What a case's name adds for where it read: nothing on the disk, ``-s3-<delay>ms`` on the object store."""
        return "" if self.store is None else f"-s3-{self.store.latency_ms}ms"

    def store_reading(self) -> dict[str, Any]:
        """Where the case read, and on the object store the delay each request was given and what the store answered."""
        if self.store is None:
            return {"kind": "disk"}
        traffic = self.store.traffic.snapshot()
        return {"kind": "s3", "server": "RustFS (.localbin/rustfs) on the loopback", "injected_latency_ms": self.store.latency_ms, **traffic}

    @property
    def viewer(self) -> str:
        return f"http://{LOOPBACK}:{PORTS['VIEWER_PORT']}/api"

    @property
    def search(self) -> str:
        return f"http://{LOOPBACK}:{PORTS['SEARCH_PORT']}/api"

    @property
    def edge(self) -> str:
        return f"http://{LOOPBACK}:{PORTS['EDGE_PORT']}"

    def environment(self) -> dict[str, str]:
        """The stack's environment (`scripts/readings/scale_stack.stack_environment`): no store credential reaches it, the object
        store being read anonymously (`scripts/readings/scale_store.py`)."""
        return scale_stack.stack_environment(self.catalog, self.sources)


def _commit(checkout: Path = ROOT) -> str:
    def git(*args: str) -> str:
        return subprocess.run(["git", "-C", str(checkout), *args], check=True, capture_output=True, text=True).stdout.strip()  # noqa: S603, S607

    dirty = git("status", "--porcelain", "--", "packages", "services", "frontend", "scripts", "pyproject.toml", "uv.lock") != ""
    return git("rev-parse", "--short=8", "HEAD") + ("-dirty" if dirty else "")


def _load() -> float:
    return round(os.getloadavg()[0], 2)


def _wait_for_quiet(max_load: float) -> None:
    while (load := _load()) > max_load:
        print(f"  the one-minute load is {load}, over {max_load}: waiting", flush=True)
        time.sleep(30)


def _pid(port: int) -> int:
    """The process listening on ``port`` (the service itself, under `uv run`)."""
    listening = subprocess.run(["ss", "-ltnpH", f"sport = :{port}"], check=True, capture_output=True, text=True).stdout  # noqa: S603, S607
    found = re.search(r"pid=(\d+)", listening)
    if not found:
        raise RuntimeError(f"nothing listens on port {port}")
    return int(found.group(1))


def _memory(pid: int) -> dict[str, float]:
    """The process's resident set now and at its peak, in MB (``VmRSS``, ``VmHWM``)."""
    fields = dict(line.split(":", 1) for line in Path(f"/proc/{pid}/status").read_text(encoding="utf-8").splitlines() if ":" in line)
    return {"rss_mb": round(int(fields["VmRSS"].split()[0]) / 1024, 1), "peak_mb": round(int(fields["VmHWM"].split()[0]) / 1024, 1)}


def _answering(stack: Stack) -> bool:
    """Whether each service answers its liveness probe and the edge its configuration."""
    probes = [f"http://{LOOPBACK}:{PORTS[port]}/livez" for port in ("VIEWER_PORT", "SEARCH_PORT", "ANNOTATOR_PORT")] + [f"{stack.edge}/config.json"]
    try:
        return all(httpx.get(probe, timeout=2).status_code == 200 for probe in probes)
    except httpx.HTTPError:
        return False


@contextlib.contextmanager
def _running(stack: Stack, log_name: str) -> Generator[None]:
    """The local stack, started on the reading's ports over the catalog, and stopped however the block ends; its log is
    kept under ``<catalog>/logs``, beside the data it read, so ``<out>`` holds the readings alone."""
    environment = stack.environment()
    stack.out.mkdir(parents=True, exist_ok=True)
    (stack.catalog / "logs").mkdir(parents=True, exist_ok=True)
    with (stack.catalog / "logs" / f"{log_name}.log").open("w", encoding="utf-8") as log:
        script = ["bash", str(ROOT / "scripts" / "local-stack.sh")]
        process = subprocess.Popen(script, env=environment, stdout=log, stderr=subprocess.STDOUT, start_new_session=True)  # noqa: S603
        try:
            for _ in range(240):
                if process.poll() is not None:
                    raise RuntimeError(f"the stack stopped while starting (exit {process.returncode}); see {log.name}")
                if _answering(stack):
                    break
                time.sleep(0.5)
            else:
                raise RuntimeError(f"the stack did not answer within 120 s; see {log.name}")
            yield
        finally:
            subprocess.run([*script, "stop"], env=environment, check=False, stdout=log, stderr=subprocess.STDOUT)  # noqa: S603
            try:
                process.wait(timeout=60)
            except subprocess.TimeoutExpired:
                # The stack runs in a session of its own (start_new_session): every process it started is in it.
                print(f"  the stack did not stop within 60 s of being asked; killing its session {process.pid}", flush=True)
                with contextlib.suppress(ProcessLookupError):
                    os.killpg(process.pid, signal.SIGKILL)
                process.wait(timeout=30)


def _quote(dataset: str) -> str:
    return urllib.parse.quote(dataset, safe="")


def _table(body: bytes) -> pa.Table:
    return pa.ipc.open_stream(io.BytesIO(body)).read_all()


def _pct(values: list[float], p: float) -> float | None:
    if not values:
        return None
    ordered = sorted(values)
    return round(ordered[min(len(ordered) - 1, int(len(ordered) * p))], 1)


def _timed(client: httpx.Client, url: str, params: Mapping[str, Any] | None = None, headers: Mapping[str, str] | None = None) -> tuple[httpx.Response, float]:
    started = time.perf_counter()
    response = client.get(url, params=params, headers=headers)
    return response, round((time.perf_counter() - started) * 1000, 1)


def _atlas(stack: Stack, dataset: str, client: httpx.Client) -> dict[str, Any]:
    """The atlas's chunk list (its first read on a stack that has answered nothing, repeats, and a revalidation) and every
    chunk it names, fetched 8 at a time as the page does, twice."""
    viewer = _pid(PORTS["VIEWER_PORT"])
    listed = f"{stack.viewer}/atlas/points?dataset={_quote(dataset)}"
    out: dict[str, Any] = {"viewer_start": _memory(viewer)}
    response, cold = _timed(client, listed)
    out["list_first"] = {"ms": cold, "status": response.status_code, "bytes": len(response.content)}
    if response.status_code != 200:
        out["list_refused"] = response.text[:500]
        return out
    chunks = _table(response.content)
    metadata = chunks.schema.metadata or {}
    out["points"] = int(metadata[b"count"]) if b"count" in metadata else None
    out["whole"] = int(metadata[b"whole"]) if b"whole" in metadata else None
    out["chunks"] = chunks.num_rows
    out["boxed_chunks"] = sum(1 for box in chunks.column("min_x").to_pylist() if box is not None) if "min_x" in chunks.column_names else 0
    out["viewer_after_list"] = _memory(viewer)
    # A space past what a page reads whole is drawn from its sample first: its first read, as the page asks it next.
    if out["points"] is not None and out["whole"] is not None and out["points"] > out["whole"]:
        # Read at the table version the chunk list was planned at, as the page asks it.
        at = f"{stack.viewer}/atlas/sample?dataset={_quote(dataset)}&version={_quote(metadata[b'version'].decode())}"
        sampled, ms = _timed(client, at)
        drawn = _table(sampled.content).num_rows if sampled.status_code == 200 else None
        out["sample_first"] = {"ms": ms, "status": sampled.status_code, "bytes": len(sampled.content), "points": drawn}
        out["sample_repeat_ms"] = [_timed(client, at)[1] for _ in range(3)]
        out["viewer_after_sample"] = _memory(viewer)
    out["list_repeat_ms"] = [_timed(client, listed)[1] for _ in range(5)]
    revalidated, ms = _timed(client, listed, headers={"If-None-Match": response.headers.get("etag", "")})
    out["list_unchanged"] = {"ms": ms, "status": revalidated.status_code, "bytes": len(revalidated.content)}
    rows = chunks.to_pylist()

    def fetch(row: Mapping[str, Any]) -> tuple[httpx.Response, float]:
        params = {"dataset": dataset, "fragment": row["fragment"], "start": row["start"], "end": row["end"]}
        return _timed(client, f"{stack.viewer}/atlas/points/{row['id']}", params=params)

    for label in ("every_chunk_first", "every_chunk_again"):
        started = time.perf_counter()
        with concurrent.futures.ThreadPoolExecutor(8) as pool:
            answers = list(pool.map(fetch, rows))
        times = [ms for _, ms in answers]
        out[label] = {
            "wall_s": round(time.perf_counter() - started, 2),
            "mb": round(sum(len(r.content) for r, _ in answers) / 1e6, 1),
            "sent_mb": round(sum(r.num_bytes_downloaded for r, _ in answers) / 1e6, 1),
            "statuses": sorted({r.status_code for r, _ in answers}),
            "p50_ms": _pct(times, 0.5),
            "p95_ms": _pct(times, 0.95),
        }
        out[f"viewer_after_{label}"] = _memory(viewer)
    return out


def _words(stack: Stack, dataset: str, client: httpx.Client) -> list[str]:
    """Words the table holds, from its first 200 rows, for the full-text reads."""
    page = client.get(f"{stack.viewer}/datasets/{_quote(dataset)}/tables/chunks/rows", params={"limit": 200})
    page.raise_for_status()
    return sorted({word for text in _table(page.content).column("text").to_pylist() for word in text.split()})


def _table_reads(stack: Stack, dataset: str, client: httpx.Client, words: list[str]) -> dict[str, Any]:
    """Each read three times: its first answer, then two repeats."""
    rows = f"{stack.viewer}/datasets/{_quote(dataset)}/tables/chunks/rows"
    viewer, search = _pid(PORTS["VIEWER_PORT"]), _pid(PORTS["SEARCH_PORT"])
    one, two = words[0], f"{words[1]} {words[2]}"
    reads: dict[str, tuple[str, dict[str, Any], int]] = {
        "page": (rows, {"limit": 50}, 3),
        "page_at_100000": (rows, {"limit": 50, "offset": 100_000}, 3),
        "page_past_the_deepest": (rows, {"limit": 50, "offset": 5_000_000}, 1),
        "sorted_by_a_number": (rows, {"limit": 50, "sort": "atlas_x"}, 3),
        "sorted_by_the_text_descending": (rows, {"limit": 50, "sort": "text", "order": "desc"}, 3),
        "full_text_one_word": (rows, {"limit": 50, "q": one, "column": "text"}, 3),
        "full_text_two_words": (rows, {"limit": 50, "q": two, "column": "text"}, 3),
        "documents": (f"{stack.viewer}/documents", {"dataset": dataset, "limit": 50}, 3),
        "search_full_text_one_word": (f"{stack.search}/search", {"q": one, "dataset": dataset, "mode": "fts", "n": 50}, 3),
        "search_full_text_two_words": (f"{stack.search}/search", {"q": two, "dataset": dataset, "mode": "fts", "n": 50}, 3),
    }
    out: dict[str, Any] = {"words": {"one": one, "two": two}, "viewer_start": _memory(viewer), "search_start": _memory(search)}
    for name, (url, params, times) in reads.items():
        answers = [_timed(client, url, params=params) for _ in range(times)]
        last = answers[-1][0]
        read: dict[str, Any] = {"status": last.status_code, "first_ms": answers[0][1], "repeat_ms": [ms for _, ms in answers[1:]], "bytes": len(last.content)}
        if last.status_code == 200 and last.headers.get("content-type", "").startswith("application/vnd.apache.arrow"):
            read["rows"] = _table(last.content).num_rows
        elif last.status_code != 200:
            read["detail"] = last.text[:300]
        out[name] = read
    out["viewer_end"], out["search_end"] = _memory(viewer), _memory(search)
    return out


def _readers(stack: Stack, dataset: str, words: list[str]) -> dict[str, Any]:
    """Pages at random offsets to 100,000, full-text pages of two random words, and pages sorted by a number at random
    offsets to 5,000, each by 1, 8, 32 and 64 readers at once (30 requests alone, else 12 a reader)."""
    rows = f"{stack.viewer}/datasets/{_quote(dataset)}/tables/chunks/rows"
    chooser = random.Random(3)  # noqa: S311 - which page a reader asks for, not a secret
    local = threading.local()
    lock = threading.Lock()

    def params(kind: str) -> dict[str, Any]:
        with lock:
            if kind == "pages":
                return {"limit": 50, "offset": chooser.randrange(0, 100_000)}
            if kind == "full_text":
                return {"limit": 50, "column": "text", "q": f"{chooser.choice(words)} {chooser.choice(words)}"}
            return {"limit": 50, "sort": "atlas_x", "offset": chooser.randrange(0, 5000)}

    def read(kind: str) -> tuple[str, float]:
        if not hasattr(local, "client"):
            local.client = httpx.Client(timeout=300)
        try:
            response, ms = _timed(local.client, rows, params=params(kind))
        except httpx.HTTPError as error:
            return type(error).__name__, 0.0
        return str(response.status_code), ms

    viewer = _pid(PORTS["VIEWER_PORT"])
    out: dict[str, Any] = {"viewer_start": _memory(viewer)}
    for kind in ("pages", "full_text", "sorted_by_a_number"):
        for readers in READERS:
            count = 30 if readers == 1 else readers * 12
            started = time.perf_counter()
            with concurrent.futures.ThreadPoolExecutor(readers) as pool:
                answers = list(pool.map(read, [kind] * count))
            wall = time.perf_counter() - started
            ok = [ms for status, ms in answers if status == "200"]
            statuses: dict[str, int] = {}
            for status, _ in answers:
                statuses[status] = statuses.get(status, 0) + 1
            out[f"{kind}@{readers}"] = {
                "requests": count,
                "statuses": statuses,
                "per_s": round(count / wall, 1),
                "p50_ms": _pct(ok, 0.5),
                "p95_ms": _pct(ok, 0.95),
                "max_ms": round(max(ok), 1) if ok else None,
                "viewer": _memory(viewer),
            }
            print(f"    {kind} by {readers}: {out[f'{kind}@{readers}']}", flush=True)
    return out


def _sorted_memory(stack: Stack, dataset: str) -> dict[str, Any]:
    """The viewer's memory over sorted pages at random offsets to 5,000: 4 rounds of 25 sorted by a number, 3 of 25 sorted
    by the text column (descending), then 3 rounds of 100 sorted by a number with 4 readers at once."""
    rows = f"{stack.viewer}/datasets/{_quote(dataset)}/tables/chunks/rows"
    chooser = random.Random(5)  # noqa: S311 - which page a reader asks for, not a secret
    viewer = _pid(PORTS["VIEWER_PORT"])
    local = threading.local()

    def read(sort: dict[str, str]) -> str:
        if not hasattr(local, "client"):
            local.client = httpx.Client(timeout=300)
        try:
            return str(local.client.get(rows, params={"limit": 50, **sort, "offset": chooser.randrange(0, 5000)}).status_code)
        except httpx.HTTPError as error:
            return type(error).__name__

    out: dict[str, Any] = {"viewer_start": _memory(viewer), "rounds": []}
    plan = (
        [("a number", {"sort": "atlas_x"}, 1)] * 4
        + [("the text, descending", {"sort": "text", "order": "desc"}, 1)] * 3
        + [("a number", {"sort": "atlas_x"}, 4)] * 3
    )
    for by, sort, readers in plan:
        with concurrent.futures.ThreadPoolExecutor(readers) as pool:
            statuses = list(pool.map(read, [sort] * (readers * 25)))
        counted = {status: statuses.count(status) for status in sorted(set(statuses))}
        out["rounds"].append({"sorted_by": by, "readers": readers, "requests": len(statuses), "statuses": counted, "viewer": _memory(viewer)})
        print(f"    sorted by {by}, {readers} at once: {out['rounds'][-1]}", flush=True)
    return out


def _record(stack: Stack, case: str, dataset: str, what: str, max_load: float, take: Callable[[], dict[str, Any]]) -> None:
    _wait_for_quiet(max_load)
    print(f"  {case}", flush=True)
    before = _load()
    started = time.strftime("%Y-%m-%dT%H:%M:%S%z")
    if stack.store is not None:
        stack.store.traffic.reset()
    reading = take()
    body = {
        "case": case,
        "what": what,
        "dataset": dataset,
        "rows": DATASETS[dataset.split("~", 1)[1]].rows,
        "commit": _commit(),
        "taken": started,
        "machine": {"node": platform.node(), "cpus": os.cpu_count(), "kernel": platform.release(), "python": platform.python_version()},
        "allocator": ALLOCATOR,
        "pylance": version("pylance"),
        "load_before": before,
        "load_after": _load(),
        "store": stack.store_reading(),
        "reading": reading,
    }
    (stack.out / f"{case}.json").write_text(json.dumps(body, indent="\t") + "\n", encoding="utf-8")


def _server(stack: Stack, dataset: str, max_load: float) -> None:
    """The atlas and the table reads on a stack that has answered nothing (``-cold``), the same again on it (``-warm``),
    then the readers."""
    slug = dataset.replace("~", "_") + stack.suffix
    with _running(stack, f"stack-server-{slug}"), httpx.Client(timeout=600) as client:
        words: list[str] = []
        for state, said in (("cold", "on a stack that answered nothing"), ("warm", "again, on the same stack")):
            _record(
                stack,
                f"server-atlas-{slug}-{state}",
                dataset,
                f"the atlas's chunk list and every chunk, {said}",
                max_load,
                lambda: _atlas(stack, dataset, client),
            )
            words = words or _words(stack, dataset, client)
            _record(
                stack,
                f"server-table-{slug}-{state}",
                dataset,
                f"table pages, sorted and full-text pages, documents, the search service's full-text search, {said}",
                max_load,
                lambda found=words: _table_reads(stack, dataset, client, found),
            )
        _record(
            stack,
            f"server-readers-{slug}",
            dataset,
            "pages, full-text and sorted pages by 1, 8, 32 and 64 readers at once",
            max_load,
            lambda: _readers(stack, dataset, words),
        )


def _sorting(stack: Stack, dataset: str, max_load: float) -> None:
    slug = dataset.replace("~", "_") + stack.suffix
    with _running(stack, f"stack-memory-{slug}"):
        _record(
            stack, f"server-memory-{slug}", dataset, "the viewer's memory over sorted pages, on a new stack", max_load, lambda: _sorted_memory(stack, dataset)
        )


class BrowserFailed(RuntimeError):
    """The browser's run of one case ended without its reading."""


def _page(stack: Stack, dataset: str, case: str, slug: str) -> dict[str, Any]:
    """One browser case (`frontend/app/perf/scale.ts`), its page's reading as the run wrote it.

    Raises:
        BrowserFailed: The run ended non-zero or wrote no reading.
    """
    pages = stack.catalog / "pages"
    written = pages / f"browser-atlas-{slug}-{case}.json"
    written.unlink(missing_ok=True)
    environment = {**os.environ, "PERF_BASE": stack.edge, "SCALE_DATASET": dataset, "SCALE_SLUG": slug, "SCALE_OUT": str(pages), "SCALE_CASES": case}
    ran = subprocess.run(["bun", "--cwd=frontend/app", "run", "perf:scale"], cwd=ROOT, env=environment, check=False)  # noqa: S607
    if ran.returncode != 0 or not written.exists():
        raise BrowserFailed(f"browser-atlas-{slug}-{case}: the run ended {ran.returncode} and {'wrote' if written.exists() else 'wrote no'} {written}")
    reading = json.loads(written.read_text(encoding="utf-8"))
    if not isinstance(reading, dict):
        raise BrowserFailed(f"browser-atlas-{slug}-{case}: {written} holds no reading object")
    return reading


def _browser(stack: Stack, dataset: str, max_load: float, failures: list[str]) -> None:
    """The atlas in the browser on a new stack, each case its own run; a case that fails is named in ``failures``."""
    slug = dataset.replace("~", "_") + stack.suffix
    with _running(stack, f"stack-browser-{slug}"):
        for case in BROWSER_CASES:
            said = "on a stack that answered nothing" if case == "cold" else "again, on the same stack"
            try:
                _record(
                    stack,
                    f"browser-atlas-{slug}-{case}",
                    dataset,
                    f"the atlas maximized in Chromium on the machine's GPU, {said}",
                    max_load,
                    lambda case=case: _page(stack, dataset, case, slug),
                )
            except BrowserFailed as failed:
                print(f"  {failed}", flush=True)
                failures.append(str(failed))


def _read(stack: Stack, names: list[str], phases: list[str], max_load: float, failures: list[str]) -> None:
    for name in names:
        dataset = f"scale~{name}"
        print(f"{dataset}{stack.suffix}", flush=True)
        if "server" in phases:
            _server(stack, dataset, max_load)
        if "memory" in phases:
            _sorting(stack, dataset, max_load)
        if "browser" in phases:
            _browser(stack, dataset, max_load, failures)


def _stop_on_signal(signum: int, _frame: FrameType | None) -> None:
    """SIGTERM and SIGHUP end the reading as Ctrl-C does, through every ``finally``, so the stack and RustFS are stopped."""
    raise SystemExit(f"stopped by signal {signal.Signals(signum).name}")


def _take(out: Path, catalog: Path, datasets: dict[str, Any], phases: list[str], stores: list[str], latencies: list[int], max_load: float) -> list[str]:
    """One run of every store and delay into ``out``; the browser cases that failed, by name."""
    failures: list[str] = []
    if "disk" in stores:
        seed(str(catalog), datasets, {"root": str(catalog / CATALOG_DIR)})
        _read(Stack(catalog=catalog, out=out, sources=ROOT / "scripts" / "readings" / "scale-sources.json"), list(datasets), phases, max_load, failures)
    if "s3" in stores:
        with scale_store.running(catalog) as store:
            seed(str(store.directory), datasets, store.writer_properties())
            # The stack over the store keeps its files in a directory of its own: `scripts/local-stack.sh` copies the
            # declaration to `<its catalog>/sources.json`, and the disk's declaration there must stay the disk's for
            # anything else reading the catalog.
            sources = store.directory / "scale-s3-sources.json"
            sources.write_text(json.dumps(store.declaration(), indent="\t") + "\n", encoding="utf-8")
            for latency in latencies:
                store.latency_ms = latency
                stack = Stack(catalog=store.directory / "stack", out=out, sources=sources, store=store)
                _read(stack, list(datasets), phases, max_load, failures)
    return failures


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--catalog", type=Path, required=True, help="the root the datasets are written under and the stack keeps its files in")
    parser.add_argument("--datasets", default=",".join(DATASETS), help="which of them to write and read (m1,m1f,m10)")
    parser.add_argument("--phases", default=",".join(PHASES), help="which readings to take (server,memory,browser)")
    parser.add_argument("--store", default="disk", help="where the datasets are read from: disk, s3 (RustFS behind a delay), or both in turn (disk,s3)")
    parser.add_argument("--latency-ms", default=None, help="with s3, the delay each store request is given, each a run of its own (default 0,20)")
    parser.add_argument("--out", type=Path, default=None, help="where the JSON go (perf-readings/<commit>/scale)")
    parser.add_argument("--runs", type=int, default=1, help="how many whole runs to take; with more than one each goes to <out>/run-<n>")
    parser.add_argument("--max-load", type=float, default=6.0, help="the one-minute load a case waits to fall under")
    args = parser.parse_args()
    datasets = chosen(args.datasets)
    phases, stores = args.phases.split(","), args.store.split(",")
    if unknown := sorted(set(phases) - set(PHASES)) + sorted(set(stores) - set(STORES)):
        raise SystemExit(f"unknown: {', '.join(unknown)}")
    if args.latency_ms is not None and "s3" not in stores:
        raise SystemExit("--latency-ms is the object store's delay: give it with --store s3 (or disk,s3)")
    if args.runs < 1:
        raise SystemExit("--runs is at least 1")
    latencies = [int(ms) for ms in (args.latency_ms or "0,20").split(",")]
    for signum in (signal.SIGTERM, signal.SIGHUP):
        signal.signal(signum, _stop_on_signal)
    catalog = args.catalog.resolve()
    out = (args.out or ROOT / "perf-readings" / _commit() / "scale").resolve()
    failures: list[str] = []
    for run in range(1, args.runs + 1):
        into = out if args.runs == 1 else out / f"run-{run}"
        print(f"run {run} of {args.runs}, into {into}", flush=True)
        failures += _take(into, catalog, datasets, phases, stores, latencies, args.max_load)
    if failures:
        print(f"{len(failures)} case(s) failed:", *failures, sep="\n  ", file=sys.stderr)
        print(f"the other readings are in {out}")
        return 1
    print(f"the readings are in {out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
