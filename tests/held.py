"""What a read holds: the most this process holds while it runs, past what it held before, as a pod counts it."""

import ctypes
from collections.abc import Callable
from pathlib import Path


#: glibc's own numbers for the allocator's settings, and what the image runs under (`.docker/media.dockerfile`): without them it
#: keeps what a read let go, and a process that has run other tests is counted 100 MiB more or less for one read.
_TRIM_THRESHOLD, _MMAP_THRESHOLD, _ARENA_MAX = -1, -3, -8


def _as_in_a_pod() -> None:
    libc = ctypes.CDLL(None)
    for setting, value in ((_ARENA_MAX, 8), (_TRIM_THRESHOLD, 131072), (_MMAP_THRESHOLD, 131072)):
        libc.mallopt(setting, value)
    libc.malloc_trim(0)


def _status(what: str) -> int:
    line = next(line for line in Path("/proc/self/status").read_text().splitlines() if line.startswith(what))
    return int(line.split()[1]) * 1024


def peak_of[T](read: Callable[[], T]) -> tuple[T, int]:
    """What ``read`` answers, and the most this process held during it past what it held before, in bytes."""
    _as_in_a_pod()
    before = _status("VmRSS")
    Path("/proc/self/clear_refs").write_text("5")  # The peak is counted from here.
    answer = read()
    return answer, _status("VmHWM") - before
