#!/usr/bin/env python
"""What a publish and an export cost the annotator that runs them, and whoever saves meanwhile
(`make publish-readings`, `docs/PERFORMANCE.md` § A publish and an export of any size).

What stands where, all on the loopback, as the suite stands it up:

- **the lakehouse** (`tests.stand_in_lakehouse`): the keyed doors a publish writes through, over a directory catalog;
- **the object store** (`tests.rustfs`): the pinned RustFS an export writes to, its STS taking the annotator's own token;
- **the issuer, PostgreSQL and OpenFGA**, as `people_readings` stands them up;
- **one copy of the annotator**, in a control group with its pod's limits (`people_readings.LIMITS`), new for every case;
- **a project** of ``--labels`` labels, ``--each`` boxes an item (20), every item accepted: one item goes through the doors, and its rows
  are copied in the database, each copy under an id of its own;
- **a person** who saves the same item of another project over and over (:func:`_saves`), in a process of their own, from
  some seconds before the run to its end.

A case is a size and what runs on it: ``publish``, ``export``, or ``both``, the export started first. Each is one JSON under
``<out>`` (``perf-readings/<commit>/publish/``): how each run ended and how long it took, the copy's memory before and at
its highest, whether the kernel ended it at its limit, and what every save waited. ``--code`` reads another checkout's
annotator, installed there, so a change is read before and after by one command. A case starts only while the one-minute
load is under ``--max-load``. The numbers depend on the machine: a person compares them, and no gate reads them.

    uv run python -m scripts.readings.publish_readings [--labels 50000,1000000] [--each 20] [--runs publish,export,both]
        [--code <checkout>] [--out <dir>]
"""

from __future__ import annotations

import argparse
import contextlib
import json
import multiprocessing
import os
import subprocess
import tempfile
import threading
import time
from collections.abc import Generator
from multiprocessing.connection import Connection
from pathlib import Path
from typing import Any, Final, Literal

import httpx
import pyarrow as pa
from lance_namespace import CreateNamespaceRequest
from pydantic import ConfigDict

from scripts.readings.people_readings import LIMITS, MIB, ORG, ROOT, Copy, Rig, Service, _at, _bearer, _url
from scripts.readings.scale_readings import _commit, _load, _wait_for_quiet
from tests.identity import Provider, ServiceAccountIssuer
from tests.media_catalog import LAKE, lake, namespace_client, write_table
from tests.openfga import OpenFgaServer, OpenFgaStore, openfga_binary
from tests.postgres import PostgresServer, StateDatabase, postgres_tree
from tests.rustfs import REGION, STORE_AUDIENCE, RustfsServer, rustfs_binary
from tests.stand_in_lakehouse import StandInLakehouse, stand_in_lakehouse


Run = Literal["publish", "export", "both"]

PORT: Final = 8820
DATASET: Final = ("acme", "proj1")
GRANT: Final = "s3://workbench-exports/projects"
#: How long the person saves before the run starts, which is what a save waits with no run beside it.
ALONE_S: Final = 8.0
#: The pause between one save's answer and the next save.
BETWEEN_SAVES_S: Final = 0.1
#: A run that has not ended by then is stopped, and said to have been.
LONGEST_S: Final = 1800.0


class PublishRig(Rig):
    """What every case shares: `people_readings.Rig` over the lakehouse and the object store a run writes to."""

    model_config = ConfigDict(arbitrary_types_allowed=True)

    lakehouse: StandInLakehouse
    store: RustfsServer
    #: The files the cluster projects the annotator's tokens into.
    own_token: Path
    store_token: Path

    def _environment(self, service: Service, port: int) -> dict[str, str]:
        return super()._environment(service, port) | {
            "WORKBENCH_SOURCES": json.dumps([{"kind": "sjobod", "name": LAKE, "uri": self.lakehouse.url}]),
            "WORKBENCH_DEFAULT_DATASET": lake("$".join(DATASET)),
            "WORKBENCH_LAKEHOUSE_TOKEN_FILE": str(self.own_token),
            "ANNOTATOR_EXPORT_STORE_URL": self.store.url,
            "ANNOTATOR_EXPORT_STORE_REGION": REGION,
            "ANNOTATOR_EXPORT_STORE_TOKEN_FILE": str(self.store_token),
            "ANNOTATOR_EXPORT_GRANTS": json.dumps([GRANT]),
        }


