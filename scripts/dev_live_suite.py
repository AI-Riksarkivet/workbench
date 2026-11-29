"""Run the annotator's live lakehouse suite (`services/annotator/tests/live`) against the development estate.

    make dev-live-suite [LIVE_SUITE_ARGS="-k ..."]

Every value the suite needs is derived here, from git and from the cluster, never typed by whoever runs it:
- from the dev overlay (`deploy/values-dev.yaml`): the lakehouse source's name and catalog address, the issuer's
  in-cluster address (`auth.oidc.discoveryUrl`), the workbench's audience, the lakehouse's, the workbench's confidential
  client and its development secret (`dev.secrets.oidcClientSecret`), the organisation the suite's projects are made in
  (`auth.fga.orgs`, whose admins name the fixture's alice, the suite's admin) and the Gateway and host the annotator is
  routed under;
- from the Dex declaration (`deploy/dex-client.yaml`): the live suite's client, the one client `workbench-app` trusts
  as a peer, and its secret;
- from the cluster: each Service's ClusterIP (the k3s service network is routable from the host, as rask's own live
  lanes reach it), the Gateway's address as `make dev-readback` reads it, and the annotator's public base from the
  app's `/config.json` there.

The two client secrets are development-only literals in git by the Dex fixture's design (it takes a confidential
client's secret only as a literal); they are written to files in a private temporary directory, removed afterwards,
because the harness reads every credential from a file. Nothing here writes to the cluster, to Dex or to the catalog:
the suite makes and removes its own scratch tenant through the catalog's doors.
"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Literal, NoReturn
from urllib.parse import urlsplit

import httpx
import yaml
from pydantic import BaseModel, ConfigDict


ROOT = Path(__file__).resolve().parent.parent
SUITE = "services/annotator/tests/live"


class _Loose(BaseModel):
    """A part of a values file: only the keys read here are declared, and the rest is the chart's."""

    model_config = ConfigDict(extra="ignore")


class Source(_Loose):
    name: str
    kind: str
    uri: str | None = None


class ParentRef(_Loose):
    name: str
    namespace: str


class Route(_Loose):
    parentRefs: list[ParentRef]
    hostnames: list[str]


class OidcClient(_Loose):
    id: str


class Oidc(_Loose):
    discoveryUrl: str
    audience: str
    client: OidcClient


class Lakehouse(_Loose):
    audience: str
    #: The scope the provider reads the audience from, where it reads one (Dex); a provider that reads none names none.
    audienceScope: str = ""


class Org(_Loose):
    admins: list[str] = []


class Fga(_Loose):
    orgs: dict[str, Org]


class Auth(_Loose):
    oidc: Oidc
    lakehouse: Lakehouse
    fga: Fga


class DevSecrets(_Loose):
    oidcClientSecret: str


class Dev(_Loose):
    secrets: DevSecrets


class DevValues(_Loose):
    """What `deploy/values-dev.yaml` declares that the suite needs."""

    sources: list[Source]
    route: Route
    auth: Auth
    dev: Dev


class DexClient(_Loose):
    public: bool = False
    secret: str | None = None
    trustedPeers: list[str] = []


class DexClients(_Loose):
    """What `deploy/dex-client.yaml` hands rask's Dex fixture."""

    clients: dict[str, DexClient]


class Configuration(_Loose):
    """The app's `/config.json`: the public base of each service."""

    services: dict[Literal["viewer", "search", "annotator"], str]


def fail(message: str) -> NoReturn:
    print(f"dev-live-suite: {message}", file=sys.stderr)
    raise SystemExit(1)


def kubectl(*args: str) -> str:
    binary = shutil.which("kubectl")
    if binary is None:
        fail("kubectl is not on PATH")
    answer = subprocess.run([binary, *args], capture_output=True, text=True, check=False)  # noqa: S603 - a fixed binary, arguments from git
    if answer.returncode != 0:
        fail(f"kubectl {' '.join(args)}: {answer.stderr.strip()}")
    return answer.stdout.strip()


def service_address(url: str) -> str:
    """``url`` (an in-cluster `http://<service>.<namespace>.svc:<port><path>`) with its host as the Service's ClusterIP."""
    parts = urlsplit(url)
    labels = (parts.hostname or "").split(".")
    if len(labels) < 3 or labels[2] != "svc" or parts.port is None:
        fail(f"{url} is no in-cluster Service address with a port (http://<service>.<namespace>.svc:<port>)")
    ip = kubectl("--namespace", labels[1], "get", "service", labels[0], "-o", "jsonpath={.spec.clusterIP}")
    if not ip:
        fail(f"the Service {labels[1]}/{labels[0]} has no ClusterIP")
    return f"{parts.scheme}://{ip}:{parts.port}{parts.path}".rstrip("/")


