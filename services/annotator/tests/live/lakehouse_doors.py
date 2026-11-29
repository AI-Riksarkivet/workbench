"""The workbench's live harness: a rask lakehouse reached through its public doors only.

What the live suites need of a deployed lakehouse, written against rask's published contract (`docs/rask/`):
- a person signed in at the deployment's Dex with the password grant, through the development-only live suite client
  (`deploy/dex-client.yaml`), whose one token both the workbench's doors and the lakehouse take; and the workbench's own
  confidential client signed in for itself with the client-credentials grant, as the annotator signs in to publish;
- the principal the catalog derives for a bearer (`GET /management/v1/me`);
- a scratch tenant (project, warehouse and a media namespace) made and removed through the catalog's doors.

Every value is named by the lane that runs it, `make dev-live-suite` (`scripts/dev_live_suite.py`), which derives each
from git and the cluster; every credential is read from a file. Unset, the suite has no sign-in to make, and every live
test skips.

Every request closes its connection: through `kubectl port-forward` a server's close of an idle keep-alive connection
reaches the client only as its next request fails, and a POST must not be retried (RFC 9112 § 9.3.1).
"""

from __future__ import annotations

import json
import os
import uuid
from collections.abc import Callable, Iterator, Mapping, Sequence
from pathlib import Path
from typing import Any

import lance_namespace
import requests


CATALOG = os.environ.get("LANCE_E2E_CATALOG_URL", "").rstrip("/")
DEX = os.environ.get("LANCE_E2E_DEX", "").rstrip("/")
ADMIN_USER = os.environ.get("LANCE_E2E_USER", "alice@example.com")
JOB_USER = os.environ.get("LANCE_E2E_PIPELINE_USER", "publisher@rask.internal")
#: The Dex fixture's one password for its demo people (rask's deploy/fixtures/dex/chart/values.yaml, `passwordHash`).
PASSWORD = "password"

#: The client a person signs in through, and the two audiences their token is for: the workbench's own (whose client
#: trusts this one as a peer) and the lakehouse's (whose audience client trusts every client the workbench declares).
DEX_CLIENT = os.environ.get("LANCE_E2E_OIDC_CLIENT_ID", "")
DEX_CLIENT_SECRET_FILE = os.environ.get("LANCE_E2E_OIDC_CLIENT_SECRET_FILE", "")
DEX_AUDIENCE = os.environ.get("LANCE_E2E_OIDC_AUDIENCE", "")
LAKEHOUSE_AUDIENCE = os.environ.get("LANCE_E2E_LAKEHOUSE_AUDIENCE", "")
#: The scope the workbench's client asks beside the audience, where the provider reads the audience from one (Dex), as
#: the annotator is configured with it (`WORKBENCH_LAKEHOUSE_AUDIENCE_SCOPE`); empty where the provider reads none.
LAKEHOUSE_AUDIENCE_SCOPE = os.environ.get("LANCE_E2E_LAKEHOUSE_AUDIENCE_SCOPE", "")
#: Dex's cross-client scopes, one per audience (`audience:server:client_id:<id>`), beside the claims rask and the
#: workbench name a person by (`federated:id`).
DEX_SCOPE = f"openid email federated:id audience:server:client_id:{DEX_AUDIENCE} audience:server:client_id:{LAKEHOUSE_AUDIENCE}"
#: The workbench's confidential client, as the annotator is configured with it (`WORKBENCH_OIDC_CLIENT_ID`,
#: `WORKBENCH_OIDC_CLIENT_SECRET_FILE`, `WORKBENCH_LAKEHOUSE_AUDIENCE`): the identity every publish is made as.
WORKBENCH_CLIENT = os.environ.get("LANCE_E2E_WORKBENCH_CLIENT_ID", "")
WORKBENCH_CLIENT_SECRET_FILE = os.environ.get("LANCE_E2E_WORKBENCH_CLIENT_SECRET_FILE", "")

#: Everything a sign-in needs; the suites skip while any is unset.
SIGN_IN = {
    "LANCE_E2E_CATALOG_URL": CATALOG,
    "LANCE_E2E_DEX": DEX,
    "LANCE_E2E_OIDC_CLIENT_ID": DEX_CLIENT,
    "LANCE_E2E_OIDC_CLIENT_SECRET_FILE": DEX_CLIENT_SECRET_FILE,
    "LANCE_E2E_OIDC_AUDIENCE": DEX_AUDIENCE,
    "LANCE_E2E_LAKEHOUSE_AUDIENCE": LAKEHOUSE_AUDIENCE,
    "LANCE_E2E_WORKBENCH_CLIENT_ID": WORKBENCH_CLIENT,
    "LANCE_E2E_WORKBENCH_CLIENT_SECRET_FILE": WORKBENCH_CLIENT_SECRET_FILE,
}

CLOSE_EACH_REQUEST = "close"


def _secret(path: str) -> str:
    """A client secret, read from its file when it is used."""
    return Path(path).read_text(encoding="utf-8").strip()


def principal_of(bearer: str) -> str:
    """The principal key the catalog derives for ``bearer``."""
    answer = requests.get(f"{CATALOG}/management/v1/me", headers={"authorization": f"Bearer {bearer}"}, timeout=30)
    assert answer.status_code == 200, f"GET /management/v1/me -> {answer.status_code}: {answer.text[:300]}"
    return str(answer.json()["sub"])


