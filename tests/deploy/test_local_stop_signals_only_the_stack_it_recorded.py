"""`make local-stop` ends the stack of the port it names, whatever that stack is doing, and no other process.

Driven as an operator runs it: the repository's own Makefile and `scripts/local-stack.sh`, in a checkout whose app is
built. The programs a stack runs (uv's, bun's, PostgreSQL's) stand in: each says it started and what it was given, and
runs until something ends it.
"""

from __future__ import annotations

import contextlib
import os
import shutil
import signal
import socket
import subprocess
import time
from collections.abc import Callable, Generator
from contextlib import ExitStack
from pathlib import Path

import pytest

from tests.loopback import refusing


ROOT = Path(__file__).resolve().parents[2]
#: One program for every name: it answers at once for what a start waits for, and for the rest leaves
#: `$LOCAL_CATALOG/programs/<pid>`, what it was called with and the token its store gave it, and runs on. The secret
#: store first writes what the real one does (`scripts/local_secret_store.py`): a token of its own and its settings.
STAND_IN = """#!/bin/sh
called="$0 $*"
case "$called" in
  */initdb*|*/pg_isready*|*/psql*|*annotator.state.migrate) echo 1; exit 0 ;;
  *local_secret_store*)
    while [ "$1" != --port ]; do shift; done
    echo "the store on $2" > "$4/viewer-token"
    echo "export WORKBENCH_SECRET_STORE_TOKEN_FILE='$4/viewer-token'" > "$4/env" ;;
esac
mkdir -p "$LOCAL_CATALOG/programs"
printf '%s\\n%s\\n' "$called" "${WORKBENCH_SECRET_STORE_TOKEN_FILE:-}" > "$LOCAL_CATALOG/programs/$$.new"
mv "$LOCAL_CATALOG/programs/$$.new" "$LOCAL_CATALOG/programs/$$"
exec sleep 600
"""


def _session_of(pid: int) -> int | None:
    """The session of the process ``pid``, or None where it has ended (Linux's ``/proc/<pid>/stat``)."""
    try:
        state, *fields = Path(f"/proc/{pid}/stat").read_text(encoding="utf-8").rpartition(")")[2].split()
    except OSError:
        return None
    return None if state == "Z" else int(fields[2])


def _until(met: Callable[[], object], what: str) -> None:
    deadline = time.monotonic() + 30
    while not met():
        if time.monotonic() > deadline:
            raise AssertionError(f"{what} did not come within 30 s")
        time.sleep(0.02)


class Stack:
    """One local stack started in ``checkout``, on ports held for it that nothing listens on."""

    def __init__(self, checkout: Path, name: str, ports: dict[str, int], *, seed: bool) -> None:
        self.checkout = checkout
        self.ports = ports
        self.catalog = checkout / name
        self.environment = {
            "PATH": f"{checkout / 'tools'}:{os.environ['PATH']}",
            "HOME": os.environ["HOME"],
            # One TMPDIR for every stack, as two started from one shell have.
            "TMPDIR": str(checkout / "tmp"),
            "WORKBENCH_POSTGRES_DIR": str(checkout / "postgres"),
            "LOCAL_CATALOG": str(self.catalog),
            "SEED": "1" if seed else "",
            **{port: str(number) for port, number in ports.items()},
        }
        self.process = subprocess.Popen(  # noqa: S603
            ["bash", "scripts/local-stack.sh"],  # noqa: S607 - bash from PATH
            cwd=checkout,
            env=self.environment,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )

    def program(self, name: str) -> Path | None:
        """What the program called with ``name`` left once it started."""
        found = (left for left in (self.catalog / "programs").glob("[0-9]*[0-9]") if name in left.read_text(encoding="utf-8").splitlines()[0])
        return next(found, None)

    def started(self, name: str) -> Path:
        _until(lambda: self.program(name), f"{name} of the stack on {self.ports['EDGE_PORT']}")
        left = self.program(name)
        assert left is not None
        return left

    def running(self, name: str) -> bool:
        return _session_of(int(self.started(name).name)) is not None

    def local_stop(self) -> subprocess.CompletedProcess[str]:
        """`make local-stop` as another shell runs it: it is told the stack's port and nothing else of it."""
        return subprocess.run(  # noqa: S603
            ["make", "-C", str(self.checkout), "local-stop", f"EDGE_PORT={self.ports['EDGE_PORT']}"],  # noqa: S607 - make from PATH
            env={name: self.environment[name] for name in ("PATH", "HOME", "TMPDIR")},
            capture_output=True,
            text=True,
            timeout=60,
            check=False,
        )

    def kill(self) -> None:
        """End everything the stack started, whatever `local-stop` left."""
        # Looked for again until none is left: the stack may start one more while the rest are ended.
        while left := [int(entry.name) for entry in Path("/proc").glob("[0-9]*") if _session_of(int(entry.name)) == self.process.pid]:
            for pid in left:
                with contextlib.suppress(ProcessLookupError):
                    os.kill(pid, signal.SIGKILL)
        self.process.wait(timeout=30)


