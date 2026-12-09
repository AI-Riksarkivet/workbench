"""Record what the viewer answers for the set-ups the app's browser suite draws on the demo's plain tables.

Writes `frontend/app/e2e/seeded-answers.json` (`tests.derived_recording`), which the suite's mock serves. Run it after
a change to the viewer's derived doors or to the demo's plain tables; the viewer's suite fails until the recording is
what the viewer answers.

The viewer and the `derive` its waveforms are decoded by are built in this process with the person's sign-in off and
served on loopback ports, as the viewer's own suite reads them (`tests.derive_service`). Its media link is signed by the
pinned OpenBao (`make openbao`), started here on the loopback as the suite starts it (`tests.openbao`).

usage: uv run python -m scripts.record_derived_answers
"""

from __future__ import annotations

import os
import tempfile
from pathlib import Path


def main() -> None:
    # Read when the viewer is imported and built; the recording's own sources are declared in `record`.
    os.environ.setdefault("WORKBENCH_SOURCES", '[{"kind": "tables", "name": "boot", "uri": "/nonexistent.lance"}]')
    os.environ.setdefault("WORKBENCH_OIDC_ENABLED", "false")
    os.environ.setdefault("WORKBENCH_INSECURE_ALLOW_UNAUTHENTICATED", "true")
    from tests.derived_recording import RECORDING, record, write
    from tests.identity import ServiceAccountIssuer
    from tests.openbao import OpenBaoServer, WorkbenchStore, openbao_binary

    with tempfile.TemporaryDirectory() as root:
        server, cluster = OpenBaoServer(openbao_binary(), Path(root)), ServiceAccountIssuer()
        store = WorkbenchStore(server, cluster)
        try:
            answers = record(Path(root), store.viewer(Path(root)), cluster)
        finally:
            store.close()
            cluster.close()
            server.close()
    write(answers)
    print(f"recorded {len(answers)} answers to {RECORDING}")


if __name__ == "__main__":
    main()