class Identity:
    """One caller of the lakehouse's doors: its bearer, and the principal the lakehouse's grants name."""

    def __init__(self, bearer: str) -> None:
        self.bearer = bearer
        self.principal = principal_of(bearer)
        self.http = requests.Session()
        self.http.headers["authorization"] = f"Bearer {bearer}"
        self.http.headers["connection"] = CLOSE_EACH_REQUEST

    @classmethod
    def person(cls, email: str) -> Identity:
        """A Dex user, signed in with the password grant through the live suite's client: its id token names both
        audiences."""
        answer = requests.post(
            f"{DEX}/token",
            data={"grant_type": "password", "username": email, "password": PASSWORD, "scope": DEX_SCOPE},
            auth=(DEX_CLIENT, _secret(DEX_CLIENT_SECRET_FILE)),
            timeout=20,
        )
        answer.raise_for_status()
        return cls(str(answer.json()["id_token"]))

    @classmethod
    def workbench(cls) -> Identity:
        """The workbench's confidential client signed in for itself, with the grant and audience the annotator asks for
        (`workbench.governed.token_exchange.LakehouseTokens.for_service`)."""
        credentials = (WORKBENCH_CLIENT, _secret(WORKBENCH_CLIENT_SECRET_FILE))
        form = {"grant_type": "client_credentials", "audience": LAKEHOUSE_AUDIENCE}
        if LAKEHOUSE_AUDIENCE_SCOPE:
            form["scope"] = f"openid {LAKEHOUSE_AUDIENCE_SCOPE}"
        answer = requests.post(f"{DEX}/token", data=form, auth=credentials, timeout=20)
        answer.raise_for_status()
        return cls(str(answer.json()["access_token"]))

    def namespace(self) -> lance_namespace.LanceNamespace:
        """The stock client an outside pipeline gets."""
        return lance_namespace.connect("rest", {"uri": CATALOG, "headers.Authorization": f"Bearer {self.bearer}", "headers.Connection": CLOSE_EACH_REQUEST})


def ok(answer: requests.Response) -> dict[str, Any]:
    """The JSON body of a 200 answer; any other status fails, naming the request."""
    assert answer.status_code == 200, f"{answer.request.method} {answer.request.url} -> {answer.status_code}: {answer.text[:500]}"
    return answer.json()


class Tenant:
    """A scratch tenant one run drives (project, warehouse and its media namespace), and what it must take down."""

    def __init__(self, purpose: str, grants: Sequence[str]) -> None:
        self.admin = Identity.person(ADMIN_USER)
        self.job = Identity.person(JOB_USER)
        self.project = f"{purpose}-{uuid.uuid4().hex[:8]}"
        #: A namespace's name begins with its warehouse's id; the warehouse's id is the project's.
        self.media = f"{self.project}$media"
        self.grants = tuple(grants)
        self.tables: list[str] = []

    def create(self) -> None:
        admin = self.admin
        ok(admin.http.post(f"{CATALOG}/management/v1/projects", json={"id": self.project}))
        ok(admin.http.post(f"{CATALOG}/management/v1/warehouses", json={"id": self.project, "project": self.project}))
        ok(admin.http.post(f"{CATALOG}/v1/namespace/{self.media}/create", json={"properties": {}}))
        for relation in self.grants:
            ok(admin.http.post(f"{CATALOG}/management/v1/namespace/{self.media}/access/grant", json={"user": self.job.principal, "relation": relation}))

    def tear_down(self) -> list[str]:
        """Drop every table, then the warehouse with its bucket, then the project; what failed."""
        failed: list[str] = []
        attempts: list[tuple[str, Callable[[], requests.Response]]] = [
            (table, lambda t=table: self.admin.http.post(f"{CATALOG}/v1/table/{t}/drop", json={}, timeout=60)) for table in self.tables
        ]
        attempts.append(
            (
                "warehouse",
                lambda: self.admin.http.delete(
                    f"{CATALOG}/management/v1/warehouses/{self.project}", params={"cascade": "true", "purge_bucket": "true"}, timeout=120
                ),
            )
        )
        attempts.append(("project", lambda: self.admin.http.delete(f"{CATALOG}/management/v1/projects/{self.project}", timeout=60)))
        for what, attempt in attempts:
            answer = attempt()
            if answer.status_code != 200:
                failed.append(f"{what}: {answer.status_code} {answer.text[:200]}")
        return failed


def provisioned(purpose: str, grants: Sequence[str]) -> Iterator[Tenant]:
    """A created tenant for a module fixture to yield, taken down afterwards whatever the drive did; a remnant fails."""
    made = Tenant(purpose, grants)
    try:
        made.create()
        yield made
    finally:
        left = made.tear_down()
        assert not left, f"the scratch tenant {made.project} was not fully removed: {left}"


def rask_properties(properties: Mapping[str, str]) -> dict[str, Any]:
    """The `rask.*` entries of a commit's transaction properties, `rask.inputs` decoded."""
    found: dict[str, Any] = {key: value for key, value in properties.items() if key.startswith("rask.")}
    if "rask.inputs" in found:
        found["rask.inputs"] = json.loads(found["rask.inputs"])
    return found
