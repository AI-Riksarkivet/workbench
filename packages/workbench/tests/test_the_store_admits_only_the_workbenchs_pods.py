"""The workbench's OpenFGA admits a listed pod on its projected token, read at each request, and refuses any other.

The pinned OpenFGA (`tests/openfga.py`) runs on the config file the development fixture ships
(`deploy/fixtures/openfga/chart/files/config.yaml`): ``authn.method: oidc`` for the store's audience, its subject
allow-list of the workbench's ServiceAccounts, and the cluster's issuer as an alias of the issuer mirror it reads the keys
from, here the fixture's mirror (`scripts/issuer_mirror.py`) on a loopback port in place of its in-cluster Service.
The cluster is `tests.identity.ServiceAccountIssuer`, which answers its documents only to a token it signed, as k3s
does, so OpenFGA starts only through the mirror. The workbench's own client (`workbench.governed.fga`) presents the
token file a projection mounts, and the kubelet's rotation of that file is the next request's token.
"""

from __future__ import annotations

import asyncio
import socket
import threading
import time
import uuid
from collections.abc import Iterator
from pathlib import Path

import grpc
import httpx
import pytest
import uvicorn
import yaml

from scripts.issuer_mirror import MirrorSettings, create_app
from tests.identity import API_AUDIENCE, ServiceAccountIssuer
from tests.openfga import OpenFgaServer, openfga_binary
from workbench.exceptions import ServiceUnavailableError
from workbench.governed import fga


#: The config the development fixture's OpenFGA runs on.
FIXTURE_CONFIG = Path(__file__).resolve().parents[3] / "deploy" / "fixtures" / "openfga" / "chart" / "files" / "config.yaml"
#: The audience the store verifies a pod's token for (the chart's `auth.fga.identity.audience`).
STORE_AUDIENCE = "workbench-openfga"
#: A pod on the fixture's allow-list, and one in the same namespace that is not.
LISTED = "workbench-annotator"
UNLISTED = "workbench-stranger"


def _free_port() -> int:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return int(probe.getsockname()[1])


@pytest.fixture
def mirror(cluster: ServiceAccountIssuer, tmp_path: Path) -> Iterator[str]:
    """The fixture's issuer mirror on a loopback port, fetching with its own pod's token for the API server's audience."""
    token = cluster.project(tmp_path / "mirror" / "token", "workbench-openfga-issuer-mirror", audience=API_AUDIENCE)
    port = _free_port()
    url = f"http://127.0.0.1:{port}"
    settings = MirrorSettings.model_validate(
        {"WORKBENCH_ISSUER_MIRROR_UPSTREAM": cluster.address, "WORKBENCH_ISSUER_MIRROR_PUBLIC_URL": url, "WORKBENCH_ISSUER_MIRROR_TOKEN_FILE": str(token)}
    )
    server = uvicorn.Server(uvicorn.Config(create_app(settings), host="127.0.0.1", port=port, log_level="warning"))
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    deadline = time.monotonic() + 10
    while not server.started:
        if not thread.is_alive() or time.monotonic() > deadline:
            raise RuntimeError("the issuer mirror did not start")
        time.sleep(0.01)
    yield url
    server.should_exit = True
    thread.join(timeout=10)


@pytest.fixture
def store(mirror: str, tmp_path: Path) -> Iterator[OpenFgaServer]:
    """OpenFGA on the fixture's own config, its keys read from the mirror on its loopback port."""
    config = yaml.safe_load(FIXTURE_CONFIG.read_text(encoding="utf-8"))
    config["authn"]["oidc"]["issuer"] = mirror
    server = OpenFgaServer(openfga_binary(), tmp_path, config=config)
    yield server
    server.close()


def test_the_store_admits_a_listed_pod_on_its_rotating_token_and_refuses_any_other(cluster: ServiceAccountIssuer, store: OpenFgaServer, tmp_path: Path) -> None:
    token = cluster.project(tmp_path / "annotator" / "token", LISTED, audience=STORE_AUDIENCE)
    elsewhere = cluster.mint(LISTED, audience="rask-openfga")
    stranger = cluster.mint(UNLISTED, audience=STORE_AUDIENCE)

    async def provision_then_check_as_the_file_changes() -> list[bool | str]:
        store_id, model_id = await fga.provision(store.url, credential_file=str(token), store_name=f"test-{uuid.uuid4().hex}")
        authz = fga.Authorizer(fga.make_client(store.url, credential_file=str(token), store_id=store_id, model_id=model_id))
        answers: list[bool | str] = []
        try:
            # What the file holds at each request is what the client presents: another account's token is refused, and
            # the pod's next one, which the kubelet writes over the file, is admitted.
            for account, lifetime in ((UNLISTED, 600), (LISTED, 601)):
                cluster.project(token, account, audience=STORE_AUDIENCE, lifetime=lifetime)
                try:
                    answers.append(await authz.check(user="keycloak~ada", relation="can_read", obj="source:archive"))
                except ServiceUnavailableError:
                    answers.append("refused")
        finally:
            await authz.close()
        return answers

    answered = asyncio.run(provision_then_check_as_the_file_changes())
    statuses = {
        name: httpx.get(f"{store.url}/stores", headers=headers, timeout=10).status_code
        for name, headers in (
            ("another-audience", {"Authorization": f"Bearer {elsewhere}"}),
            ("an-unlisted-subject", {"Authorization": f"Bearer {stranger}"}),
            ("none", {}),
        )
    }
    # OpenFGA's gRPC listener, which the workbench's client does not use (it speaks HTTP), holds every call to the same rule.
    with grpc.insecure_channel(store.grpc_address) as channel:
        list_stores = channel.unary_unary("/openfga.v1.OpenFGAService/ListStores")
        grpc_codes = {}
        for name, bearer in (("listed", cluster.mint(LISTED, audience=STORE_AUDIENCE)), ("another-audience", elsewhere), ("none", None)):
            try:
                list_stores(b"", metadata=[("authorization", f"Bearer {bearer}")] if bearer else None, timeout=10)
                grpc_codes[name] = "admitted"
            except grpc.RpcError as refused:
                grpc_codes[name] = refused.details() if isinstance(refused, grpc.Call) else repr(refused)

    assert answered == ["refused", False]
    assert statuses == {"another-audience": 401, "an-unlisted-subject": 401, "none": 401}
    assert grpc_codes == {"listed": "admitted", "another-audience": "invalid claims", "none": "missing bearer token"}
    # The mirror fetched the cluster's documents on its own token: the cluster answers nobody else.
    assert {bearer != "" for _path, bearer in cluster.fetches} == {True}
