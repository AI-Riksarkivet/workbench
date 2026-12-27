"""Where the scale reading's stack listens and what it is given (`scripts/readings/scale_readings.py`), in the standard library
alone, so ``make scale-readings`` can refuse a port in use before anything is installed or built:

    uv run --isolated --no-project python -m scripts.readings.scale_stack --catalog <root> [--store disk,s3]

exits non-zero, naming the port, when the stack's ports (`scripts/local-stack.sh check`) or, for ``s3``, the object
store's are taken.
"""

from __future__ import annotations

import argparse
import os
import socket
import subprocess
import sys
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
LOOPBACK = "127.0.0.1"
#: The ports the reading's stack listens on: the local stack's own, a hundred up, so the two can run side by side. The
#: app's own server listens on the edge's plus 1000 (9800, `scripts/local-stack.sh`).
PORTS = {"EDGE_PORT": 8800, "VIEWER_PORT": 8801, "SEARCH_PORT": 8802, "ANNOTATOR_PORT": 8803, "STATE_PORT": 8805, "MODEL_PORT": 8806, "STORE_PORT": 8807}
#: RustFS and the delay proxy in front of it (`scripts/readings/scale_store.py`).
RUSTFS_PORT = 8808
PROXY_PORT = 8809
#: The allocator settings the media image runs the viewer and search with (`.docker/media.dockerfile`), which the local
#: stack alone does not set: without them a sorted read's memory stays with the process, and the reading would measure a
#: viewer no pod runs.
ALLOCATOR = {"MALLOC_ARENA_MAX": "8", "MALLOC_TRIM_THRESHOLD_": "131072", "MALLOC_MMAP_THRESHOLD_": "131072", "ARROW_DEFAULT_MEMORY_POOL": "system"}
#: What the stack does not inherit from the shell that runs the reading: the services' settings, a store credential, the
#: allocator's and Arrow's settings, and what `scripts/local-stack.sh` reads besides the ports (SEED=1 would seed the demo
#: corpus into the scale catalog; STATE_DIR and WORKBENCH_POSTGRES_DIR would move its database), so the reading measures
#: the stack this module describes and nothing a shell exported.
NOT_INHERITED = ("WORKBENCH_", "ANNOTATOR_", "VIEWER_", "SEARCH_", "AWS_", "MALLOC_", "ARROW_", "LANCE_", "SEED", "STATE_DIR", "LOCAL_", "PID_FILE")


def stack_environment(catalog: Path, sources: Path) -> dict[str, str]:
    """The environment `scripts/local-stack.sh` is run in for a reading over ``catalog`` declared by ``sources``: its
    database under ``<catalog>/stack-state``, its development secrets under ``<catalog>/.stack-tmp``."""
    return {
        **{name: value for name, value in os.environ.items() if not name.startswith(NOT_INHERITED)},
        **{name: str(port) for name, port in PORTS.items()},
        "LOCAL_CATALOG": str(catalog),
        "LOCAL_SOURCES": str(sources),
        "SEED": "",
        "STATE_DIR": str(catalog / "stack-state"),
        # The annotator's default dataset must be one it may label: the declaration marks the source annotatable for that
        # alone, and the reading sends nothing to a project.
        "WORKBENCH_DEFAULT_DATASET": "scale~m1",
        "PID_FILE": str(catalog / "scale-stack.pid"),
        # The stack's own development secrets and secret store's settings, apart from a `make local` beside it.
        "TMPDIR": str(catalog / ".stack-tmp"),
        **ALLOCATOR,
    }


def store_ports_in_use() -> list[int]:
    """Which of RustFS's and the proxy's ports something already listens on."""
    taken = []
    for port in (RUSTFS_PORT, PROXY_PORT):
        with socket.socket() as probe:
            probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                probe.bind((LOOPBACK, port))
            except OSError:
                taken.append(port)
    return taken


def check(catalog: Path, stores: list[str]) -> int:
    """0 when every port the reading needs is free; else what is taken, printed, and 1."""
    if "s3" in stores and (taken := store_ports_in_use()):
        print(f"port {', '.join(map(str, taken))} is in use: the object store's RustFS and its proxy listen there")
        return 1
    script = ["bash", str(ROOT / "scripts" / "local-stack.sh"), "check"]
    return subprocess.run(script, env=stack_environment(catalog, ROOT / "scripts" / "readings" / "scale-sources.json"), check=False).returncode  # noqa: S603


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--catalog", type=Path, required=True)
    parser.add_argument("--store", default="disk", help="disk, s3 or both (disk,s3)")
    args = parser.parse_args()
    return check(args.catalog.resolve(), args.store.split(","))


if __name__ == "__main__":
    sys.exit(main())
