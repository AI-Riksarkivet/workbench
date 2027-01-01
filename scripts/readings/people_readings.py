#!/usr/bin/env python
"""Many people at once, each signed in as themselves, on the services with a pod's own limits
(`make people-readings`, `docs/PERFORMANCE.md` § Many people at once).

What stands where, all on the loopback:

- **the object store**: the pinned RustFS (`scripts/readings/scale_store.py`) holding the scale reading's one-million-row dataset
  (`scripts/readings/seed_scale_corpus.py`), written first where ``--catalog`` lacks it, in the namespace ``scale$m1``;
- **the lakehouse** (`frontend/app/perf/lakehouse.ts`): in front of the store a delay of ``--store-ms`` a request, and the
  catalog's REST doors at ``--catalog-ms`` a call (60: about what one takes on the development estate,
  `docs/design/data-path.md` § 6), which vend each person a storage key of their own; it counts what each was asked;
- **the issuer** (`tests.identity.Provider`, as Dex behaves), whose token for each person the services verify and pass on to
  the catalog; PostgreSQL and OpenFGA, the binaries the suite runs;
- **two copies of each service** a visit asks, each in a control group with its pod's limits (:data:`LIMITS`,
  `chart/values.yaml`), new for every case, so each case starts cold;
- **the people** (`frontend/app/perf/people.ts`), who arrive over ten seconds: ``read``, a dataset opened, its map drawn,
  searched, an item opened; and ``label``, an item claimed, its draft saved eight times, submitted. With ``--live on``
  each labels with the project's live updates open, reading again what the app's canvas reads on each change it is told
  of; with ``--items`` the project holds that many more items nobody has touched (`make live-readings`,
  `docs/PERFORMANCE.md` § Live updates with many people).

Each case is one JSON under ``<out>`` (``perf-readings/<commit>/people/``): how long every step took and what refused it,
what the store and the catalog were asked, and each copy's memory and processor time. ``--code`` takes the reading of
another checkout's services, installed there, so a change is read before and after by one command. A case starts only while
the one-minute load is under ``--max-load``. The numbers depend on the machine: they are recorded and compared by a person,
and no gate reads them.

    uv run python -m scripts.readings.people_readings --catalog <root> [--visits read,label] [--people 1,10,50,100]
        [--live off,on] [--items 0,100000] [--pages 0,100] [--code <checkout>] [--out <dir>]
"""

from __future__ import annotations

import argparse
import contextlib
import io
import itertools
import json
import os
import socket
import subprocess
import sys
import tempfile
import time
from collections import defaultdict
from collections.abc import Callable, Generator
from pathlib import Path
from typing import Any, Final, Literal

import httpx
import pyarrow as pa
from lance.namespace import RestAdapter
from pydantic import BaseModel, ConfigDict

from scripts.readings import scale_store
from scripts.readings.scale_readings import _commit, _load, _wait_for_quiet
from scripts.readings.scale_stack import ALLOCATOR, LOOPBACK, PROXY_PORT, ROOT, RUSTFS_PORT
from scripts.readings.seed_scale_corpus import DATASETS, seed, vocabulary
from tests.identity import Provider
from tests.openfga import OpenFgaServer, OpenFgaStore, openfga_binary
from tests.postgres import PostgresServer, StateDatabase, postgres_tree
from workbench.governed.fga import MAX_TUPLES_PER_WRITE


Service = Literal["viewer", "search", "annotator"]
Visit = Literal["read", "label"]

STORE_PORT, CATALOG_PORT, ADMIN_PORT = 8810, 8811, 8812
#: Two copies of each service, and the one the reading asks what the visits then ask for.
COPIES: Final[dict[Service, tuple[int, int]]] = {"viewer": (8813, 8814), "search": (8815, 8816), "annotator": (8817, 8818)}
SCOUT_PORT = 8819
#: A pod's processors and MiB of memory, and the bytes its kept answers take, as `chart/values.yaml` states them.
LIMITS: Final[dict[Service, tuple[int, int]]] = {"viewer": (1, 2048), "search": (2, 3072), "annotator": (1, 2048)}
ANSWERS_MIB: Final[dict[Service, int]] = {"viewer": 192, "search": 64, "annotator": 192}
ASKED: Final[dict[Visit, tuple[Service, ...]]] = {"read": ("viewer", "search"), "label": ("annotator",)}
MIB = 1024 * 1024
WAREHOUSE = "scale"
DATASET = f"lake~{WAREHOUSE}$m1"
ORG = "scale"
ARRIVE_S = 10.0