def _port_and(held: ExitStack, above: int) -> int:
    """A port nothing listens on, held for the test, and with it the one ``above`` it, which the stack takes too."""
    while True:
        with ExitStack() as tried:
            port = tried.enter_context(refusing())
            other = tried.enter_context(socket.socket())
            try:
                other.bind(("127.0.0.1", port + above))
            except (OSError, OverflowError):
                continue
            held.push(tried.pop_all())
            return port


@pytest.fixture
def start(tmp_path: Path) -> Generator[Callable[..., Stack]]:
    """Start a stack by its name, on ports of its own, in the one checkout; nothing it started outlives the test."""
    for path in ("tools", "postgres/bin", "tmp", ".localbin", "frontend/app/build"):
        (tmp_path / path).mkdir(parents=True)
    for shared in ("Makefile", "mise.toml", "mise.lock", "scripts"):
        (tmp_path / shared).symlink_to(ROOT / shared)
    (tmp_path / "frontend/app/build/index.html").touch()
    for program in ("tools/uv", "tools/bun", ".localbin/bao", *(f"postgres/bin/{name}" for name in ("initdb", "postgres", "pg_isready", "psql"))):
        (tmp_path / program).write_text(STAND_IN, encoding="utf-8")
        (tmp_path / program).chmod(0o755)
    with ExitStack() as held:

        def stack(name: str, *, seed: bool = False) -> Stack:
            alone = ("VIEWER_PORT", "SEARCH_PORT", "ANNOTATOR_PORT", "STATE_PORT", "MODEL_PORT", "DERIVE_PORT")
            ports = {"EDGE_PORT": _port_and(held, 1000), "STORE_PORT": _port_and(held, 1), **{port: held.enter_context(refusing()) for port in alone}}
            begun = Stack(tmp_path, name, ports, seed=seed)
            held.callback(begun.kill)
            return begun

        yield stack


def test_two_stacks_of_one_tmpdir_have_a_store_token_each_and_local_stop_ends_the_one_it_names(start: Callable[..., Stack]) -> None:
    stacks = [start("first"), start("second")]
    # The second is waited for before either's token is read: a stack started later is the one that could replace it.
    given = [stack.started("viewer.main:app").read_text(encoding="utf-8").splitlines()[1] for stack in stacks]
    tokens = [Path(token).read_text(encoding="utf-8").strip() for token in given]
    first, second = stacks

    stopped = first.local_stop()

    assert tokens == [f"the store on {stack.ports['STORE_PORT']}" for stack in stacks]
    assert (stopped.returncode, first.process.poll(), first.running("viewer.main:app")) == (0, 0, False), stopped.stderr
    assert (second.process.poll(), second.running("viewer.main:app")) == (None, True)


def test_a_stack_stopped_while_it_writes_the_demo_data_stops_the_seeder(start: Callable[..., Stack]) -> None:
    stack = start("seeding", seed=True)
    stack.started("seed_demo_corpus.py")

    stopped = stack.local_stop()

    assert (stopped.returncode, stack.running("seed_demo_corpus.py")) == (0, False), stopped.stderr


def test_a_stale_record_ends_no_other_process(start: Callable[..., Stack], tmp_path: Path) -> None:
    stack = start("gone")
    stack.started("viewer.main:app")
    stack.kill()
    (record,) = (tmp_path / "tmp").glob("*.pid")
    with subprocess.Popen([shutil.which("sleep") or "sleep", "60"]) as bystander:  # noqa: S603
        try:
            # The stack was killed, so its record stayed, and the system has since given its PID to another process.
            record.write_text(record.read_text(encoding="utf-8").replace(str(stack.process.pid), str(bystander.pid), 1), encoding="utf-8")
            stopped = stack.local_stop()
            still_running = bystander.poll() is None
        finally:
            bystander.kill()

    assert still_running
    assert stopped.returncode == 0, stopped.stderr
    assert not record.exists()
