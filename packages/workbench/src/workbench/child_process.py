"""A piece of work in a process of its own: how a service starts one, and reads what it answers without trusting it.

Three services run what they do not trust to end or to stay small in a child process: `derive` a decode of stored media
(`derive.decodes`, ADR 0043), the viewer a person's query (`viewer.services.queries`, ADR 0049 and 0050) and search the
picture a person searches with (`search.services.encoders.image`). Each child is one module of the service's own, handed its
one job on stdin and read on stdout, so what it is given (a link, a table's credentials) is on no command line and in no
environment, which other processes of the pod may read.
"""

from __future__ import annotations

import os
import random
import resource
import signal
import subprocess
import sys
from collections.abc import Mapping, Sequence
from typing import IO, Final


#: How much of a child's stderr is kept for the log of one that ended without an answer: a library's own warnings and a
#: crash's traceback.
STDERR_BYTES: Final = 8 * 1024
_CHUNK: Final = 64 * 1024


def spawn(module: str, arguments: Sequence[str] = (), *, env: Mapping[str, str]) -> subprocess.Popen[bytes]:
    """``python -m module arguments`` with its three pipes and ``env`` as its whole environment, started by posix_spawn.

    NOT BY THE EVENT LOOP. uvicorn runs on uvloop where it is installed (the image's), and uvloop starts a subprocess
    with libuv, which forks the serving process and runs every at-fork hook a library registered (``after_in_child``) in
    that copy of a multi-threaded process before the exec: measured 2026-12-09, a hook ran in the child of every decode
    started through ``asyncio.create_subprocess_exec`` under uvloop (`tests/derive_service.py`'s marker). CPython's
    ``subprocess`` takes posix_spawn, which runs no hook, whatever loop runs this, when nothing asks it for a fork:
    `close_fds` off (this build has no posix_spawn close-from, ``subprocess._HAVE_POSIX_SPAWN_CLOSEFROM`` False with
    glibc 2.39), no ``cwd``, no ``preexec_fn``. Off is safe here: every descriptor Python opens is close-on-exec
    (PEP 446), and the child is given only its three pipes.
    """
    return subprocess.Popen(  # noqa: S603 - this interpreter, a module the service names itself, and its own arguments
        [sys.executable, "-m", module, *arguments],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env=dict(env),
        close_fds=False,
    )


def confine(seconds: float, *, address_bytes: int | None = None) -> None:
    """Hold the child that calls this to one core, no file written, no core dumped and an end of its own should nobody end
    it: ``seconds`` on the processor and five more. With ``address_bytes``, also to that much address space
    (``RLIMIT_AS``), which bounds the memory it can hold: called before a library is loaded, it counts the library's own."""
    os.sched_setaffinity(0, {random.choice(sorted(os.sched_getaffinity(0)))})  # noqa: S311 - which core, no secret
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    resource.setrlimit(resource.RLIMIT_FSIZE, (0, 0))
    cpu = int(seconds) + 5
    resource.setrlimit(resource.RLIMIT_CPU, (cpu, cpu))
    if address_bytes is not None:
        resource.setrlimit(resource.RLIMIT_AS, (address_bytes, address_bytes))


def read_bounded(stream: IO[bytes], limit: int) -> bytes | None:
    """All of ``stream`` up to its end, or ``None`` once it passes ``limit`` bytes; read on a worker thread."""
    held = bytearray()
    while chunk := stream.read(_CHUNK):
        held += chunk
        if len(held) > limit:
            return None
    return bytes(held)


def read_tail(stream: IO[bytes]) -> bytes:
    """``stream`` drained to its end, its last bytes kept; read on a worker thread."""
    kept = b""
    while chunk := stream.read(_CHUNK):
        kept = (kept + chunk)[-STDERR_BYTES:]
    return kept


def ended(returncode: int) -> str:
    """How a child ended, in words."""
    if returncode < 0:
        return f"on signal {signal.Signals(-returncode).name}"
    return f"with exit status {returncode}"


__all__ = ["STDERR_BYTES", "confine", "ended", "read_bounded", "read_tail", "spawn"]