def _until(ready: Callable[[], bool], what: str, seconds: float) -> None:
    deadline = time.monotonic() + seconds
    while True:
        with contextlib.suppress(httpx.TransportError):
            if ready():
                return
        if time.monotonic() > deadline:
            raise RuntimeError(f"{what} was not ready within {seconds:.0f} s")
        time.sleep(0.1)


@contextlib.contextmanager
def _process(argv: list[str], *, env: dict[str, str], cwd: Path, log: Path) -> Generator[subprocess.Popen[bytes]]:
    """``argv`` while the block lasts, what it says written to ``log``."""
    log.parent.mkdir(parents=True, exist_ok=True)
    with log.open("wb") as said:
        process = subprocess.Popen(argv, env=env, cwd=cwd, stdout=said, stderr=subprocess.STDOUT)  # noqa: S603
        try:
            yield process
        finally:
            process.terminate()
            try:
                process.wait(timeout=40)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()


def _url(port: int) -> str:
    return f"http://{LOOPBACK}:{port}"


def _bearer(token: str) -> dict[str, str]:
    return {"authorization": f"Bearer {token}"}


class Copy(BaseModel):
    """One copy of a service, in a control group with its pod's limits."""

    model_config = ConfigDict(arbitrary_types_allowed=True)

    service: Service
    port: int
    process: subprocess.Popen[bytes]
    log: Path

    def ready(self) -> bool:
        if self.process.poll() is not None:
            raise RuntimeError(f"the {self.service} stopped while starting:\n{self.log.read_text(errors='replace')[-3000:]}")
        return httpx.get(f"{_url(self.port)}/readyz", timeout=3).status_code == 200

    def usage(self) -> dict[str, Any]:
        group = Path("/sys/fs/cgroup") / Path(f"/proc/{self.process.pid}/cgroup").read_text().strip().split("::/", 1)[1]
        cpu = dict(line.split() for line in (group / "cpu.stat").read_text().splitlines())
        return {
            "service": self.service,
            "memory_peak_mib": int((group / "memory.peak").read_text()) // MIB,
            "memory_now_mib": int((group / "memory.current").read_text()) // MIB,
            "cpu_seconds": round(int(cpu["usage_usec"]) / 1e6, 1),
            "cpu_throttled_seconds": round(int(cpu["throttled_usec"]) / 1e6, 1),
        }