#: The most rows the annotator takes in one save.
MOST_A_SAVE = 5_000


def _asked(client: httpx.Client, method: str, path: str, body: dict[str, Any] | None = None) -> httpx.Response:
    answer = client.request(method, path, json=body)
    if not answer.is_success:
        raise RuntimeError(f"{method} {path} answered {answer.status_code}: {answer.text[:600]}")
    return answer


def _work(project: str, task: str, key: str) -> str:
    return f"/api/annotations/{key}?project={project}&task={task}&dataset={lake('$'.join(DATASET))}"


def _box(at: int) -> dict[str, Any]:
    return {"id": f"r-{at}", "shape_type": "bbox", "label": ("ship", "person")[at % 2], "x": at * 10.0, "y": 20, "width": 40, "height": 30}


def _project(client: httpx.Client, slug: str, key: str) -> tuple[str, str]:
    """A project open for labeling with one item in it, which its maker holds: the project and the task."""
    classes = [{"name": "ship", "tools": ["bbox"]}, {"name": "person", "tools": ["bbox"]}]
    project = _asked(client, "POST", "/projects", {"tenant": ORG, "slug": slug, "review_required": False, "ontology": {"classes": classes}}).json()[
        "project_id"
    ]
    task = f"item-{project}-0000000"
    item = {"task_id": task, "source": {"kind": "chunks", "keys": [key], "where": lake("$".join(DATASET))}, "media": {"kind": "image"}}
    _asked(client, "POST", f"/projects/{project}/items", {"items": [item]})
    _asked(client, "POST", f"/projects/{project}/events", {"event": "open"})
    _asked(client, "POST", f"/tasks/{task}/events", {"event": "claim"})
    return project, task


