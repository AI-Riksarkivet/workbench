"""Run the annotator's live lakehouse suite (`services/annotator/tests/live`) against the development estate.

    make dev-live-suite [LIVE_SUITE_ARGS="-k ..."]

Every value the suite needs is derived here, from git and from the cluster, never typed by whoever runs it:
- from the release's values as `make deploy-dev` gives them to Helm, the chart's defaults (`chart/values.yaml`) under the
  dev overlay (`deploy/values-dev.yaml`), merged as Helm merges them: the lakehouse source's name and catalog address, the issuer's
  in-cluster address (`auth.oidc.discoveryUrl`), the workbench's audience, the lakehouse's for a person's token and for
  a pod's (`auth.lakehouse.identity.audience`), the organisation the suite's projects are made in (`auth.fga.orgs`, whose
  admins name the fixture's alice, the suite's admin) and the Gateway and host the annotator is routed under;
- from the Dex declaration (`deploy/dex-client.yaml`): the live suite's client, the one client `workbench-app` trusts
  as a peer, and its secret;
- from the cluster: each Service's ClusterIP (the k3s service network is routable from the host, as Sjöbod's own live
  lanes reach it), the Gateway's address as `make dev-readback` reads it, the annotator's public base from the app's
  `/config.json` there, and a token of the annotator's ServiceAccount for the lakehouse's audience, 600 s long, as its
  pod's projection mounts one (`kubectl create token`, a TokenRequest: the API server signs it and stores nothing).

The live suite's client secret is a development-only literal in git by the Dex fixture's design (it takes a confidential
client's secret only as a literal); it and the token are written to files in a private temporary directory, removed
afterwards, because the harness reads every credential from a file. Nothing here writes an object to the cluster, to Dex
or to the catalog: the suite makes and removes its own scratch tenant through the catalog's doors.
"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
import tempfile
from functools import cache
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


class Oidc(_Loose):
    discoveryUrl: str
    audience: str


class Identity(_Loose):
    audience: str


class Lakehouse(_Loose):
    audience: str
    #: The pods' own identity at the lakehouse: the audience their projected tokens name.
    identity: Identity


class Org(_Loose):
    admins: list[str] = []


class Fga(_Loose):
    orgs: dict[str, Org]


class Auth(_Loose):
    oidc: Oidc
    lakehouse: Lakehouse
    fga: Fga


class DevValues(_Loose):
    """What the dev release's values (`chart/values.yaml` under `deploy/values-dev.yaml`) declare that the suite needs."""

    sources: list[Source]
    route: Route
    auth: Auth


class DexClient(_Loose):
    public: bool = False
    secret: str | None = None
    trustedPeers: list[str] = []


class DexClients(_Loose):
    """What `deploy/dex-client.yaml` hands Sjöbod's Dex fixture."""

    clients: dict[str, DexClient]


class Configuration(_Loose):
    """The app's `/config.json`: the public base of each service."""

    services: dict[Literal["viewer", "search", "annotator"], str]


def fail(message: str) -> NoReturn:
    print(f"dev-live-suite: {message}", file=sys.stderr)
    raise SystemExit(1)


def _kubectl(*args: str) -> str:
    binary = shutil.which("kubectl")
    if binary is None:
        fail("kubectl is not on PATH")
    answer = subprocess.run([binary, *args], capture_output=True, text=True, check=False)  # noqa: S603 - a fixed binary, arguments from git
    if answer.returncode != 0:
        fail(f"kubectl {' '.join(args)}: {answer.stderr.strip()}")
    return answer.stdout.strip()


@cache
def kube_context() -> str:
    """The cluster every call of one run reads: kubectl's current context (the one `make deploy-dev` deploys to), read
    once, so a context switched while the suite derives its values cannot give it two clusters' answers."""
    context = _kubectl("config", "current-context")
    if not context:
        fail("kubectl names no current context")
    return context


def kubectl(*args: str) -> str:
    return _kubectl(f"--context={kube_context()}", *args)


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


def merged(defaults: object, overlay: object) -> object:
    """``overlay`` over ``defaults`` as Helm merges a values file over a chart's: maps key by key, anything else replaced."""
    if isinstance(defaults, dict) and isinstance(overlay, dict):
        return {key: merged(defaults[key], value) if key in defaults else value for key, value in overlay.items()} | {
            key: value for key, value in defaults.items() if key not in overlay
        }
    return overlay


def main() -> None:
    chart = yaml.safe_load((ROOT / "chart/values.yaml").read_text(encoding="utf-8"))
    values = DevValues.model_validate(merged(chart, yaml.safe_load((ROOT / "deploy/values-dev.yaml").read_text(encoding="utf-8"))))
    dex = DexClients.model_validate(yaml.safe_load((ROOT / "deploy/dex-client.yaml").read_text(encoding="utf-8")))

    lakes = [source for source in values.sources if source.kind == "sjobod"]
    if len(lakes) != 1:
        fail("deploy/values-dev.yaml declares no single Sjöbod source")
    lake = lakes[0]
    if lake.uri is None:
        fail(f"deploy/values-dev.yaml: the Sjöbod source {lake.name} names no uri")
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
        # The annotator's ServiceAccount is `<release>-annotator`, the release `make deploy-dev` installs (`workbench`).
        audience = values.auth.lakehouse.identity.audience
        annotator_token = kubectl("--namespace", "workbench", "create", "token", "workbench-annotator", "--audience", audience, "--duration", "600s")
        workbench_token_file = Path(credentials, "annotator-token")
        workbench_token_file.write_text(annotator_token, encoding="utf-8")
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
            "LANCE_E2E_WORKBENCH_TOKEN_FILE": str(workbench_token_file),
        }
        print(f"  kubectl context {kube_context()}")
        for name in sorted(key for key in environment if key.startswith("LANCE_E2E_") and not key.endswith("_FILE")):
            print(f"  {name}={environment[name]}")
        pytest = [sys.executable, "-m", "pytest", SUITE, "-m", "e2e", "-v", "-rs", *sys.argv[1:]]
        raise SystemExit(subprocess.run(pytest, cwd=ROOT, env=environment, check=False).returncode)  # noqa: S603 - this interpreter's pytest


if __name__ == "__main__":
    main()
