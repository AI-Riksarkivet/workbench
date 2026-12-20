"""`make local` refuses a port something already listens on before it installs or builds anything.

A build replaces the app files a running stack serves, so a second `make local` started beside a running one must stop
at the port check, not after `bun run build`. Driven as an operator runs it: `make local` with one of the stack's ports
taken, and the tools the later steps would call (uv, bun, dagger, prek) standing in as programs that record being run.
"""

from __future__ import annotations

import os
import socket
import subprocess
from collections.abc import Iterator
from contextlib import ExitStack
from pathlib import Path

import pytest

from tests.loopback import refusing


ROOT = Path(__file__).resolve().parents[2]
TOOLS = ("uv", "bun", "dagger", "prek")


@pytest.fixture
def taken() -> Iterator[int]:
    """A port something listens on, on the loopback."""
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        listener.listen()
        yield int(listener.getsockname()[1])


def test_make_local_with_a_port_taken_names_it_and_builds_nothing(taken: int, tmp_path: Path) -> None:
    called = tmp_path / "called"
    tools = tmp_path / "bin"
    tools.mkdir()
    for tool in TOOLS:
        (tools / tool).write_text(f'#!/bin/sh\necho {tool} >> "{called}"\nexit 1\n')
        (tools / tool).chmod(0o755)
    names = ("VIEWER_PORT", "SEARCH_PORT", "ANNOTATOR_PORT", "STATE_PORT", "MODEL_PORT")
    # The other ports held bound and not listening for the run: distinct (two equal would be refused as a clash before
    # the busy edge is named), free in the script's eyes, and taken by no other test meanwhile.
    with ExitStack() as held:
        ports = [held.enter_context(refusing()) for _ in names]
        env = os.environ | {
            "PATH": f"{tools}:{os.environ['PATH']}",
            "EDGE_PORT": str(taken),
            **{name: str(port) for name, port in zip(names, ports, strict=True)},
            "PID_FILE": str(tmp_path / "stack.pid"),
            "TMPDIR": str(tmp_path),
        }
        run = subprocess.run(["make", "-C", str(ROOT), "local"], env=env, capture_output=True, text=True, timeout=60, check=False)  # noqa: S607 - make from PATH

    assert run.returncode != 0
    assert f"something already listens on port {taken} (edge)" in run.stderr
    assert not called.exists(), called.read_text()