def _labelled(rig: PublishRig, client: httpx.Client, labels: int, each: int) -> str:
    """A frozen project of ``labels`` labels, every item accepted."""
    project, task = _project(client, f"read-{labels}-{time.time_ns()}", "doc-0/0/0")
    for revision, start in enumerate(range(0, each, MOST_A_SAVE)):
        boxes = [_box(n) for n in range(start, min(each, start + MOST_A_SAVE))]
        _asked(client, "POST", _work(project, task, "doc-0/0/0"), {"inserts": boxes, "base_version": revision})
    _asked(client, "POST", f"/tasks/{task}/events", {"event": "submit"})
    with rig.database.connect() as conn:
        copied = (labels // each - 1, task)
        named = f"'item-{project}-' || lpad(n::text, 7, '0')"
        conn.execute(
            f"INSERT INTO tasks (task_id, project_id, state, ontology_version, document) SELECT {named}, project_id, state, ontology_version, "  # noqa: S608
            f"jsonb_set(jsonb_set(document, '{{task_id}}', to_jsonb({named})), '{{source,keys}}', jsonb_build_array('doc-' || n || '/0/0')) "
            "FROM tasks, generate_series(1, %s) n WHERE task_id = %s".encode(),
            copied,
        )
        conn.execute(
            f"INSERT INTO drafts (task_id, revision, document) SELECT {named}, revision, jsonb_set(document, '{{task_id}}', to_jsonb({named})) "  # noqa: S608
            "FROM drafts, generate_series(1, %s) n WHERE task_id = %s".encode(),
            copied,
        )
        conn.execute("VACUUM ANALYZE tasks")
        conn.execute("VACUUM ANALYZE drafts")
    _asked(client, "POST", f"/projects/{project}/events", {"event": "freeze"})
    return project


def _saves(url: str, token: str, work: str, told: Connection) -> None:
    """Save one item over and over until told to stop, then tell each save's start, wait and answer: a process of its own,
    so that nothing the reading or its stand-in lakehouse does is counted as a wait."""
    saves: list[dict[str, Any]] = []
    with httpx.Client(base_url=url, headers=_bearer(token), timeout=300) as client:
        version = 0
        while not told.poll():
            change = {"inserts": [_box(0)]} if version == 0 else {"updates": [_box(0) | {"x": float(len(saves) % 500)}]}
            began, at = time.perf_counter(), time.time()
            try:
                answer = client.post(work, json=change | {"base_version": version})
                status: int | str = answer.status_code
                if answer.is_success:
                    version = answer.json()["version"]
            except httpx.TransportError as exc:
                status = type(exc).__name__
            saves.append({"at": at, "ms": round((time.perf_counter() - began) * 1000, 1), "answer": status})
            if isinstance(status, str):
                break
            time.sleep(BETWEEN_SAVES_S)
    told.send(saves)


class _Watch:
    """The copy's memory, read ten times a second until the block ends: a group the kernel ended says nothing afterwards."""

    def __init__(self, copy: Copy) -> None:
        self._copy = copy
        self._done = threading.Event()
        self._thread = threading.Thread(target=self._read, daemon=True)
        self.most_anon_mib = 0
        self.last: dict[str, Any] = copy.usage()

    def anon_mib(self) -> int:
        group = Path("/sys/fs/cgroup") / Path(f"/proc/{self._copy.process.pid}/cgroup").read_text().strip().split("::/", 1)[1]
        held = dict(line.split() for line in (group / "memory.stat").read_text().splitlines())
        return int(held["anon"]) // MIB

    def _read(self) -> None:
        while not self._done.wait(0.1):
            with contextlib.suppress(OSError, IndexError, ValueError):
                self.most_anon_mib = max(self.most_anon_mib, self.anon_mib())
                self.last = self._copy.usage()

    def __enter__(self) -> _Watch:
        self._thread.start()
        return self

    def __exit__(self, *_: object) -> None:
        self._done.set()
        self._thread.join()


def _runs(url: str, token: str, project: str, run: Run, copy: Copy) -> dict[str, Any]:
    """Start what ``run`` names and wait for it to end, or for the copy to: how each ended and when."""
    ended: dict[str, Any] = {}
    began = time.perf_counter()

    def export(target: str) -> None:
        # A release whose door writes the export answers when it is written; one that records it answers at once.
        with httpx.Client(base_url=url, headers=_bearer(token), timeout=LONGEST_S) as patient, contextlib.suppress(httpx.TransportError):
            answer = patient.post(f"/projects/{project}/export-targets/{target}/exports")
            ended["export_door"] = {"status": answer.status_code, "seconds": round(time.perf_counter() - began, 2), "said": answer.text[:300]}

    with httpx.Client(base_url=url, headers=_bearer(token), timeout=60) as client:
        asking: threading.Thread | None = None
        if run in {"export", "both"}:
            named = _asked(client, "POST", f"/projects/{project}/export-targets", {"kind": "lance", "location": GRANT}).json()
            began = time.perf_counter()
            asking = threading.Thread(target=export, args=(named["export_targets"][0]["target_id"],), daemon=True)
            asking.start()
        if run in {"publish", "both"}:
            with contextlib.suppress(httpx.TransportError):
                _asked(client, "POST", f"/projects/{project}/events", {"event": "publish"})
        wanted = {"publish", "export"} if run == "both" else {run}
        while wanted - ended.keys() and time.perf_counter() - began < LONGEST_S and copy.process.poll() is None:
            time.sleep(0.5)
            try:
                read = client.get(f"/projects/{project}", timeout=10)
            except httpx.TransportError:
                continue
            if not read.is_success:
                continue
            detail, now = read.json(), round(time.perf_counter() - began, 2)
            state = detail["project"]
            # A release before schema revision 11 keeps a project's exports in the project.
            exports = detail.get("recent_exports", state.get("exports", []))
            if "publish" in wanted - ended.keys() and state["state"] in {"published", "publish_failed"}:
                ended["publish"] = {
                    "state": state["state"],
                    "seconds": now,
                    "rows": (state.get("published") or {}).get("rows"),
                    "error": state.get("publish_error"),
                }
            if "export" in wanted - ended.keys() and exports and exports[-1]["state"] != "writing":
                last = exports[-1]
                ended["export"] = {"state": last["state"], "seconds": now, "rows": last["rows"], "error": last["error"]}
        if asking is not None:
            asking.join(timeout=5)
    return ended


def _case(rig: PublishRig, labels: int, each: int, run: Run, max_load: float) -> dict[str, Any]:
    with rig.copies({"annotator": (PORT,)}), httpx.Client(base_url=_url(PORT), headers=_bearer(rig.token("manager")), timeout=300) as client:
        project = _labelled(rig, client, labels, each)
    _wait_for_quiet(max_load)
    with rig.copies({"annotator": (PORT,)}) as (copy,), _Watch(copy) as watch:
        token = rig.token("manager")
        with httpx.Client(base_url=_url(PORT), headers=_bearer(token), timeout=60) as client:
            other, task = _project(client, f"saved-{time.time_ns()}", "doc-1/0/0")
        before = _load()
        here, there = multiprocessing.Pipe()
        person = multiprocessing.get_context("spawn").Process(target=_saves, args=(_url(PORT), token, _work(other, task, "doc-1/0/0"), there), daemon=True)
        person.start()
        time.sleep(ALONE_S)
        rest, began = watch.anon_mib(), time.time()
        ended = _runs(_url(PORT), token, project, run, copy)
        took = time.time() - began
        here.send("stop")
        saves = here.recv() if here.poll(310) else []
        person.join(timeout=10)
        left = copy.process.poll()
    alone = [save["ms"] for save in saves[1:] if save["at"] < began]
    beside = [save["ms"] for save in saves if save["at"] + save["ms"] / 1000 >= began and isinstance(save["answer"], int)]
    return {
        "labels": labels,
        "labels_an_item": each,
        "run": run,
        "load_before": before,
        "load_after": _load(),
        "ended": ended,
        "seconds": round(took, 1),
        # SIGKILL is how the kernel ends the group's process at its limit.
        "copy_stopped": None if left is None else "killed at the limit" if left == -9 else f"exited {left}",
        "limit_mib": LIMITS["annotator"][1],
        "anon_before_mib": rest,
        "anon_most_mib": watch.most_anon_mib,
        "copy": watch.last,
        "saves_alone": _waited(alone),
        "saves_beside": _waited(beside) | {"refused": [save["answer"] for save in saves if save["answer"] != 200][:20]},
        "saves": [[round(save["at"] - began, 2), save["ms"], save["answer"]] for save in saves],
    }


def _waited(waits: list[float]) -> dict[str, Any]:
    if not waits:
        return {"saves": 0}
    return {"saves": len(waits), "half_ms": round(_at(waits, 0.5) * 1000, 1), "most_of_20_ms": round(_at(waits, 0.95) * 1000, 1), "longest_ms": max(waits)}


@contextlib.contextmanager
def _rig(code: Path, out: Path) -> Generator[PublishRig]:
    with contextlib.ExitStack() as stack:
        work = Path(stack.enter_context(tempfile.TemporaryDirectory(prefix="publish-", dir=os.environ.get("TMPDIR"))))
        for folder in ("lakehouse", "state", "fga"):
            (work / folder).mkdir()
        rows = pa.table({"doc_id": ["doc-0", "doc-1"], "speech_id": pa.array([0, 0], pa.int64()), "chunk_id": pa.array([0, 0], pa.int64())})
        write_table(work / "lakehouse", [*DATASET, "chunks"], rows, descriptor={"identity": {"key_fields": ["doc_id", "speech_id", "chunk_id"]}})
        namespace_client(work / "lakehouse").create_namespace(CreateNamespaceRequest(id=["annotations"]))
        lakehouse = stack.enter_context(stand_in_lakehouse(work / "lakehouse"))
        cluster = ServiceAccountIssuer()
        stack.callback(cluster.close)
        store = RustfsServer(rustfs_binary(), work / "rustfs", cluster)
        stack.callback(store.close)
        server = PostgresServer(postgres_tree(), work / "state")
        stack.callback(server.close)
        database = StateDatabase(server, migrated=False)
        recorders: dict[Service, str] = {"annotator": database.recorder("annotator")}
        # By the release that is read, whose own pods refuse another's schema.
        migration = database.migrate_env() | {"PATH": os.environ["PATH"], "ANNOTATOR_STATE_PROOF_RECORDERS": json.dumps(list(recorders.values()))}
        subprocess.run([str(code / ".venv/bin/python"), "-m", "annotator.state.migrate"], env=migration, cwd=code, check=True)  # noqa: S603
        openfga = OpenFgaServer(openfga_binary(), work / "fga")
        stack.callback(openfga.close)
        issuer = Provider("dex")
        stack.callback(issuer.close)
        grants = OpenFgaStore(openfga.url)
        grants.write(("user:dex~manager", "admin", f"org:{ORG}"))
        logs = out / "logs"
        yield PublishRig(
            code=code,
            out=out,
            logs=logs,
            issuer=issuer,
            database=database,
            grants=grants,
            recorders=recorders,
            lakehouse=lakehouse,
            store=store,
            own_token=cluster.project(work / "own-token", "workbench-annotator", audience="sjobod-catalog", lifetime=14_400),
            store_token=cluster.project(work / "store-token", "workbench-annotator", audience=STORE_AUDIENCE, lifetime=14_400),
        )


def _told(case: dict[str, Any]) -> str:
    how = f"{case['copy_stopped'] or 'ended'} in {case['seconds']} s"
    return "\n".join(
        [
            f"{case['run']} of {case['labels']:,} labels, load {case['load_before']} to {case['load_after']}: {how}",
            f"  {json.dumps(case['ended'])}",
            f"  memory: {case['anon_before_mib']} MiB before, {case['anon_most_mib']} at most, of {case['limit_mib']}; the group {case['copy']}",
            f"  a save alone: {case['saves_alone']}",
            f"  a save beside the run: {case['saves_beside']}",
        ]
    )


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--labels", default="50000,1000000", help="how many labels the project holds, each a case")
    parser.add_argument("--each", type=int, default=20, help="how many of them each item holds, at most 10,000")
    parser.add_argument("--runs", default="publish,export,both", help="what runs on it, each a case: publish, export, both")
    parser.add_argument("--code", type=Path, default=ROOT, help="the checkout whose annotator is read, installed there")
    parser.add_argument("--out", type=Path, default=None, help="where the JSON go (perf-readings/<commit>/publish)")
    parser.add_argument("--max-load", type=float, default=6.0, help="the one-minute load a case waits to fall under")
    args = parser.parse_args()
    asked: list[Run] = [run for run in ("publish", "export", "both") if run in args.runs.split(",")]
    if unknown := sorted(set(args.runs.split(",")) - set(asked)):
        raise SystemExit(f"no run is named {', '.join(unknown)}: the runs are publish, export, both")
    code = args.code.resolve()
    out = (args.out or ROOT / "perf-readings" / _commit(code) / "publish").resolve()
    out.mkdir(parents=True, exist_ok=True)
    with _rig(code, out) as rig:
        for labels in map(int, args.labels.split(",")):
            for run in asked:
                case = {"commit": _commit(code)} | _case(rig, labels, args.each, run, args.max_load)
                (out / f"{run}-{labels}.json").write_text(json.dumps(case, indent=1) + "\n", encoding="utf-8")
                print(_told(case), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
