"""The local stack's secret store: the pinned OpenBao (`make openbao`) on the loopback, in memory, holding the workbench's
objects as `deploy/openbao-client.yaml` declares them, created as the offline suite creates them (`tests.openbao`).

The viewer signs its media links there as a deployment's does. It logs in on a ServiceAccount token this script mints
for it, as a cluster's kubelet would project one, against an issuer key the store trusts and nothing else does; the
token lives a week, since nothing rotates it here. Its settings are written as shell exports to ``--out``/env, which
`scripts/local-stack.sh` sources once the file exists; the store runs until this process is stopped, and a restart
starts a store with new keys, so a link signed before it is refused.

    uv run python -m scripts.local_secret_store --port 8707 --out <dir>
"""

from __future__ import annotations

import argparse
import shlex
import signal
import tempfile
import threading
from pathlib import Path


WEEK = 7 * 86_400


def main() -> None:
    parser = argparse.ArgumentParser(prog="local_secret_store", description=__doc__.splitlines()[0])
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    from tests.identity import ServiceAccountIssuer
    from tests.openbao import OpenBaoServer, WorkbenchStore, openbao_binary

    stopped = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: stopped.set())
    signal.signal(signal.SIGINT, lambda *_: stopped.set())
    with tempfile.TemporaryDirectory() as work:
        server = OpenBaoServer(openbao_binary(), Path(work), port=args.port)
        cluster = ServiceAccountIssuer()
        store = WorkbenchStore(server, cluster)
        try:
            role = store.declared["roles"]["viewer"]
            token = cluster.project(args.out / "viewer-token", role["serviceAccount"], audience=role["audience"], lifetime=WEEK)
            settings = {
                "WORKBENCH_SECRET_STORE_ADDR": server.address,
                "WORKBENCH_SECRET_STORE_ROLE": "client.workbench.viewer",
                "WORKBENCH_SECRET_STORE_AUTH_MOUNT": store.auth_mount,
                "WORKBENCH_SECRET_STORE_TOKEN_FILE": str(token),
                "VIEWER_MEDIA_LINK_TRANSIT": store.transit,
            }
            env = args.out / "env"
            env.with_suffix(".new").write_text("".join(f"export {name}={shlex.quote(value)}\n" for name, value in settings.items()))
            env.with_suffix(".new").replace(env)
            print(f"the secret store answers on {server.address}; its settings are in {env}", flush=True)
            stopped.wait()
        finally:
            (args.out / "env").unlink(missing_ok=True)
            store.close()
            cluster.close()
            server.close()


if __name__ == "__main__":
    main()