def main() -> None:
    values = DevValues.model_validate(yaml.safe_load((ROOT / "deploy/values-dev.yaml").read_text(encoding="utf-8")))
    dex = DexClients.model_validate(yaml.safe_load((ROOT / "deploy/dex-client.yaml").read_text(encoding="utf-8")))

    lakes = [source for source in values.sources if source.kind == "rask"]
    if len(lakes) != 1:
        fail("deploy/values-dev.yaml declares no single rask source")
    lake = lakes[0]
    if lake.uri is None:
        fail(f"deploy/values-dev.yaml: the rask source {lake.name} names no uri")
    catalog = service_address(lake.uri)
    app = dex.clients.get(values.auth.oidc.audience)
    if app is None or len(app.trustedPeers) != 1:
        fail(f"deploy/dex-client.yaml: {values.auth.oidc.audience} must trust exactly one peer, the live suite's client")
    suite_client = app.trustedPeers[0]
    suite_secret = dex.clients[suite_client].secret if suite_client in dex.clients else None
    if not suite_secret:
        fail(f"deploy/dex-client.yaml declares no confidential client {suite_client}")
    if len(values.auth.fga.orgs) != 1:
        fail("deploy/values-dev.yaml must declare one organisation (auth.fga.orgs), the one the suite's projects are made in")
    [org] = values.auth.fga.orgs

    parent = values.route.parentRefs[0]
    gateway = kubectl("--namespace", parent.namespace, "get", "gateway", parent.name, "-o", "jsonpath={.status.addresses[0].value}")
    if not gateway:
        fail(f"the Gateway {parent.namespace}/{parent.name} has no address")
    host = values.route.hostnames[0]
    answer = httpx.get(f"http://{gateway}/config.json", headers={"host": host}, timeout=20)
    if answer.status_code != 200:
        fail(f"the app's /config.json under {host} at the Gateway {gateway} answered {answer.status_code}: is the workbench deployed (make deploy-dev)?")
    annotator = Configuration.model_validate_json(answer.content).services["annotator"]

    with tempfile.TemporaryDirectory(prefix="workbench-live-suite-") as credentials:
        suite_secret_file = Path(credentials, "suite-client-secret")
        suite_secret_file.write_text(suite_secret, encoding="utf-8")
        workbench_secret_file = Path(credentials, "workbench-client-secret")
        workbench_secret_file.write_text(values.dev.secrets.oidcClientSecret, encoding="utf-8")
        environment = os.environ | {
            "LANCE_E2E_ANNOTATOR_URL": f"http://{gateway}{annotator}",
            "LANCE_E2E_ANNOTATOR_HOST": host,
            "LANCE_E2E_CATALOG_URL": catalog,
            "LANCE_E2E_SOURCE": lake.name,
            "LANCE_E2E_ORG": org,
            "LANCE_E2E_DEX": service_address(values.auth.oidc.discoveryUrl),
            "LANCE_E2E_OIDC_CLIENT_ID": suite_client,
            "LANCE_E2E_OIDC_CLIENT_SECRET_FILE": str(suite_secret_file),
            "LANCE_E2E_OIDC_AUDIENCE": values.auth.oidc.audience,
            "LANCE_E2E_LAKEHOUSE_AUDIENCE": values.auth.lakehouse.audience,
            "LANCE_E2E_LAKEHOUSE_AUDIENCE_SCOPE": values.auth.lakehouse.audienceScope,
            "LANCE_E2E_WORKBENCH_CLIENT_ID": values.auth.oidc.client.id,
            "LANCE_E2E_WORKBENCH_CLIENT_SECRET_FILE": str(workbench_secret_file),
        }
        for name in sorted(key for key in environment if key.startswith("LANCE_E2E_") and not key.endswith("_FILE")):
            print(f"  {name}={environment[name]}")
        pytest = [sys.executable, "-m", "pytest", SUITE, "-m", "e2e", "-v", "-rs", *sys.argv[1:]]
        raise SystemExit(subprocess.run(pytest, cwd=ROOT, env=environment, check=False).returncode)  # noqa: S603 - this interpreter's pytest


if __name__ == "__main__":
    main()