class Rig(BaseModel):
    """What every case shares: the lakehouse, the issuer, the state database and the authorization store."""

    model_config = ConfigDict(arbitrary_types_allowed=True)

    code: Path
    out: Path
    logs: Path
    issuer: Provider
    database: StateDatabase
    grants: OpenFgaStore
    #: The role each service records its key proofs as.
    recorders: dict[Service, str]

    def token(self, person: str) -> str:
        return self.issuer.mint(person, audience=["lakehouse", "workbench"], azp="workbench", lifetime=7200)

    def _environment(self, service: Service, port: int) -> dict[str, str]:
        inherited = {name: os.environ[name] for name in ("PATH", "HOME", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS") if name in os.environ}
        environment = {
            **inherited,
            **ALLOCATOR,
            "PYTHONDONTWRITEBYTECODE": "1",
            "WORKBENCH_API_PREFIX": "/api",
            "WORKBENCH_SOURCES": json.dumps([{"kind": "sjobod", "name": "lake", "uri": _url(CATALOG_PORT)}]),
            "WORKBENCH_DEFAULT_DATASET": DATASET,
            "WORKBENCH_MEMORY_LIMIT_BYTES": str(LIMITS[service][1] * MIB),
            "WORKBENCH_ANSWER_BYTES": str(ANSWERS_MIB[service] * MIB),
            "WORKBENCH_OIDC_ISSUER": self.issuer.issuer,
            "WORKBENCH_OIDC_AUDIENCE": "workbench",
            "WORKBENCH_OIDC_IDP_ID": "dex",
            "WORKBENCH_OIDC_ALLOW_INSECURE": "true",
            "WORKBENCH_DPOP_REQUIRED": "false",
            "WORKBENCH_PUBLIC_URL": _url(port),
            "WORKBENCH_LAKEHOUSE_AUDIENCE": "lakehouse",
            "WORKBENCH_LAKEHOUSE_DELEGATION": "forward",
            "WORKBENCH_PROOFS_HOST": LOOPBACK,
            "WORKBENCH_PROOFS_PORT": str(self.database.port),
            "WORKBENCH_PROOFS_DATABASE": self.database.database,
            "WORKBENCH_PROOFS_USER": self.recorders[service],
            "WORKBENCH_PROOFS_ROLE": self.recorders[service],
            "WORKBENCH_PROOFS_SSLMODE": "disable",
        }
        if service != "annotator":
            return environment | {"WORKBENCH_FGA_ENABLED": "false"}
        asks = {"WORKBENCH_FGA_ENABLED": "true", "WORKBENCH_FGA_API_URL": self.grants.url, "WORKBENCH_FGA_STORE": self.grants.name}
        return environment | asks | self.database.env()

    @contextlib.contextmanager
    def copies(self, ports: dict[Service, tuple[int, ...]]) -> Generator[list[Copy]]:
        """A copy of each service on each port ``ports`` names, answering before the block begins."""
        with contextlib.ExitStack() as stack:
            running = []
            for service, port in ((service, port) for service, listed in ports.items() for port in listed):
                cpus, memory = LIMITS[service]
                scope = ["systemd-run", "--user", "--scope", "--quiet"]
                limits = [f"-pCPUQuota={cpus * 100}%", f"-pMemoryMax={memory}M", "-pMemorySwapMax=0"]
                serve = [
                    str(self.code / ".venv/bin/python"),
                    "-m",
                    "uvicorn",
                    f"{service}.main:app",
                    "--host",
                    LOOPBACK,
                    "--port",
                    str(port),
                    "--no-access-log",
                ]
                log = self.logs / f"{service}-{port}.log"
                process = stack.enter_context(_process([*scope, *limits, *serve], env=self._environment(service, port), cwd=self.code, log=log))
                running.append(Copy(service=service, port=port, process=process, log=log))
            for copy in running:
                _until(copy.ready, f"the {copy.service} on {copy.port}", 90)
            yield running

    def scout(self) -> dict[str, Any]:
        """What a ``read`` visit asks for: the versions the page reads at, the atlas's pieces and the corpus's words."""
        with self.copies({"viewer": (SCOUT_PORT,)}), httpx.Client(base_url=_url(SCOUT_PORT), headers=_bearer(self.token("scout")), timeout=120) as viewer:
            facts = viewer.get(f"/api/datasets/{DATASET}").raise_for_status().json()
            at = [f"{name}@{table['version']}@{table['committed_at']}" for name, table in sorted(facts["tables"].items())]
            points = viewer.get("/api/atlas/points", params={"dataset": DATASET, "space": "text", "at": at}).raise_for_status().content
        pieces = []
        source = io.BytesIO(points)
        while source.tell() < len(points):
            table = pa.ipc.open_stream(source).read_all()
            if {"id", "fragment"} <= set(table.column_names):
                pieces += table.select(["id", "fragment", "start", "end"]).to_pylist()
        return {"at": at, "pieces": pieces, "words": sorted(word for word in vocabulary() if len(word) >= 4)}

    def project(self, people: int, pages: int) -> dict[str, Any]:
        """A project open for labeling, an item of the dataset in it for each of ``people``, who may each annotate it, and
        ``pages`` more people who may look at it."""
        slug = f"people-{people}-{time.time_ns()}"
        self.grants.write(("user:dex~manager", "admin", f"org:{ORG}"))
        classes = [{"name": "heading", "tools": ["bbox"]}]
        keys = [f"doc-{n}/0/0" for n in range(people)]
        with (
            self.copies({"annotator": (SCOUT_PORT,)}),
            httpx.Client(base_url=_url(SCOUT_PORT), headers=_bearer(self.token("manager")), timeout=120) as annotator,
        ):

            def post(path: str, body: dict[str, Any]) -> dict[str, Any]:
                answer = annotator.post(path, json=body)
                if not answer.is_success:
                    raise RuntimeError(f"{path} answered {answer.status_code}: {answer.text[:600]}")
                return answer.json()

            project = post("/projects", {"tenant": ORG, "slug": slug, "ontology": {"classes": classes}})["project_id"]
            items = [
                {"task_id": f"{project}-{n}", "source": {"kind": "chunks", "keys": [key], "where": DATASET}, "media": {"kind": "image"}}
                for n, key in enumerate(keys)
            ]
            post(f"/projects/{project}/items", {"items": items})
            post(f"/projects/{project}/events", {"event": "open"})
        annotators = [(f"user:dex~person-{n}", "annotator", f"project:{project}") for n in range(people)]
        viewers = [(f"user:dex~page-{n}", "viewer", f"project:{project}") for n in range(pages)]
        for members in itertools.batched(annotators + viewers, MAX_TUPLES_PER_WRITE, strict=False):
            self.grants.write(*members)
        return {
            "project": project,
            "watching": [self.token(f"page-{n}") for n in range(pages)],
            "items": [{"task": f"{project}-{n}", "key": key} for n, key in enumerate(keys)],
        }

    def untouched(self, asks: dict[str, Any], items: int) -> None:
        """``items`` more items in the project ``asks`` names, each as its first was sent, which nobody has touched."""
        with self.database.connect() as conn:
            conn.execute(
                "INSERT INTO tasks (task_id, project_id, state, document) SELECT 'more-' || n || '-' || project_id, project_id, state, "
                "jsonb_set(jsonb_set(document, '{task_id}', to_jsonb('more-' || n || '-' || project_id)), '{source,keys}', "
                "jsonb_build_array('more-' || n)) FROM tasks, generate_series(1, %s) n WHERE task_id = %s",
                (items, asks["items"][0]["task"]),
            )
            conn.execute("VACUUM ANALYZE tasks")


def _stores_cpu() -> dict[str, float]:
    """The processor seconds this user's PostgreSQL and OpenFGA processes have used, those that ended included: the
    reading's own, on a machine that runs no other."""
    used = {"postgres": 0.0, "openfga": 0.0}
    for entry in Path("/proc").glob("[0-9]*"):
        with contextlib.suppress(OSError, IndexError):
            if entry.stat().st_uid != os.getuid():
                continue
            name, rest = (entry / "stat").read_text().split("(", 1)[1].rsplit(") ", 1)
            if name in used:
                fields = rest.split()
                # utime, stime, and both again for the children waited for.
                used[name] += sum(map(int, fields[11:15])) / os.sysconf("SC_CLK_TCK")
    return used


def _lakehouse_counts() -> dict[str, Any]:
    return httpx.get(_url(ADMIN_PORT), timeout=30).raise_for_status().json()


def _case(rig: Rig, visit: Visit, people: int, asks: dict[str, Any], max_load: float) -> dict[str, Any]:
    """``people`` visits at once on new copies: what they met, what the lakehouse was asked, what each copy used."""
    plan = rig.logs / "plan.json"
    body = {"visit": visit, "dataset": DATASET, "tokens": [rig.token(f"person-{n}") for n in range(people)], "arrive": ARRIVE_S, "seed": people}
    copies = {service: [_url(port) for port in COPIES[service]] for service in ASKED[visit]}
    plan.write_text(json.dumps(body | {"copies": copies} | asks))
    _wait_for_quiet(max_load)
    with rig.copies({service: COPIES[service] for service in ASKED[visit]}) as running:
        httpx.post(_url(ADMIN_PORT)).raise_for_status()
        before, stores = _load(), _stores_cpu()
        # Bun opens 256 connections at most unless told otherwise, which a hundred people's reads pass.
        env = os.environ | {"BUN_CONFIG_MAX_HTTP_REQUESTS": "8192"}
        ran = subprocess.run(["bun", str(ROOT / "frontend/app/perf/people.ts"), str(plan)], capture_output=True, text=True, env=env, check=False)  # noqa: S603, S607
        if ran.returncode != 0:
            raise RuntimeError(f"the people stopped: {ran.stderr[-3000:]}")
        return {
            "visit": visit,
            "people": people,
            "load_before": before,
            "load_after": _load(),
            "stores_cpu_seconds": {name: round(used - stores[name], 1) for name, used in _stores_cpu().items()},
            "met": json.loads(ran.stdout),
            "lakehouse": _lakehouse_counts(),
            "copies": [copy.usage() for copy in running],
        }


def _at(values: list[float], share: float) -> float:
    """The value ``share`` of ``values`` are at or under, in seconds."""
    return sorted(values)[min(len(values) - 1, int(share * len(values)))] / 1000


def _told(case: dict[str, Any]) -> str:
    """A case in lines: each step's times, each refusal, what the lakehouse was asked, each copy's use."""
    times: dict[str, list[float]] = defaultdict(list)
    failed: dict[str, int] = defaultdict(int)
    for step in case["met"]["steps"]:
        times[step["step"]].append(step["ms"])
        failed[step["step"]] += step["failed"] > 0
    lines = [f"{case['visit']}, {case['people']} people{case['how']}, {case['met']['seconds']:.0f} s, load {case['load_before']} to {case['load_after']}"]
    for step, took in times.items():
        lines.append(
            f"  {step:22s} {len(took):4d}  half {_at(took, 0.5):6.2f} s  95% {_at(took, 0.95):6.2f} s  most {max(took) / 1000:6.2f} s  failed {failed[step]}"
        )
    refusals: dict[tuple[str, int, str], int] = defaultdict(int)
    for asked in case["met"]["asked"]:
        if "said" in asked:
            refusals[asked["door"], asked["status"], asked["said"][:160]] += 1
    lines += [f"  refused {count}: {door} {status} {said}" for (door, status, said), count in refusals.items()]
    for name in ("store", "catalog"):
        asked = case["lakehouse"][name]
        kinds = ", ".join(f"{kind} {tally['requests']}" for kind, tally in sorted(asked["by_kind"].items()))
        lines.append(f"  {name}: {asked['requests']} requests, {asked['bytes'] / MIB:.0f} MiB, {asked['most_at_once']} at once at most ({kinds})")
    lines.append(f"  live: {case['met']['live']}, stores' processor seconds: {case['stores_cpu_seconds']}")
    lines += [f"  {copy}" for copy in case["copies"]]
    return "\n".join(lines)


@contextlib.contextmanager
def _rig(catalog: Path, code: Path, out: Path, *, store_ms: int, catalog_ms: int) -> Generator[Rig]:
    logs = catalog / "logs"
    logs.mkdir(parents=True, exist_ok=True)
    with contextlib.ExitStack() as stack:
        store = stack.enter_context(scale_store.running(catalog))
        properties = store.writer_properties()
        seed(str(catalog / "s3"), {"m1": DATASETS["m1"]}, properties, within=(WAREHOUSE,))
        adapter = stack.enter_context(RestAdapter("dir", properties, port=0))
        lakehouse = {
            "PATH": os.environ["PATH"],
            "RUSTFS_URL": _url(RUSTFS_PORT),
            "CATALOG_URL": _url(adapter.port),
            "STORE_PORT": str(STORE_PORT),
            "CATALOG_PORT": str(CATALOG_PORT),
            "ADMIN_PORT": str(ADMIN_PORT),
            "STORE_DELAY_MS": str(store_ms),
            "CATALOG_DELAY_MS": str(catalog_ms),
        }
        stack.enter_context(_process(["bun", str(ROOT / "frontend/app/perf/lakehouse.ts")], env=lakehouse, cwd=ROOT, log=logs / "lakehouse.log"))
        _until(lambda: httpx.get(_url(ADMIN_PORT), timeout=2).status_code == 200, "the lakehouse", 15)
        work = Path(stack.enter_context(tempfile.TemporaryDirectory(prefix="people-")))
        server = PostgresServer(postgres_tree(), work)
        stack.callback(server.close)
        database = StateDatabase(server, migrated=False)
        recorders: dict[Service, str] = {service: database.recorder(service) for service in COPIES}
        # By the release that is read, whose own pods refuse another's schema.
        migration = database.migrate_env() | {"PATH": os.environ["PATH"], "ANNOTATOR_STATE_PROOF_RECORDERS": json.dumps(list(recorders.values()))}
        subprocess.run([str(code / ".venv/bin/python"), "-m", "annotator.state.migrate"], env=migration, cwd=code, check=True)  # noqa: S603
        openfga = OpenFgaServer(openfga_binary(), work)
        stack.callback(openfga.close)
        issuer = Provider("dex")
        stack.callback(issuer.close)
        yield Rig(code=code, out=out, logs=logs, issuer=issuer, database=database, grants=OpenFgaStore(openfga.url), recorders=recorders)


def _ports_in_use() -> list[int]:
    taken = []
    for port in (RUSTFS_PORT, PROXY_PORT, *range(STORE_PORT, SCOUT_PORT + 1)):
        with socket.socket() as probe:
            probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                probe.bind((LOOPBACK, port))
            except OSError:
                taken.append(port)
    return taken


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--catalog", type=Path, required=True, help="the root the dataset is written under and the reading keeps its logs in")
    parser.add_argument("--visits", default="read,label", help="what the people do: read, label")
    parser.add_argument("--people", default="1,10,50,100", help="how many at once, each a case")
    parser.add_argument("--live", default="off", help="whether the people who label follow the project's live updates, each a case: off, on")
    parser.add_argument("--items", default="0", help="how many more items the project labeled in holds, each a case")
    parser.add_argument("--pages", default="0", help="how many more people have the project's Items open while it is labeled in, live, each a case")
    parser.add_argument("--code", type=Path, default=ROOT, help="the checkout whose services are read, installed there")
    parser.add_argument("--out", type=Path, default=None, help="where the JSON go (perf-readings/<commit>/people)")
    parser.add_argument("--store-ms", type=int, default=20, help="the delay each store request is given")
    parser.add_argument("--catalog-ms", type=int, default=60, help="the delay each catalog call is given")
    parser.add_argument("--max-load", type=float, default=6.0, help="the one-minute load a case waits to fall under")
    args = parser.parse_args()
    visits: list[Visit] = [visit for visit in ASKED if visit in args.visits.split(",")]
    if unknown := sorted(set(args.visits.split(",")) - set(ASKED)):
        raise SystemExit(f"no visit is named {', '.join(unknown)}: the visits are {', '.join(ASKED)}")
    if taken := _ports_in_use():
        raise SystemExit(f"port {', '.join(map(str, taken))} is in use: the reading listens there")
    code = args.code.resolve()
    out = (args.out or ROOT / "perf-readings" / _commit(code) / "people").resolve()
    out.mkdir(parents=True, exist_ok=True)
    delays = {"store_ms": args.store_ms, "catalog_ms": args.catalog_ms}
    with _rig(args.catalog.resolve(), code, out, **delays) as rig:
        corpus = rig.scout() if "read" in visits else {}
        for visit in visits:
            # Who reads a dataset has no project open: the three choices are a labeling visit's.
            kinds = [(0, "off", 0)]
            if visit == "label":
                kinds = [
                    (int(items), live, int(pages) if live == "on" else 0)
                    for items in args.items.split(",")
                    for live in args.live.split(",")
                    for pages in (args.pages.split(",") if live == "on" else "0")
                ]
            for people, (items, live, pages) in itertools.product(map(int, args.people.split(",")), kinds):
                asks = corpus if visit == "read" else rig.project(people, pages)
                if items:
                    rig.untouched(asks, items)
                how = (f", {items} more items" if items else "") + (", live" if live == "on" else "") + (f", {pages} pages of it open" if pages else "")
                case = {"how": how} | _case(rig, visit, people, asks | {"live": live == "on"}, args.max_load)
                name = f"{visit}-{people:03d}" + (f"-{items}-items" if items else "") + ("-live" if live == "on" else "") + (f"-{pages}-pages" if pages else "")
                (out / f"{name}.json").write_text(json.dumps({"commit": _commit(code), **delays, **case}, indent=1))
                print(_told(case), flush=True)
    print(f"the readings are in {out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
